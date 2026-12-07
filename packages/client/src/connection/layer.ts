import * as Layer from "effect/Layer";

import { T3CodePreparedConnectionProviderLive } from "./prepared.ts";
import { T3CodeRpcLive } from "../rpc/layer.ts";
import { T3CodeRpcSessionFactoryLive } from "../rpc/session.ts";

export function makeT3CodeRpcLayer() {
  return T3CodeRpcLive.pipe(
    Layer.provide(
      Layer.mergeAll(T3CodePreparedConnectionProviderLive, T3CodeRpcSessionFactoryLive),
    ),
  );
}

export const T3CodeRpcLayer = makeT3CodeRpcLayer();
