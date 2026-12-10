import type { EnvironmentClientSession } from "@t3code-gateway/contracts/schemas";
import {
  EnvironmentClientSession as EnvironmentClientSessionSchema,
  EnvironmentFailure,
} from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { EnvironmentRegistry } from "@tarik02/t3code-client/connection";
import {
  type AuthAccessStreamEvent,
  type AuthClientSession,
  WS_METHODS,
} from "@tarik02/t3code-client/contracts";
import * as NodeHost from "@tarik02/t3code-client/node";
import { subscribe as subscribeEnvironment } from "@tarik02/t3code-client/rpc";

import { EnvironmentClientSessionRepository } from "../db/environment-client-session-repository.ts";
import { EnvironmentRepository, type EnvironmentRow } from "../db/environment-repository.ts";
import { DatabaseError } from "../db/errors.ts";
import { AdminTokenRotation } from "./admin-token-rotation.ts";
import { CLIENT_SESSIONS_RECONCILE_INTERVAL, CLIENT_SESSIONS_RETRY_INTERVAL } from "./constants.ts";

const ClientSessionsFromJson = Schema.fromJsonString(Schema.Array(EnvironmentClientSessionSchema));
const encodeClientSessions = Schema.encodeSync(ClientSessionsFromJson);
const decodeClientSessions = Schema.decodeUnknownOption(ClientSessionsFromJson);

const toClientSession = (session: AuthClientSession): EnvironmentClientSession => ({
  sessionId: session.sessionId,
  subject: session.subject,
  // `scopes` lists only the scopes older clients know; `permissions` is the whole grant.
  scopes: session.permissions ?? session.scopes,
  method: session.method,
  client: session.client,
  issuedAt: DateTime.formatIso(session.issuedAt),
  expiresAt: DateTime.formatIso(session.expiresAt),
  lastConnectedAt:
    session.lastConnectedAt === null ? null : DateTime.formatIso(session.lastConnectedAt),
  connected: session.connected,
  current: session.current,
});

/**
 * Keeps one auth-access subscription open per enabled environment and caches the client
 * sessions it reports, since T3 Code only publishes them over its WebSocket.
 */
export class EnvironmentClientSessions extends Context.Service<
  EnvironmentClientSessions,
  {
    /** The sessions the environment last reported; `current` marks the gateway's admin token. */
    readonly list: (
      environmentId: string,
    ) => Effect.Effect<ReadonlyArray<EnvironmentClientSession>, EnvironmentFailure | DatabaseError>;
    /** Starts, restarts, or stops subscriptions to match the enabled environments. */
    readonly reconcile: Effect.Effect<void>;
    /** Reconnects one environment, for example after its admin token was replaced. */
    readonly restart: (environmentId: string) => Effect.Effect<void>;
    /** Reconciles now and then periodically, for the lifetime of the calling scope. */
    readonly run: Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3code-gateway/server/environments/client-sessions/EnvironmentClientSessions") {}

export const make = Effect.gen(function* () {
  const environments = yield* EnvironmentRepository;
  const cache = yield* EnvironmentClientSessionRepository;
  const adminTokens = yield* AdminTokenRotation;
  const watchers = yield* FiberMap.make<string>();
  const watchedEndpoints = new Map<string, string>();
  const lastFailures = new Map<string, string>();
  const reconcileLock = yield* Semaphore.make(1);

  const subscribe = (row: EnvironmentRow) =>
    Effect.gen(function* () {
      const adminToken = yield* adminTokens.ensureFresh(row.environmentId);
      if (adminToken.length === 0) {
        return yield* new EnvironmentFailure({ message: "Admin bearer token is required" });
      }

      // A client runtime of its own for each attempt: its registry keys an environment by the id
      // its server reports and keeps the credential it was saved with, while a gateway row is keyed
      // by its own id and each attempt brings a freshly checked admin token.
      const context = yield* Layer.build(
        NodeHost.layer({ clientMetadata: { label: "T3 Code Gateway", deviceType: "bot" } }),
      );
      const environmentId = yield* NodeHost.registerBearerEnvironment({
        httpBaseUrl: row.endpoint,
        token: adminToken,
      }).pipe(Effect.provideContext(context));
      const registry = Context.get(context, EnvironmentRegistry.EnvironmentRegistry);
      const sessions = new Map<string, EnvironmentClientSession>();

      const save = Effect.gen(function* () {
        yield* cache.save({
          environmentId: row.environmentId,
          sessionsJson: encodeClientSessions([...sessions.values()]),
          syncedAt: DateTime.formatIso(yield* DateTime.now),
        });
        lastFailures.delete(row.environmentId);
      });

      const apply = (event: AuthAccessStreamEvent) => {
        switch (event.type) {
          case "snapshot":
            sessions.clear();
            for (const session of event.payload.clientSessions) {
              sessions.set(session.sessionId, toClientSession(session));
            }
            return save;
          case "clientUpserted":
            sessions.set(event.payload.sessionId, toClientSession(event.payload));
            return save;
          case "clientRemoved":
            sessions.delete(event.payload.sessionId);
            return save;
          case "pairingLinkUpserted":
          case "pairingLinkRemoved":
            return Effect.void;
        }
      };

      // The supervisor reconnects and resubscribes on its own. A server that refuses the token
      // blocks the environment for good, so that ends this attempt and the next one starts with a
      // fresh token.
      const blocked = registry.stateChanges(environmentId).pipe(
        Stream.filter((state) => state.phase === "blocked"),
        Stream.runHead,
        Effect.flatMap((state) =>
          Effect.fail(
            new EnvironmentFailure({
              message:
                Option.getOrUndefined(state)?.lastFailure?.message ??
                "The environment refused the connection",
            }),
          ),
        ),
      );
      yield* Effect.raceFirst(
        registry
          .runStream(environmentId, subscribeEnvironment(WS_METHODS.subscribeAuthAccess, {}))
          .pipe(Stream.provideContext(context), Stream.runForEach(apply)),
        blocked,
      );
    }).pipe(Effect.scoped);

  // Runs until the environment is removed, disabled, or moved; a dropped stream reconnects
  // with a freshly checked admin token.
  const watch = (row: EnvironmentRow) =>
    subscribe(row).pipe(
      Effect.andThen(
        Effect.logInfo("Environment client session stream ended").pipe(
          Effect.annotateLogs({ environmentId: row.environmentId }),
        ),
      ),
      // Every failure ends this attempt alike: `list` reports it and the next attempt retries.
      Effect.catch((error) =>
        Effect.gen(function* () {
          lastFailures.set(row.environmentId, error.message);
          yield* Effect.logWarning("Environment client session stream failed").pipe(
            Effect.annotateLogs({
              environmentId: row.environmentId,
              error: error["_tag"],
              reason: error.message,
            }),
          );
        }),
      ),
      Effect.andThen(Effect.sleep(CLIENT_SESSIONS_RETRY_INTERVAL)),
      Effect.forever,
    );

  const reconcile = reconcileLock
    .withPermit(
      Effect.gen(function* () {
        const rows = yield* environments.listEnvironments;
        const wanted = new Map(
          rows.filter((row) => row.enabled).map((row) => [row.environmentId, row] as const),
        );

        for (const [environmentId, endpoint] of watchedEndpoints) {
          if (wanted.get(environmentId)?.endpoint !== endpoint) {
            yield* FiberMap.remove(watchers, environmentId);
            watchedEndpoints.delete(environmentId);
            lastFailures.delete(environmentId);
          }
        }

        for (const row of wanted.values()) {
          if (!watchedEndpoints.has(row.environmentId)) {
            watchedEndpoints.set(row.environmentId, row.endpoint);
            yield* FiberMap.run(watchers, row.environmentId)(watch(row));
          }
        }
      }),
    )
    .pipe(
      Effect.catchTag("DatabaseError", (error) =>
        Effect.logError("Could not load environments for client session sync").pipe(
          Effect.annotateLogs({ reason: error.message }),
        ),
      ),
    );

  const run = reconcile.pipe(
    Effect.repeat(Schedule.spaced(CLIENT_SESSIONS_RECONCILE_INTERVAL)),
    Effect.forkScoped({ startImmediately: true }),
    Effect.asVoid,
  );

  const list = (environmentId: string) =>
    Effect.gen(function* () {
      const row = yield* cache.find(environmentId);
      const sessions = row === undefined ? undefined : decodeClientSessions(row.sessionsJson);
      if (sessions === undefined || Option.isNone(sessions)) {
        return yield* new EnvironmentFailure({
          message:
            lastFailures.get(environmentId) ?? "The environment has not reported its sessions yet",
          status: 503,
        });
      }
      return sessions.value;
    });

  const restart = (environmentId: string) =>
    reconcileLock
      .withPermit(
        Effect.gen(function* () {
          yield* FiberMap.remove(watchers, environmentId);
          watchedEndpoints.delete(environmentId);
        }),
      )
      .pipe(Effect.andThen(reconcile));

  return EnvironmentClientSessions.of({ list, reconcile, restart, run });
});

export const layer = Layer.effect(EnvironmentClientSessions, make);
