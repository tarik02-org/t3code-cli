import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { T3CodeRpcOperations, T3CodeRpcOperationsLive } from "../rpc/operation.ts";
import { T3CodeRpc } from "../rpc/service.ts";
import { T3CodeRpcLayer } from "./layer.ts";
import {
  T3CodePreparedConnectionProvider,
  T3CodePreparedConnectionProviderLive,
} from "./prepared.ts";
import { T3CodeConnectionProvider, makeT3CodeConnectionProvider } from "./service.ts";

/**
 * Builds the services for one environment inside the caller's scope, for hosts that talk to
 * several environments at once. `get` runs on every (re)connect, so it can return a rotated token.
 */
export const makeT3CodeClient = Effect.fn("makeT3CodeClient")(function* (
  get: T3CodeConnectionProvider["Service"]["get"],
) {
  const context = yield* Layer.build(
    T3CodeRpcOperationsLive.pipe(
      Layer.provideMerge(Layer.mergeAll(T3CodeRpcLayer, T3CodePreparedConnectionProviderLive)),
      Layer.provide(Layer.succeed(T3CodeConnectionProvider, makeT3CodeConnectionProvider(get))),
    ),
  );
  return {
    rpc: Context.get(context, T3CodeRpc),
    operations: Context.get(context, T3CodeRpcOperations),
    preparedConnection: Context.get(context, T3CodePreparedConnectionProvider),
  };
});

export type T3CodeClient = Effect.Success<ReturnType<typeof makeT3CodeClient>>;
