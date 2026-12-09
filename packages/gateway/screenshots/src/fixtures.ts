import {
  GatewayRequestContext,
  GatewaySessionMiddleware,
} from "@t3code-gateway/contracts/gateway-session";
import {
  GetCurrentUser,
  GetGatewayStatus,
  ListEnvironmentClients,
  ListEnvironmentPeerLinks,
  ListEnvironments,
  ListEnvironmentTags,
} from "@t3code-gateway/contracts/rpc";
import type {
  CurrentUser,
  EnvironmentClientSession,
  EnvironmentPeerLink,
  EnvironmentRecord,
  EnvironmentTag,
  GatewayStatus,
} from "@t3code-gateway/contracts/schemas";
import { DEFAULT_BROWSER_TOKEN_SCOPES } from "@t3code-gateway/contracts/schemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

const currentUser = {
  id: "screenshot-user",
  username: "admin",
} satisfies CurrentUser;

const gatewayStatus = {
  ok: true,
  version: "screenshot-build",
  database: { migrated: true },
  t3codeWeb: {
    available: true,
    updateChannel: "nightly",
    autoUpdate: false,
    autoGc: false,
    githubTokenConfigured: false,
    keepRecent: { stable: 2, nightly: 2 },
    versions: [
      {
        channel: "stable",
        version: "2026.9.700",
        source: "bundled",
        active: false,
        pinned: true,
        forcedPinned: true,
      },
      {
        channel: "nightly",
        version: "2026.9.701-nightly.20261008.553",
        source: "bundled",
        active: true,
        pinned: true,
        forcedPinned: true,
      },
    ],
  },
} satisfies GatewayStatus;

const environmentId = (slug: string) => `screenshot-${slug}`;

const browserTokenScopes = [...DEFAULT_BROWSER_TOKEN_SCOPES];

const environmentEntries: ReadonlyArray<readonly [slug: string, label: string]> = [
  ["workstation", "Workstation"],
  ["build-server", "Build Server"],
  ["design-lab", "Design Lab"],
  ["home-server", "Home Server"],
  ["laptop", "Laptop"],
  ["remote-lab", "Remote Lab"],
  ["ci-runner", "CI Runner"],
];

const environments = environmentEntries.map(([slug, label]) => ({
  environmentId: environmentId(slug),
  slug,
  label,
  enabled: true,
  mcpEnabled: true,
  endpoint: `https://${slug}.internal.example.com`,
  publicUrl: `https://${slug}.code.example.com/`,
  browserTokenScopes,
  adminTokenStatus: {
    _tag: "Healthy",
    expiresAt: "2026-09-01T09:00:00.000Z",
    lastCheckedAt: "2026-08-23T09:00:00.000Z",
  },
  createdAt: "2026-07-01T09:00:00.000Z",
  updatedAt: "2026-07-01T09:00:00.000Z",
})) satisfies ReadonlyArray<EnvironmentRecord>;

const clientScopes = [
  ...DEFAULT_BROWSER_TOKEN_SCOPES,
  "access:read",
  "access:write",
  "relay:write",
];

const clients = [
  {
    sessionId: "screenshot-workstation",
    subject: "workstation",
    scopes: clientScopes,
    method: "bearer-access-token",
    client: {
      label: "Workstation",
      ipAddress: "192.0.2.10",
      deviceType: "desktop",
      os: "macOS",
      browser: "T3 Code",
    },
    issuedAt: "2026-07-01T09:00:00.000Z",
    expiresAt: "2027-07-01T09:00:00.000Z",
    lastConnectedAt: "2026-07-26T09:00:00.000Z",
    connected: true,
    current: false,
  },
  {
    sessionId: "screenshot-cli",
    subject: "cli-automation",
    scopes: clientScopes,
    method: "bearer-access-token",
    client: {
      label: "CLI automation",
      ipAddress: "192.0.2.11",
      deviceType: "bot",
    },
    issuedAt: "2026-07-01T09:00:00.000Z",
    expiresAt: "2027-07-01T09:00:00.000Z",
    lastConnectedAt: "2026-07-26T08:00:00.000Z",
    connected: false,
    current: false,
  },
  {
    sessionId: "screenshot-design-laptop",
    subject: "design-laptop",
    scopes: clientScopes,
    method: "bearer-access-token",
    client: {
      label: "Design laptop",
      ipAddress: "192.0.2.12",
      deviceType: "desktop",
      os: "Windows",
      browser: "T3 Code",
    },
    issuedAt: "2026-07-01T09:00:00.000Z",
    expiresAt: "2027-07-01T09:00:00.000Z",
    lastConnectedAt: "2026-07-25T18:00:00.000Z",
    connected: false,
    current: false,
  },
  {
    sessionId: "screenshot-browser",
    subject: "browser-client",
    scopes: clientScopes,
    method: "browser-session-cookie",
    client: {
      label: "Browser client",
      ipAddress: "192.0.2.13",
      deviceType: "unknown",
      os: "Linux",
      browser: "Chrome",
    },
    issuedAt: "2026-07-01T09:00:00.000Z",
    expiresAt: "2027-07-01T09:00:00.000Z",
    lastConnectedAt: "2026-07-25T16:00:00.000Z",
    connected: false,
    current: false,
  },
  {
    sessionId: "screenshot-build-agent",
    subject: "build-agent",
    scopes: clientScopes,
    method: "bearer-access-token",
    client: {
      label: "Build agent",
      ipAddress: "192.0.2.14",
      deviceType: "bot",
    },
    issuedAt: "2026-07-01T09:00:00.000Z",
    expiresAt: "2027-07-01T09:00:00.000Z",
    lastConnectedAt: "2026-07-25T14:00:00.000Z",
    connected: false,
    current: false,
  },
  {
    sessionId: "screenshot-review-station",
    subject: "review-station",
    scopes: clientScopes,
    method: "bearer-access-token",
    client: {
      label: "Review station",
      ipAddress: "192.0.2.15",
      deviceType: "desktop",
      os: "macOS",
      browser: "T3 Code",
    },
    issuedAt: "2026-07-01T09:00:00.000Z",
    expiresAt: "2027-07-01T09:00:00.000Z",
    lastConnectedAt: "2026-07-25T12:00:00.000Z",
    connected: false,
    current: false,
  },
  {
    sessionId: "screenshot-remote-lab",
    subject: "remote-lab",
    scopes: clientScopes,
    method: "bearer-access-token",
    client: {
      label: "Remote lab",
      ipAddress: "192.0.2.16",
      deviceType: "desktop",
      os: "Linux",
      browser: "T3 Code",
    },
    issuedAt: "2026-07-01T09:00:00.000Z",
    expiresAt: "2027-07-01T09:00:00.000Z",
    lastConnectedAt: "2026-07-25T10:00:00.000Z",
    connected: false,
    current: false,
  },
] satisfies ReadonlyArray<EnvironmentClientSession>;

const tags = [
  {
    name: "frontend",
    access: "approval-required",
    environmentIds: ["workstation", "design-lab", "laptop"].map(environmentId),
  },
  {
    name: "infra",
    access: "read-only",
    environmentIds: ["workstation", "build-server", "home-server", "ci-runner"].map(environmentId),
  },
  {
    name: "lab",
    access: "auto",
    environmentIds: ["design-lab", "remote-lab"].map(environmentId),
  },
] satisfies ReadonlyArray<EnvironmentTag>;

const workstationPeerLink = (
  target: string,
  link: Partial<Omit<EnvironmentPeerLink, "sourceEnvironmentId" | "targetEnvironmentId">>,
): EnvironmentPeerLink => ({
  sourceEnvironmentId: environmentId("workstation"),
  targetEnvironmentId: environmentId(target),
  access: null,
  manual: false,
  tags: [],
  tagAccess: null,
  linkedAt: "2026-07-26T08:00:00.000Z",
  expiresAt: "2026-08-25T08:00:00.000Z",
  peerStatus: "reachable",
  lastAttemptAt: "2026-07-26T08:00:00.000Z",
  lastFailure: null,
  ...link,
});

const notLinkedYet = {
  linkedAt: null,
  expiresAt: null,
  peerStatus: null,
} as const;

const workstationPeerLinks = [
  workstationPeerLink("build-server", {
    access: "read-only",
    tags: ["infra"],
    tagAccess: "read-only",
  }),
  workstationPeerLink("design-lab", {
    access: "approval-required",
    tags: ["frontend"],
    tagAccess: "approval-required",
  }),
  workstationPeerLink("home-server", {
    access: "full-access",
    manual: true,
    tags: ["infra"],
    tagAccess: "read-only",
  }),
  workstationPeerLink("laptop", {
    access: "approval-required",
    tags: ["frontend"],
    tagAccess: "approval-required",
    peerStatus: "unreachable",
  }),
  workstationPeerLink("remote-lab", { ...notLinkedYet, manual: true, lastAttemptAt: null }),
  workstationPeerLink("ci-runner", {
    ...notLinkedYet,
    access: "read-only",
    tags: ["infra"],
    tagAccess: "read-only",
    lastFailure: "Could not reach https://ci-runner.code.example.com/: timed out after 30 s",
  }),
];

const ScreenshotRpcs = RpcGroup.make(
  GetCurrentUser,
  GetGatewayStatus,
  ListEnvironments,
  ListEnvironmentClients,
  ListEnvironmentTags,
  ListEnvironmentPeerLinks,
);

const screenshotRpcHandlers = ScreenshotRpcs.toLayer(
  ScreenshotRpcs.of({
    "gateway.auth.me": () => Effect.succeed(currentUser),
    "gateway.status": () => Effect.succeed(gatewayStatus),
    "gateway.environments.list": () => Effect.succeed(environments),
    "gateway.environments.clients.list": () => Effect.succeed(clients),
    "gateway.environments.tags.list": () => Effect.succeed(tags),
    "gateway.environments.peerLinks.list": () => Effect.succeed(workstationPeerLinks),
  }),
);

const screenshotSessionMiddleware = Layer.succeed(GatewaySessionMiddleware, (effect) =>
  Effect.provideService(effect, GatewayRequestContext, {
    sessionToken: undefined,
    secure: false,
    origin: "https://gateway.example.com",
  }),
);

export const screenshotRpcLayer = RpcServer.layerHttp({
  group: ScreenshotRpcs,
  path: "/api/gateway/rpc",
  protocol: "http",
}).pipe(
  Layer.provide(screenshotRpcHandlers),
  Layer.provide(screenshotSessionMiddleware),
  Layer.provide(RpcSerialization.layerJson),
);
