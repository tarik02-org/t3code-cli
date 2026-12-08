import type { ConnectionAttemptError } from "@t3tools/client-runtime/connection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { T3CodeConnectionError } from "../connection/error.ts";
import { T3CodePreparedConnectionProvider } from "../connection/prepared.ts";
import { RpcError } from "./error.ts";
import { T3CodeRpcSessionFactory } from "./session.ts";
import { T3CodeRpc, type T3CodeRpcService, type WsClient } from "./service.ts";

const connectionRetrySchedule = Schedule.exponential("100 millis").pipe(
  Schedule.setInputType<ConnectionAttemptError | T3CodeConnectionError>(),
  Schedule.upTo({ times: 4 }),
  Schedule.while((metadata) => Predicate.isTagged(metadata.input, "ConnectionTransientError")),
);

type Connection = {
  readonly scope: Scope.Closeable;
  readonly client: WsClient;
};

export const makeT3CodeRpc: () => Effect.Effect<
  T3CodeRpcService,
  never,
  T3CodePreparedConnectionProvider | T3CodeRpcSessionFactory | Scope.Scope
> = Effect.fn("makeT3CodeRpc")(function* () {
  const preparedConnectionProvider = yield* T3CodePreparedConnectionProvider;
  const sessions = yield* T3CodeRpcSessionFactory;
  const parentScope = yield* Scope.Scope;
  const connection = yield* SynchronizedRef.make(Option.none<Connection>());
  const openConnection = Effect.fn("T3CodeRpcLive.openConnection")(function* () {
    const scope = yield* Scope.fork(parentScope);
    return yield* Effect.gen(function* () {
      const prepared = yield* preparedConnectionProvider.get;
      const session = yield* sessions
        .connect(prepared)
        .pipe(Effect.provideService(Scope.Scope, scope));
      yield* session.ready;
      // Forget a dropped socket so the next call reconnects instead of failing on a dead client.
      yield* session.closed.pipe(
        Effect.ignore,
        Effect.andThen(
          SynchronizedRef.update(
            connection,
            Option.filter((current) => current.scope !== scope),
          ),
        ),
        Effect.andThen(Effect.forkIn(Scope.close(scope, Exit.void), parentScope)),
        Effect.forkIn(scope),
      );
      const client: WsClient = session.client;
      return { scope, client } satisfies Connection;
    }).pipe(
      Effect.retry(connectionRetrySchedule),
      Effect.onError(() => Scope.close(scope, Exit.void)),
      Effect.mapError((error) => new RpcError({ message: error.message, cause: error })),
    );
  });

  const disconnect = Effect.fn("T3CodeRpcLive.disconnect")(function* () {
    const current = yield* SynchronizedRef.getAndSet(connection, Option.none<Connection>());
    if (Option.isSome(current)) {
      yield* Scope.close(current.value.scope, Exit.void);
    }
  });

  const getClient = Effect.fn("T3CodeRpcLive.getClient")(function* () {
    return yield* SynchronizedRef.modifyEffect(connection, (current) => {
      if (Option.isSome(current)) {
        return Effect.succeed([current.value.client, current] as const);
      }
      return openConnection().pipe(Effect.map((next) => [next.client, Option.some(next)] as const));
    });
  });

  return T3CodeRpc.of({
    getClient: getClient(),
    disconnect: disconnect(),
    reconnect: disconnect().pipe(Effect.andThen(getClient())),
  });
});

export const T3CodeRpcLive = Layer.effectContext(
  makeT3CodeRpc().pipe(Effect.map((rpc) => Context.make(T3CodeRpc, rpc))),
);
