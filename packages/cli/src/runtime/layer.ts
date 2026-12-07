import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeSocket from "@effect/platform-node/NodeSocket";

import { T3ApplicationLive } from "../application/layer.ts";
import { T3AuthLive } from "../auth/layer.ts";
import { T3LocalAuthLive } from "../auth/local.ts";
import { T3LocalAuthOriginLive } from "../auth/local-origin.ts";
import { T3LocalAuthTokenLive } from "../auth/local-token.ts";
import { T3CodeAuthPairingLive } from "@tarik02/t3code-client/auth";
import { T3CodeAuthTransportLive } from "@tarik02/t3code-client/auth";
import * as Config from "../config/config.ts";
import * as Credential from "../config/credential/service.ts";
import * as Selection from "../config/selection/service.ts";
import { T3CodeConnectionError } from "@tarik02/t3code-client/connection";
import { T3CodePreparedConnectionProviderLive } from "@tarik02/t3code-client/connection";
import {
  T3CodeConnectionProvider,
  makeT3CodeConnectionProvider,
} from "@tarik02/t3code-client/connection";
import { T3CodeOrchestrationLive } from "@tarik02/t3code-client/orchestration";
import { T3CodeRpcLive } from "@tarik02/t3code-client/rpc";
import { T3CodeRpcOperationsLive } from "@tarik02/t3code-client/rpc";
import { T3CodeRpcSessionFactoryLive } from "@tarik02/t3code-client/rpc";
import { NodeSqlClientFactoryLive } from "../sql/node-sqlite-client.ts";
import { NodeCliPathLayer } from "../cli-path/layer.ts";

export const T3ConfigLayer = Config.layer.pipe(Layer.provide(Credential.layer));
export const T3AuthTransportLayer = T3CodeAuthTransportLive.pipe(
  Layer.provide(NodeHttpClient.layerUndici),
);
export const T3LocalAuthOriginLayer = T3LocalAuthOriginLive;
export const T3LocalAuthTokenLayer = T3LocalAuthTokenLive.pipe(
  Layer.provide(NodeSqlClientFactoryLive),
);
export const T3LocalAuthLayer = T3LocalAuthLive.pipe(
  Layer.provide(Layer.mergeAll(T3LocalAuthOriginLayer, T3LocalAuthTokenLayer)),
);
export const T3AuthPairingLayer = T3CodeAuthPairingLive.pipe(Layer.provide(T3AuthTransportLayer));
export const T3AuthLayer = T3AuthLive.pipe(
  Layer.provide(
    Layer.mergeAll(T3ConfigLayer, T3AuthTransportLayer, T3LocalAuthLayer, T3AuthPairingLayer),
  ),
);
const T3ConfigConnectionProviderLayer = Layer.effect(
  T3CodeConnectionProvider,
  Effect.gen(function* () {
    const config = yield* Config.T3Config;
    return makeT3CodeConnectionProvider(
      config.resolve().pipe(
        Effect.map((resolved) => ({
          origin: { url: resolved.url },
          auth: { token: resolved.token },
        })),
        Effect.mapError(
          (error) =>
            new T3CodeConnectionError({
              message: "failed to resolve T3 Code connection from CLI config",
              cause: error,
            }),
        ),
      ),
    );
  }),
).pipe(Layer.provide(T3ConfigLayer));

const T3PreparedConnectionLayer = T3CodePreparedConnectionProviderLive.pipe(
  Layer.provide(Layer.mergeAll(T3ConfigConnectionProviderLayer, NodeHttpClient.layerUndici)),
);
const T3RpcLayer = T3CodeRpcLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      T3PreparedConnectionLayer,
      T3CodeRpcSessionFactoryLive.pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
    ),
  ),
);
const T3RpcOperationsLayer = T3CodeRpcOperationsLive.pipe(Layer.provide(T3RpcLayer));
export const T3OrchestrationLayer = T3CodeOrchestrationLive.pipe(
  Layer.provide(
    Layer.mergeAll(T3RpcOperationsLayer, T3PreparedConnectionLayer, NodeHttpClient.layerUndici),
  ),
);
const T3ApplicationLayer = T3ApplicationLive.pipe(
  Layer.provide(Layer.mergeAll(T3RpcOperationsLayer, T3OrchestrationLayer)),
);

export const BaseAppLayer = Layer.mergeAll(
  T3ConfigLayer,
  T3AuthLayer,
  T3RpcLayer,
  T3RpcOperationsLayer,
  T3OrchestrationLayer,
  T3ApplicationLayer,
  NodeCliPathLayer,
);

export const BaseAuthAppLayer = Layer.mergeAll(T3ConfigLayer, T3AuthLayer);

export const AuthAppLayer = BaseAuthAppLayer.pipe(Layer.provideMerge(Selection.layer));

export const AppLayer = BaseAppLayer.pipe(Layer.provideMerge(Selection.layer));
