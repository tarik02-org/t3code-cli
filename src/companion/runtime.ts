import { createServer } from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CredentialCipherNode from "../config/credential/cipher-node.ts";
import * as KeystoreKeyringNode from "../config/keystore/keyring-node.ts";
import { T3ConfigSelection } from "../config/selection/service.ts";
import { BaseAppLayer, T3LocalAuthOriginLayer, T3LocalAuthTokenLayer } from "../runtime/layer.ts";
import { type AgentSender, makeLocalAgentSender } from "./agent-sender.ts";
import type { ConnectEnvironment } from "./environments.ts";

/**
 * The process environment without `T3CODE_URL` and `T3CODE_TOKEN`, which would otherwise win
 * over the selected stored environment and point every connection at one server.
 */
const storedOnlyConfig = () => {
  const { T3CODE_URL: _url, T3CODE_TOKEN: _token, ...rest } = process.env;
  return ConfigProvider.layer(ConfigProvider.fromEnvRecord(rest));
};

/** The CLI's own service stack, pinned to one stored environment instead of the CLI selection. */
export const connectStoredEnvironment = (environmentName: string) =>
  BaseAppLayer.pipe(
    Layer.provideMerge(
      Layer.succeed(T3ConfigSelection, {
        getSelectedEnvironment: () => Effect.succeed(environmentName),
      }),
    ),
    Layer.provide(CredentialCipherNode.layerNode),
    Layer.provide(KeystoreKeyringNode.layerNode),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(storedOnlyConfig()),
  ) satisfies ReturnType<ConnectEnvironment<unknown, unknown>>;

export const companionDaemonPlatformLayer = (port: number) =>
  Layer.mergeAll(
    NodeCrypto.layer,
    NodeHttpServer.layer(createServer, { port, host: "127.0.0.1" }),
    T3LocalAuthTokenLayer.pipe(Layer.provide(NodeCrypto.layer)),
    T3LocalAuthOriginLayer,
    NodeHttpClient.layerUndici,
  );

/**
 * Agent-marked notices need an MCP client session, which the companion can mint only for an
 * environment whose T3 home is on this machine; remote ones fall back to plain dispatches.
 */
export const makeCompanionAgentSender = (environment: {
  readonly name: string;
  readonly url: string;
  readonly local: boolean;
}) =>
  environment.local
    ? makeLocalAgentSender(environment).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `could not set up agent-marked notices for ${environment.name}`,
            cause,
          ).pipe(Effect.as(Option.none<AgentSender>())),
        ),
      )
    : Effect.succeed(Option.none<AgentSender>());
