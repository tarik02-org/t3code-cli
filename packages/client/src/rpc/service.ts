import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";

import type { RpcError } from "./error.ts";

export type WsClient = WsRpcProtocolClient;

export type T3CodeRpcService = {
  readonly getClient: Effect.Effect<WsClient, RpcError>;
  readonly reconnect: Effect.Effect<WsClient, RpcError>;
  readonly disconnect: Effect.Effect<void>;
};

export class T3CodeRpc extends Context.Service<T3CodeRpc, T3CodeRpcService>()(
  "@tarik02/t3code-client/T3CodeRpc",
) {}
