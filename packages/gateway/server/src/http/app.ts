import * as Http from "node:http";
import { GatewayRpcs } from "@t3code-gateway/contracts/rpc";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpStaticServer from "effect/http/HttpStaticServer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { AuthService } from "../auth/service.ts";
import { layer as secretEncryptionLayer } from "../crypto/secret-encryption.ts";
import { configLayer, GatewayRuntimeConfig } from "../config.ts";
import { GatewayDatabase, layer as gatewayDatabaseLayer } from "../db/database.ts";
import { layer as authRepositoryLayer } from "../db/auth-repository.ts";
import { layer as environmentRepositoryLayer } from "../db/environment-repository.ts";
import { layer as environmentClientSessionRepositoryLayer } from "../db/environment-client-session-repository.ts";
import { layer as mcpUpstreamCredentialRepositoryLayer } from "../db/mcp-upstream-credential-repository.ts";
import { layer as mcpGrantRepositoryLayer } from "../db/mcp-grant-repository.ts";
import { layer as mcpGrantsLayer } from "../mcp/grants.ts";
import { layer as mcpRelayLayer } from "../mcp/relay.ts";
import { layer as mcpUpstreamClientsLayer } from "../mcp/upstream-clients.ts";
import { layer as companionEnvironmentsLayer } from "../companion/environments-live.ts";
import { CompanionFollows, layer as companionFollowsLayer } from "../companion/follows.ts";
import { CompanionInbox, layer as companionInboxLayer } from "../companion/inbox.ts";
import { runCompanionWatcher } from "../companion/watcher.ts";
import { layer as companionWebhooksLayer } from "../companion/webhooks.ts";
import { layer as companionFollowRepositoryLayer } from "../db/companion-follow-repository.ts";
import { layer as companionInboxRepositoryLayer } from "../db/companion-inbox-repository.ts";
import { layer as companionWebhookRepositoryLayer } from "../db/companion-webhook-repository.ts";
import { layer as mcpOAuthLayer } from "../mcp/oauth.ts";
import { layer as mcpOAuthRoutesLayer } from "./mcp-oauth-routes.ts";
import { layer as mcpRoutesLayer } from "./mcp-routes.ts";
import { layer as webhookRoutesLayer } from "./webhook-routes.ts";
import { SettingsRepositoryLive } from "../db/settings-repository.ts";
import {
  AdminTokenRotation,
  AdminTokenRotationLive,
} from "../environments/admin-token-rotation.ts";
import {
  EnvironmentClientSessions,
  layer as environmentClientSessionsLayer,
} from "../environments/client-sessions.ts";
import { ADMIN_TOKEN_SWEEP_INTERVAL } from "../environments/constants.ts";
import { layer as environmentServiceLayer } from "../environments/service.ts";
import { layer as peerLinkClientLayer } from "../environments/peer-link-client.ts";
import {
  EnvironmentPeerLinks,
  layer as environmentPeerLinksLayer,
} from "../environments/peer-links.ts";
import { layer as environmentPeerLinkRepositoryLayer } from "../db/environment-peer-link-repository.ts";
import {
  layer as mcpUpstreamCredentialsLayer,
  McpUpstreamCredentials,
} from "../mcp/upstream-credentials.ts";
import { layer as adminWebRoutesLayer } from "./admin-web-routes.ts";
import { layer as authRoutesLayer } from "./auth-routes.ts";
import { layer as environmentRoutesLayer } from "./environment-routes.ts";
import { layer as gatewaySessionMiddlewareLayer } from "./gateway-session-middleware.ts";
import { layer as rpcHandlersLayer } from "./rpc-handlers.ts";
import { layer as t3codeWebRoutesLayer } from "./t3code-web-routes.ts";
import { layer as traefikRoutesLayer } from "./traefik-routes.ts";
import { sessionGuard } from "./session-guard.ts";
import { layer as authLayer } from "../auth/service.ts";
import { layer as traefikReconcilerLayer, TraefikReconciler } from "../traefik/reconciler.ts";
import { T3CodeWebService, T3CodeWebServiceLive } from "../t3code-web/service.ts";

const foundationLayer = Layer.mergeAll(
  configLayer,
  NodeCrypto.layer,
  NodeHttpServer.layerHttpServices,
  NodeServices.layer,
);

// Services read their tables while their layers are built, so the schema is migrated first.
const databaseLiveLayer = Layer.effect(
  GatewayDatabase,
  Effect.gen(function* () {
    const database = yield* GatewayDatabase;
    yield* database.runMigrations;
    return database;
  }),
).pipe(Layer.provide(gatewayDatabaseLayer), Layer.provide(foundationLayer));

const authRepositoryLiveLayer = authRepositoryLayer.pipe(Layer.provide(databaseLiveLayer));

const environmentRepositoryLiveLayer = environmentRepositoryLayer.pipe(
  Layer.provide(databaseLiveLayer),
);

const settingsRepositoryLiveLayer = SettingsRepositoryLive.pipe(Layer.provide(databaseLiveLayer));

const authLiveLayer = authLayer.pipe(
  Layer.provide(authRepositoryLiveLayer),
  Layer.provide(foundationLayer),
);

const secretLiveLayer = secretEncryptionLayer.pipe(Layer.provide(foundationLayer));

const adminTokenRotationLiveLayer = AdminTokenRotationLive.pipe(
  Layer.provide(secretLiveLayer),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(environmentRepositoryLiveLayer),
  Layer.provide(foundationLayer),
);

const environmentClientSessionsLiveLayer = environmentClientSessionsLayer.pipe(
  Layer.provide(adminTokenRotationLiveLayer),
  Layer.provide(environmentClientSessionRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(NodeSocket.layerWebSocketConstructor),
  Layer.provide(environmentRepositoryLiveLayer),
);

const mcpUpstreamCredentialsLiveLayer = mcpUpstreamCredentialsLayer.pipe(
  Layer.provide(adminTokenRotationLiveLayer),
  Layer.provide(mcpUpstreamCredentialRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
  Layer.provide(secretLiveLayer),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(environmentRepositoryLiveLayer),
  Layer.provide(foundationLayer),
);

const mcpGrantsLiveLayer = mcpGrantsLayer.pipe(
  Layer.provide(mcpGrantRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
  Layer.provide(environmentRepositoryLiveLayer),
  Layer.provide(foundationLayer),
);

const mcpOAuthLiveLayer = mcpOAuthLayer.pipe(
  Layer.provide(mcpGrantsLiveLayer),
  Layer.provide(mcpGrantRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
  Layer.provide(secretLiveLayer),
  Layer.provide(foundationLayer),
);

const mcpUpstreamClientsLiveLayer = mcpUpstreamClientsLayer.pipe(
  Layer.provide(mcpUpstreamCredentialsLiveLayer),
);

const companionEnvironmentsLiveLayer = companionEnvironmentsLayer.pipe(
  Layer.provide(mcpUpstreamClientsLiveLayer),
  Layer.provide(adminTokenRotationLiveLayer),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(NodeSocket.layerWebSocketConstructor),
  Layer.provide(environmentRepositoryLiveLayer),
);

const companionInboxLiveLayer = companionInboxLayer.pipe(
  Layer.provide(companionEnvironmentsLiveLayer),
  Layer.provide(companionInboxRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
  Layer.provide(foundationLayer),
);

const companionFollowsLiveLayer = companionFollowsLayer.pipe(
  Layer.provide(companionInboxLiveLayer),
  Layer.provide(companionEnvironmentsLiveLayer),
  Layer.provide(companionFollowRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
);

const companionWebhooksLiveLayer = companionWebhooksLayer.pipe(
  Layer.provide(companionEnvironmentsLiveLayer),
  Layer.provide(companionInboxLiveLayer),
  Layer.provide(companionWebhookRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
  Layer.provide(secretLiveLayer),
  Layer.provide(foundationLayer),
);

const mcpRelayLiveLayer = mcpRelayLayer.pipe(
  Layer.provide(mcpUpstreamClientsLiveLayer),
  Layer.provide(companionFollowsLiveLayer),
  Layer.provide(companionInboxLiveLayer),
  Layer.provide(companionWebhooksLiveLayer),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(environmentRepositoryLiveLayer),
);

const environmentPeerLinksLiveLayer = environmentPeerLinksLayer.pipe(
  Layer.provide(
    peerLinkClientLayer.pipe(
      Layer.provide(adminTokenRotationLiveLayer),
      Layer.provide(NodeHttpClient.layerFetch),
      Layer.provide(NodeSocket.layerWebSocketConstructor),
    ),
  ),
  Layer.provide(environmentPeerLinkRepositoryLayer.pipe(Layer.provide(databaseLiveLayer))),
  Layer.provide(environmentRepositoryLiveLayer),
  Layer.provide(foundationLayer),
);

const environmentLiveLayer = environmentServiceLayer.pipe(
  Layer.provide(environmentPeerLinksLiveLayer),
  Layer.provide(environmentClientSessionsLiveLayer),
  Layer.provide(mcpUpstreamCredentialsLiveLayer),
  Layer.provide(adminTokenRotationLiveLayer),
  Layer.provide(secretLiveLayer),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(environmentRepositoryLiveLayer),
  Layer.provide(foundationLayer),
);

const t3codeWebLiveLayer = T3CodeWebServiceLive.pipe(
  Layer.provide(settingsRepositoryLiveLayer),
  Layer.provide(secretLiveLayer),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(foundationLayer),
);

const traefikLiveLayer = traefikReconcilerLayer.pipe(
  Layer.provide(environmentLiveLayer),
  Layer.provide(foundationLayer),
);

const bootstrapLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const t3codeWeb = yield* T3CodeWebService;
    yield* t3codeWeb.initialize;
    yield* t3codeWeb.runAutomaticUpdate.pipe(
      Effect.catchTag("T3CodeWebFailure", (error) =>
        Effect.logWarning(`T3 Code update check failed: ${error.message}`),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* t3codeWeb.runAutomaticUpdate.pipe(
      Effect.catchTag("T3CodeWebFailure", (error) =>
        Effect.logWarning(`T3 Code update check failed: ${error.message}`),
      ),
      Effect.repeat(Schedule.spaced("6 hours")),
      Effect.forkScoped({ startImmediately: false }),
    );
    const auth = yield* AuthService;
    yield* auth.bootstrapFirstUser();
    const traefik = yield* TraefikReconciler;
    yield* traefik.reconcile();
    const adminTokens = yield* AdminTokenRotation;
    yield* adminTokens.sweep.pipe(
      Effect.repeat(Schedule.spaced(ADMIN_TOKEN_SWEEP_INTERVAL)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const mcpCredentials = yield* McpUpstreamCredentials;
    yield* mcpCredentials.sweep.pipe(
      Effect.repeat(Schedule.spaced(ADMIN_TOKEN_SWEEP_INTERVAL)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const clientSessions = yield* EnvironmentClientSessions;
    yield* clientSessions.run;
    const peerLinks = yield* EnvironmentPeerLinks;
    yield* peerLinks.run;
    const companionInbox = yield* CompanionInbox;
    yield* Effect.forkScoped(companionInbox.run, { startImmediately: true });
    const companion = yield* CompanionFollows;
    yield* Effect.forkScoped(companion.run, { startImmediately: true });
    yield* Effect.forkScoped(runCompanionWatcher, { startImmediately: true });
  }),
).pipe(
  Layer.provide(companionFollowsLiveLayer),
  Layer.provide(companionInboxLiveLayer),
  Layer.provide(companionWebhooksLiveLayer),
  Layer.provide(companionEnvironmentsLiveLayer),
  Layer.provide(traefikLiveLayer),
  Layer.provide(authLiveLayer),
  Layer.provide(adminTokenRotationLiveLayer),
  Layer.provide(mcpUpstreamCredentialsLiveLayer),
  Layer.provide(environmentClientSessionsLiveLayer),
  Layer.provide(environmentPeerLinksLiveLayer),
);

const gatewayRpcLayer = RpcServer.layerHttp({
  group: GatewayRpcs,
  path: "/api/gateway/rpc",
  protocol: "http",
}).pipe(Layer.provide(rpcHandlersLayer), Layer.provide(RpcSerialization.layerJson));

const routesLayer = Layer.mergeAll(
  adminWebRoutesLayer,
  authRoutesLayer,
  gatewayRpcLayer,
  environmentRoutesLayer,
  t3codeWebRoutesLayer,
  traefikRoutesLayer,
  mcpRoutesLayer,
  mcpOAuthRoutesLayer,
  webhookRoutesLayer,
).pipe(
  Layer.provideMerge(companionWebhooksLiveLayer),
  Layer.provideMerge(mcpOAuthLiveLayer),
  Layer.provideMerge(mcpRelayLiveLayer),
  Layer.provideMerge(mcpGrantsLiveLayer),
  Layer.provideMerge(mcpUpstreamCredentialsLiveLayer),
  HttpRouter.provideRequest(configLayer),
  Layer.provideMerge(traefikLiveLayer),
  Layer.provideMerge(environmentLiveLayer),
  Layer.provideMerge(environmentPeerLinksLiveLayer),
  Layer.provideMerge(authLiveLayer),
  Layer.provideMerge(environmentRepositoryLiveLayer),
  Layer.provideMerge(settingsRepositoryLiveLayer),
  Layer.provideMerge(t3codeWebLiveLayer),
  Layer.provideMerge(authRepositoryLiveLayer),
  Layer.provideMerge(databaseLiveLayer),
  Layer.provideMerge(foundationLayer),
);

const adminStaticLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* GatewayRuntimeConfig;
    const adminStaticRoot = Option.getOrNull(config.adminStaticRoot);
    if (adminStaticRoot === null) {
      return Layer.empty;
    }

    return HttpStaticServer.layer({
      root: adminStaticRoot,
      prefix: "/admin",
      spa: true,
      index: "index.html",
    });
  }),
).pipe(Layer.provide(foundationLayer));

const t3codeWebStaticLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* GatewayRuntimeConfig;
    const t3codeWebStaticRoot = Option.getOrNull(config.t3codeWebStaticRoot);
    if (config.t3codeWebEnabled === false || t3codeWebStaticRoot === null) {
      return Layer.empty;
    }

    return HttpStaticServer.layer({
      root: t3codeWebStaticRoot,
      prefix: "/",
      spa: true,
      index: "index.html",
    });
  }),
).pipe(Layer.provide(foundationLayer));

const gatewayAppLayer = HttpRouter.layer.pipe(
  Layer.provideMerge(t3codeWebStaticLayer),
  Layer.provideMerge(routesLayer),
  Layer.provideMerge(adminStaticLayer),
  Layer.provideMerge(bootstrapLayer),
);

const serverLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* GatewayRuntimeConfig;
    return NodeHttpServer.layer(() => Http.createServer(), {
      host: config.listenHost,
      port: config.listenPort,
    });
  }),
).pipe(Layer.provide(foundationLayer));

// The outermost boundary: a failure no route answered becomes a 500.
const serveLayer = HttpRouter.serve(gatewayAppLayer, {
  middleware: (handler) => sessionGuard(handler).pipe(Effect.orDie),
});

export const runtimeLayer = serveLayer.pipe(
  Layer.provide(serverLayer),
  Layer.provideMerge(foundationLayer),
  Layer.provideMerge(databaseLiveLayer),
  Layer.provideMerge(authRepositoryLiveLayer),
  Layer.provideMerge(environmentRepositoryLiveLayer),
  Layer.provideMerge(settingsRepositoryLiveLayer),
  Layer.provideMerge(t3codeWebLiveLayer),
  Layer.provideMerge(authLiveLayer),
  Layer.provideMerge(environmentLiveLayer),
  Layer.provideMerge(traefikLiveLayer),
  Layer.provideMerge(gatewaySessionMiddlewareLayer),
);
