import type { EnvironmentPeerLinkPeerStatus, McpAccess } from "@t3code-gateway/contracts/schemas";
import { EnvironmentFailure } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import {
  EnvironmentRegistry,
  type EnvironmentNotRegisteredError,
  type EnvironmentSupervisor,
  type SupervisorConnectionState,
} from "@tarik02/t3code-client/connection";
import { EnvironmentId, WS_METHODS } from "@tarik02/t3code-client/contracts";
import * as NodeHost from "@tarik02/t3code-client/node";
import { RpcPermissionGuard, requestGuarded } from "@tarik02/t3code-client/rpc";

import type { EnvironmentRow } from "../db/environment-repository.ts";
import type { SecretEncryptionError } from "../crypto/secret-encryption.ts";
import type { DatabaseError } from "../db/errors.ts";
import { AdminTokenRotation } from "./admin-token-rotation.ts";
import { createPairingCredential } from "./t3code-client.ts";

/** A link as the environment holding it lists it. */
export interface PeerLinkListing {
  readonly environmentId: string;
  /** The addresses the environment reaches the linked one at, as origins. */
  readonly urls: ReadonlyArray<string>;
  readonly access: McpAccess;
  readonly expiresAt: string;
  readonly status: EnvironmentPeerLinkPeerStatus;
}

export interface PeerLinkRequest {
  readonly url: string;
  readonly pairingCode: string;
  readonly access: McpAccess;
  readonly expectedEnvironmentId: string;
  readonly expectedLabel: string;
}

/** Why starting T3 Code's client runtime for a source, or signing in to the source, failed. */
export type PeerLinkConnectError =
  | Layer.Error<ReturnType<typeof makeHostLayer>>
  | Effect.Error<ReturnType<typeof NodeHost.registerBearerEnvironment>>
  | EnvironmentNotRegisteredError;

/** Why a peer link request to a connected source failed, as the source or the runtime said. */
export type PeerLinkCallError =
  | Effect.Error<ReturnType<typeof requestGuarded<typeof WS_METHODS.peerLinksList>>>
  | Effect.Error<ReturnType<typeof requestGuarded<typeof WS_METHODS.peerLinksLink>>>
  | Effect.Error<ReturnType<typeof requestGuarded<typeof WS_METHODS.peerLinksUnlink>>>
  | EnvironmentNotRegisteredError;

/** One connection to the environment that holds links, signed in with the gateway's admin token. */
export interface PeerLinkSession {
  readonly list: Effect.Effect<
    ReadonlyArray<PeerLinkListing>,
    EnvironmentFailure | PeerLinkCallError
  >;
  readonly link: (
    request: PeerLinkRequest,
  ) => Effect.Effect<{ readonly expiresAt: string }, EnvironmentFailure | PeerLinkCallError>;
  readonly unlink: (
    environmentId: string,
  ) => Effect.Effect<void, EnvironmentFailure | PeerLinkCallError>;
}

/** Where the gateway's peer link upkeep talks to T3 Code environments. */
export class PeerLinkClient extends Context.Service<
  PeerLinkClient,
  {
    /** Connects to `source` for the lifetime of the calling scope. */
    readonly connect: (
      source: EnvironmentRow,
    ) => Effect.Effect<
      PeerLinkSession,
      EnvironmentFailure | DatabaseError | SecretEncryptionError | PeerLinkConnectError,
      Scope.Scope
    >;
    /** A one-time code another environment links `target` with, at `access`. */
    readonly createLinkPairingCode: (
      target: EnvironmentRow,
      input: { readonly label: string; readonly access: McpAccess },
    ) => Effect.Effect<string, EnvironmentFailure | DatabaseError | SecretEncryptionError>;
  }
>()("@t3code-gateway/server/environments/peer-link-client/PeerLinkClient") {}

const makeHostLayer = () =>
  NodeHost.layer({
    clientMetadata: { label: "T3 Code Gateway", deviceType: "bot" },
    connection: { omitKeybindings: true },
  });

type HostServices = Layer.Success<ReturnType<typeof makeHostLayer>>;

// The supervisor alone retries forever; a round gives up on a source after this many attempts.
const MAX_CONNECT_ATTEMPTS = 3;

const unreachable = (state: SupervisorConnectionState) =>
  state.phase === "blocked" || (state.phase === "backoff" && state.attempt >= MAX_CONNECT_ATTEMPTS);

const unreachableFailure = (state: Option.Option<SupervisorConnectionState>) =>
  new EnvironmentFailure({
    message:
      Option.getOrUndefined(state)?.lastFailure?.message ?? "The environment is not reachable",
  });

// The environment authorizes every call; the gateway's token holds the access scopes.
const allowEveryRequest = RpcPermissionGuard.of({ authorize: () => Effect.void });

export const make = Effect.gen(function* () {
  const adminTokens = yield* AdminTokenRotation;
  const client = yield* HttpClient.HttpClient;

  const connect = (source: EnvironmentRow) =>
    Effect.gen(function* () {
      const token = yield* adminTokens.ensureFresh(source.environmentId);
      if (token.length === 0) {
        return yield* new EnvironmentFailure({ message: "Admin bearer token is required" });
      }
      const context = yield* Layer.build(makeHostLayer());
      const environmentId = yield* NodeHost.registerBearerEnvironment({
        httpBaseUrl: source.endpoint,
        token,
      }).pipe(Effect.provideContext(context));
      if (environmentId !== source.environmentId) {
        return yield* new EnvironmentFailure({
          message: `The environment's endpoint answers as ${environmentId}`,
        });
      }
      const registry = Context.get(context, EnvironmentRegistry.EnvironmentRegistry);

      const state = yield* registry.stateChanges(environmentId).pipe(
        Stream.filter((state) => state.phase === "connected" || unreachable(state)),
        Stream.runHead,
      );
      if (Option.isNone(state) || state.value.phase !== "connected") {
        return yield* unreachableFailure(state);
      }
      const failWhenUnreachable = registry.stateChanges(environmentId).pipe(
        Stream.filter(unreachable),
        Stream.runHead,
        Effect.flatMap((state) => Effect.fail(unreachableFailure(state))),
      );

      const call = <A, E>(
        effect: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor | HostServices>,
      ) =>
        Effect.raceFirst(
          registry
            .run(
              environmentId,
              effect.pipe(Effect.provideService(RpcPermissionGuard, allowEveryRequest)),
            )
            .pipe(Effect.provideContext(context)),
          failWhenUnreachable,
        );

      return {
        list: call(
          requestGuarded(WS_METHODS.peerLinksList, {}).pipe(
            Effect.map(({ links }) =>
              links.map((link): PeerLinkListing => ({
                environmentId: link.environmentId,
                urls: link.urls,
                access: link.access,
                expiresAt: DateTime.formatIso(link.expiresAt),
                status: link.status,
              })),
            ),
          ),
        ),
        link: (request: PeerLinkRequest) =>
          call(
            requestGuarded(WS_METHODS.peerLinksLink, {
              url: request.url,
              pairingCode: request.pairingCode,
              access: request.access,
              expectedEnvironmentId: EnvironmentId.make(request.expectedEnvironmentId),
              expectedLabel: request.expectedLabel,
            }).pipe(Effect.map((link) => ({ expiresAt: DateTime.formatIso(link.expiresAt) }))),
          ),
        unlink: (target: string) =>
          call(
            requestGuarded(WS_METHODS.peerLinksUnlink, {
              environmentId: EnvironmentId.make(target),
            }).pipe(Effect.asVoid),
          ),
      } satisfies PeerLinkSession;
    });

  const createLinkPairingCode = (
    target: EnvironmentRow,
    input: { readonly label: string; readonly access: McpAccess },
  ) =>
    Effect.gen(function* () {
      const token = yield* adminTokens.ensureFresh(target.environmentId);
      if (token.length === 0) {
        return yield* new EnvironmentFailure({ message: "Admin bearer token is required" });
      }
      return yield* createPairingCredential(client, target.endpoint, token, {
        label: input.label,
        access: input.access,
        purpose: "peer-link",
      });
    });

  return PeerLinkClient.of({ connect, createLinkPairingCode });
});

export const layer = Layer.effect(PeerLinkClient, make);
