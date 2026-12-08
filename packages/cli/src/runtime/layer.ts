import * as Layer from "effect/Layer";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";

import { T3ApplicationLive } from "../application/layer.ts";
import { T3AuthLive } from "../auth/layer.ts";
import { T3LocalAuthLive } from "../auth/local.ts";
import { T3LocalAuthOriginLive } from "../auth/local-origin.ts";
import { T3LocalAuthTokenLive } from "../auth/local-token.ts";
import { T3CodeAuthPairingLive, T3CodeAuthTransportLive } from "../auth/remote/index.ts";
import * as Config from "../config/config.ts";
import * as Credential from "../config/credential/service.ts";
import * as Selection from "../config/selection/service.ts";
import { T3EnvironmentLive } from "../server/environment.ts";
import { T3CodeOrchestrationLive } from "../server/orchestration.ts";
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
const T3EnvironmentLayer = T3EnvironmentLive.pipe(Layer.provide(T3ConfigLayer));
export const T3OrchestrationLayer = T3CodeOrchestrationLive.pipe(
  Layer.provideMerge(T3EnvironmentLayer),
);
const T3ApplicationLayer = T3ApplicationLive.pipe(Layer.provide(T3OrchestrationLayer));

export const BaseAppLayer = Layer.mergeAll(
  T3ConfigLayer,
  T3AuthLayer,
  T3OrchestrationLayer,
  T3ApplicationLayer,
  NodeCliPathLayer,
);

export const BaseAuthAppLayer = Layer.mergeAll(T3ConfigLayer, T3AuthLayer);

export const AuthAppLayer = BaseAuthAppLayer.pipe(Layer.provideMerge(Selection.layer));

export const AppLayer = BaseAppLayer.pipe(Layer.provideMerge(Selection.layer));
