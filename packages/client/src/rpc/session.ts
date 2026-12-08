import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  ConnectionTransientError,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { WS_METHODS, WsRpcGroup, type ServerConfig } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as RpcClient from "effect/rpc/RpcClient";
import * as Socket from "effect/socket/Socket";

import * as RpcSerializationJson from "./serialization.ts";
import type { WsClient as CliWsClient } from "./service.ts";

interface T3RpcSession {
  readonly client: CliWsClient;
  readonly initialConfig: Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly ready: Effect.Effect<void, ConnectionAttemptError>;
  readonly probe: Effect.Effect<void, ConnectionAttemptError>;
  readonly closed: Effect.Effect<never, ConnectionTransientError>;
}

export class T3CodeRpcSessionFactory extends Context.Service<
  T3CodeRpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
    ) => Effect.Effect<T3RpcSession, ConnectionAttemptError, Scope.Scope>;
  }
>()("@tarik02/t3code-client/T3CodeRpcSessionFactory") {}

type SessionRpcError =
  | Effect.Error<ReturnType<CliWsClient[typeof WS_METHODS.serverGetConfig]>>
  | Effect.Error<ReturnType<CliWsClient[typeof WS_METHODS.serverProbe]>>;

const makeT3RpcSessionFactory = Effect.fn("makeT3RpcSessionFactory")(function* () {
  const webSocketConstructor = yield* Socket.WebSocketConstructor;

  const connect: T3CodeRpcSessionFactory["Service"]["connect"] = Effect.fnUntraced(function* (
    connection: PreparedConnection,
  ) {
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": connection.environmentId,
    });

    const connected = yield* Deferred.make<void>();
    const disconnected = yield* Deferred.make<never, ConnectionTransientError>();
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
      onDisconnect: Deferred.isDone(connected).pipe(
        Effect.flatMap((wasConnected) =>
          Deferred.fail(
            disconnected,
            new ConnectionTransientError({
              reason: "transport",
              detail: wasConnected
                ? `${connection.label} disconnected.`
                : `${connection.label} could not establish a WebSocket connection.`,
            }),
          ),
        ),
        Effect.asVoid,
      ),
    });
    const socketLayer = Socket.layerWebSocket(connection.socketUrl, {
      openTimeout: "15 seconds",
    }).pipe(Layer.provide(Layer.succeed(Socket.WebSocketConstructor, webSocketConstructor)));
    const protocolLayer = Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          socketLayer,
          RpcSerializationJson.T3CodeRpcSerializationLive,
          Layer.succeed(RpcClient.ConnectionHooks, hooks),
        ),
      ),
    );
    const protocolContext = yield* Layer.build(protocolLayer).pipe(
      Effect.withSpan("environment.websocket.connect"),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocolContext));
    const initialConfig = yield* Effect.cached(
      client[WS_METHODS.serverGetConfig]({}).pipe(
        catchSessionRpcErrors,
        Effect.withSpan("environment.initialSync"),
      ),
    );
    const probe = initialConfig.pipe(
      Effect.flatMap((config) =>
        Effect.gen(function* () {
          if (config.environment.capabilities.connectionProbe === true) {
            return yield* client[WS_METHODS.serverProbe]({});
          }
          return yield* client[WS_METHODS.serverGetConfig]({});
        }).pipe(catchSessionRpcErrors),
      ),
      Effect.asVoid,
      Effect.withSpan("clientRuntime.connection.rpcSession.probe"),
    );

    return {
      client,
      initialConfig,
      ready: Deferred.await(connected).pipe(
        Effect.andThen(initialConfig),
        Effect.asVoid,
        Effect.raceFirst(Deferred.await(disconnected)),
      ),
      probe,
      closed: Deferred.await(disconnected),
    } satisfies T3RpcSession;
  });

  return T3CodeRpcSessionFactory.of({ connect });
});

export const T3CodeRpcSessionFactoryLive = Layer.effect(
  T3CodeRpcSessionFactory,
  makeT3RpcSessionFactory(),
);

function catchSessionRpcErrors<A, R>(
  effect: Effect.Effect<A, SessionRpcError, R>,
): Effect.Effect<A, ConnectionAttemptError, R> {
  return effect.pipe(
    Effect.catchTags({
      EnvironmentAuthorizationError: (error) =>
        Effect.fail(
          new ConnectionBlockedError({
            reason: "permission",
            detail: error.message,
          }),
        ),
      KeybindingsConfigParseError: (error) =>
        Effect.fail(
          new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: error.message,
          }),
        ),
      ServerSettingsError: (error) =>
        Effect.fail(
          new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: error.message,
          }),
        ),
      RpcClientError: (error) =>
        Effect.fail(
          new ConnectionTransientError({
            reason: "transport",
            detail: error.message,
          }),
        ),
    }),
  );
}
