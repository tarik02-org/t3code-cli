import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";

import type { RpcError } from "./error.ts";

export type WsClient = WsRpcProtocolClient;

export type T3RpcService = {
  readonly getClient: Effect.Effect<WsClient, RpcError>;
  readonly reconnect: Effect.Effect<WsClient, RpcError>;
  readonly disconnect: Effect.Effect<void>;
};

export class T3Rpc extends Context.Service<T3Rpc, T3RpcService>()("@tarik02/t3code-client/T3Rpc") {}
