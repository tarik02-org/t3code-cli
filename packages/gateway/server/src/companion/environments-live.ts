import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  EnvironmentRegistry,
  type EnvironmentSupervisor,
  type SupervisorConnectionState,
} from "@tarik02/t3code-client/connection";
import { ORCHESTRATION_V2_WS_METHODS, ThreadId } from "@tarik02/t3code-client/contracts";
import type { EnvironmentId } from "@tarik02/t3code-client/contracts";
import * as NodeHost from "@tarik02/t3code-client/node";
import { subscribe } from "@tarik02/t3code-client/rpc";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "@tarik02/t3code-client/state/environmentHttpAuth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { InboxWakeMode } from "../db/schema.ts";
import { EnvironmentRepository, type EnvironmentRow } from "../db/environment-repository.ts";
import { AdminTokenRotation } from "../environments/admin-token-rotation.ts";
import { McpUpstreamClients } from "../mcp/upstream-clients.ts";
import { type CompanionEnvironment, CompanionEnvironments } from "./environments.ts";
import {
  type CompanionEnvironmentCause,
  CompanionEnvironmentError,
  CompanionSendError,
  CompanionUnknownEnvironmentError,
} from "./error.ts";

const THREAD_SNAPSHOT_TIMEOUT_MS = 30_000;
// The supervisor alone retries forever; a call gives up on an environment after this many attempts.
const MAX_CONNECT_ATTEMPTS = 3;

const makeHostLayer = () =>
  NodeHost.layer({
    clientMetadata: { label: "T3 Code Gateway", deviceType: "bot" },
    connection: { omitKeybindings: true },
  });

type HostServices = Layer.Success<ReturnType<typeof makeHostLayer>>;
type InEnvironment = EnvironmentSupervisor.EnvironmentSupervisor | HostServices;

interface Connected {
  readonly environmentId: EnvironmentId;
  readonly registry: EnvironmentRegistry.EnvironmentRegistry["Service"];
  readonly context: Context.Context<HostServices>;
}

interface Connection {
  readonly endpoint: string;
  readonly scope: Scope.Closeable;
  readonly connected: Effect.Effect<Connected, CompanionEnvironmentError>;
}

// Some of the client runtime's errors carry their reason in fields, not in `message`.
const describe = (error: CompanionEnvironmentCause) =>
  error.message.length > 0 ? error.message : String(error);

const unreachable = (state: SupervisorConnectionState) =>
  state.phase === "blocked" || (state.phase === "backoff" && state.attempt >= MAX_CONNECT_ATTEMPTS);

/** Which side failed: the connection, which a fresh admin token may fix, or the call itself. */
interface Failure {
  readonly lost: boolean;
  readonly error: CompanionEnvironmentError;
}

const lost = (error: CompanionEnvironmentError): Failure => ({ lost: true, error });

const environmentError = (
  environmentId: string,
  message: string,
  cause?: CompanionEnvironmentCause,
) =>
  new CompanionEnvironmentError({
    message,
    environmentId,
    ...(cause === undefined ? {} : { cause }),
  });

/** Waits for a live session, or fails as soon as the environment is out of reach. */
const awaitConnected = (connected: Connected) =>
  connected.registry.stateChanges(connected.environmentId).pipe(
    Stream.filter((state) => state.phase === "connected" || unreachable(state)),
    Stream.runHead,
    Effect.mapError((error) => environmentError(connected.environmentId, error.message, error)),
    Effect.flatMap((state) =>
      Option.isSome(state) && state.value.phase === "connected"
        ? Effect.void
        : Effect.fail(
            environmentError(
              connected.environmentId,
              Option.getOrUndefined(state)?.lastFailure?.message ??
                "The environment is not reachable",
            ),
          ),
    ),
  );

/** Fails once the environment is out of reach; never succeeds. */
const failWhenUnreachable = (connected: Connected) =>
  connected.registry.stateChanges(connected.environmentId).pipe(
    Stream.filter(unreachable),
    Stream.runHead,
    Effect.mapError((error) => environmentError(connected.environmentId, error.message, error)),
    Effect.flatMap((state) =>
      Effect.fail(
        environmentError(
          connected.environmentId,
          Option.getOrUndefined(state)?.lastFailure?.message ?? "The environment is not reachable",
        ),
      ),
    ),
  );

export const make = Effect.gen(function* () {
  const repository = yield* EnvironmentRepository;
  const adminTokens = yield* AdminTokenRotation;
  const upstreams = yield* McpUpstreamClients;
  const parentScope = yield* Effect.scope;
  const connections = new Map<string, Connection>();
  const lock = yield* Semaphore.make(1);

  const connect = (row: EnvironmentRow, scope: Scope.Scope) =>
    Effect.gen(function* () {
      const token = yield* adminTokens.ensureFresh(row.environmentId).pipe(
        Effect.catchTags({
          EnvironmentFailure: (error) =>
            Effect.fail(environmentError(row.environmentId, error.message, error)),
          DatabaseError: (error) =>
            Effect.fail(environmentError(row.environmentId, error.message, error)),
          SecretEncryptionError: (error) =>
            Effect.fail(environmentError(row.environmentId, error.message, error)),
        }),
      );
      if (token.length === 0) {
        return yield* environmentError(row.environmentId, "Admin bearer token is required");
      }
      // The client runtime's errors are its own; they all mean the environment is out of reach.
      const context = yield* Layer.buildWithScope(makeHostLayer(), scope).pipe(
        Effect.mapError((error) => environmentError(row.environmentId, describe(error), error)),
      );
      const environmentId = yield* NodeHost.registerBearerEnvironment({
        httpBaseUrl: row.endpoint,
        token,
      }).pipe(
        Effect.provideContext(context),
        Effect.mapError((error) => environmentError(row.environmentId, describe(error), error)),
      );
      if (environmentId !== row.environmentId) {
        return yield* environmentError(
          row.environmentId,
          `The environment's endpoint answers as ${environmentId}`,
        );
      }
      return {
        environmentId,
        registry: Context.get(context, EnvironmentRegistry.EnvironmentRegistry),
        context,
      } satisfies Connected;
    });

  const close = (environmentId: string, connection: Connection) =>
    Effect.gen(function* () {
      if (connections.get(environmentId) === connection) {
        connections.delete(environmentId);
      }
      yield* Scope.close(connection.scope, Exit.void);
    });

  const connection = (row: EnvironmentRow) =>
    lock.withPermit(
      Effect.gen(function* () {
        const existing = connections.get(row.environmentId);
        if (existing !== undefined && existing.endpoint === row.endpoint) {
          return existing;
        }
        if (existing !== undefined) {
          yield* close(row.environmentId, existing);
        }
        const scope = yield* Scope.fork(parentScope);
        const connected = yield* Effect.cached(connect(row, scope));
        const created: Connection = { endpoint: row.endpoint, scope, connected };
        connections.set(row.environmentId, created);
        return created;
      }),
    );

  /** Drops a connection that was lost, so the next call connects with a freshly checked token. */
  const settleFailure = (row: EnvironmentRow, current: Connection) => (failure: Failure) =>
    (failure.lost ? close(row.environmentId, current) : Effect.void).pipe(
      Effect.andThen(Effect.fail(failure.error)),
    );

  const run = <A, E extends CompanionEnvironmentCause>(
    row: EnvironmentRow,
    effect: Effect.Effect<A, E, InEnvironment>,
  ) =>
    Effect.gen(function* () {
      const current = yield* connection(row);
      return yield* Effect.gen(function* () {
        const connected = yield* current.connected.pipe(Effect.mapError(lost));
        yield* awaitConnected(connected).pipe(Effect.mapError(lost));
        const inEnvironment = connected.registry.run(connected.environmentId, effect).pipe(
          Effect.provideContext(connected.context),
          Effect.mapError((error): Failure => ({
            lost: false,
            error: environmentError(row.environmentId, describe(error), error),
          })),
        );
        return yield* Effect.raceFirst(
          inEnvironment,
          failWhenUnreachable(connected).pipe(Effect.mapError(lost)),
        );
      }).pipe(Effect.catch(settleFailure(row, current)));
    });

  const runStream = <A, E extends CompanionEnvironmentCause>(
    row: EnvironmentRow,
    stream: Stream.Stream<A, E, InEnvironment>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const current = yield* connection(row);
        const connected = yield* current.connected.pipe(
          Effect.mapError(lost),
          Effect.catch(settleFailure(row, current)),
        );
        yield* awaitConnected(connected).pipe(
          Effect.mapError(lost),
          Effect.catch(settleFailure(row, current)),
        );
        const inEnvironment = connected.registry.runStream(connected.environmentId, stream).pipe(
          Stream.provideContext(connected.context),
          Stream.mapError((error) => environmentError(row.environmentId, describe(error), error)),
        );
        return Stream.merge(
          inEnvironment,
          Stream.fromEffect(
            failWhenUnreachable(connected).pipe(
              Effect.mapError(lost),
              Effect.catch(settleFailure(row, current)),
            ),
          ),
          { haltStrategy: "left" },
        );
      }),
    );

  const readThread = (row: EnvironmentRow, threadId: string) => {
    const endpoint = { params: { threadId: ThreadId.make(threadId) }, query: {} };
    return run(
      row,
      executeConnectedEnvironmentHttpRequest({
        group: "orchestration",
        method: "GET",
        url: (urls) => urls.threadBoundedSnapshot(endpoint),
        timeoutMs: THREAD_SNAPSHOT_TIMEOUT_MS,
        request: ({ client, headers }) =>
          client.threadBoundedSnapshot({
            ...endpoint,
            headers: withOrchestrationProtocolHeader(headers),
          }),
      }),
    ).pipe(Effect.map((snapshot) => snapshot.projection));
  };

  const sendAgentMessage = (
    row: EnvironmentRow,
    input: {
      readonly threadId: string;
      readonly message: string;
      readonly requestId: string;
      readonly access: McpAccess;
      readonly wake?: InboxWakeMode;
    },
  ) =>
    upstreams
      .use(
        row,
        input.access,
        (client) =>
          client.callTool({
            name: "t3_thread_send",
            arguments: {
              threadId: input.threadId,
              message: input.message,
              // `mode: "steer"` fails when no run is active; `"auto"` steers a running turn or starts an idle one.
              mode: input.wake === "steer" ? "auto" : "queue",
              clientRequestId: input.requestId,
            },
          }) as Promise<CallToolResult>,
      )
      .pipe(
        Effect.mapError(
          (error) =>
            new CompanionSendError({
              message: `t3_thread_send failed: ${error.message}`,
              // A JSON-RPC error is the environment's answer; anything else may not have arrived.
              refused: !Predicate.isTagged(error, "McpRelayError"),
              cause: error,
            }),
        ),
        Effect.flatMap((result) => {
          if (result.isError !== true) {
            return Effect.void;
          }
          const text = result.content.find((part) => part.type === "text");
          return Effect.fail(
            new CompanionSendError({
              message: `t3_thread_send was refused: ${text?.type === "text" ? text.text : "tool error"}`,
              refused: true,
            }),
          );
        }),
      );

  const resolve = (environmentId: string) =>
    Effect.gen(function* () {
      const row = yield* repository.findEnvironment(environmentId).pipe(
        // Not known to be gone: its follows stay for when the database answers again.
        Effect.catchTag("DatabaseError", (error) =>
          Effect.fail(
            new CompanionUnknownEnvironmentError({
              message: error.message,
              environmentId,
              removed: false,
              cause: error,
            }),
          ),
        ),
      );
      if (row === undefined || !row.enabled || !row.mcpEnabled) {
        const existing = connections.get(environmentId);
        if (existing !== undefined) {
          yield* lock.withPermit(close(environmentId, existing));
        }
        return yield* new CompanionUnknownEnvironmentError({
          message:
            row === undefined
              ? `Environment ${environmentId} was removed from the gateway`
              : `Environment ${row.slug} is turned off`,
          environmentId,
          removed: row === undefined,
        });
      }
      return {
        environmentId,
        slug: row.slug,
        readThread: (threadId) => readThread(row, threadId),
        watchShell: runStream(row, subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {})),
        sendAgentMessage: (input) => sendAgentMessage(row, input),
      } satisfies CompanionEnvironment;
    });

  return CompanionEnvironments.of({ resolve });
});

export const layer = Layer.effect(CompanionEnvironments, make);
