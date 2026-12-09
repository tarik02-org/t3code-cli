import * as Schema from "effect/Schema";

export const T3CodeWebVersionSource = Schema.Literals(["bundled", "downloaded"]);
const T3CodeWebRetentionCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export type T3CodeWebVersionSource = typeof T3CodeWebVersionSource.Type;

export const T3CodeWebVersion = Schema.Struct({
  channel: Schema.Literals(["stable", "nightly"]),
  version: Schema.String,
  source: T3CodeWebVersionSource,
  active: Schema.Boolean,
  pinned: Schema.Boolean,
  forcedPinned: Schema.Boolean,
});

export type T3CodeWebVersion = typeof T3CodeWebVersion.Type;

export const T3CodeWebRelease = Schema.Struct({
  channel: Schema.Literals(["stable", "nightly"]),
  version: Schema.String,
  installed: Schema.Boolean,
});

export type T3CodeWebRelease = typeof T3CodeWebRelease.Type;

export const T3CodeWebStatus = Schema.Struct({
  available: Schema.Boolean,
  updateChannel: Schema.Literals(["stable", "nightly"]),
  autoUpdate: Schema.Boolean,
  autoGc: Schema.Boolean,
  githubTokenConfigured: Schema.Boolean,
  keepRecent: Schema.Struct({
    stable: T3CodeWebRetentionCount,
    nightly: T3CodeWebRetentionCount,
  }),
  versions: Schema.Array(T3CodeWebVersion),
});

export type T3CodeWebStatus = typeof T3CodeWebStatus.Type;

export const GatewayStatus = Schema.Struct({
  ok: Schema.Boolean,
  version: Schema.String,
  database: Schema.Struct({
    migrated: Schema.Boolean,
  }),
  t3codeWeb: T3CodeWebStatus,
});

export type GatewayStatus = typeof GatewayStatus.Type;

export const T3CodeWebChannel = Schema.Literals(["stable", "nightly"]);

export type T3CodeWebChannel = typeof T3CodeWebChannel.Type;

export const UpdateT3CodeWebSettingsRequest = Schema.Struct({
  updateChannel: Schema.optional(T3CodeWebChannel),
  autoUpdate: Schema.optional(Schema.Boolean),
  autoGc: Schema.optional(Schema.Boolean),
  githubToken: Schema.optional(Schema.String),
  keepRecent: Schema.optional(
    Schema.Struct({
      stable: T3CodeWebRetentionCount,
      nightly: T3CodeWebRetentionCount,
    }),
  ),
});

export type UpdateT3CodeWebSettingsRequest = typeof UpdateT3CodeWebSettingsRequest.Type;

export const CheckT3CodeWebUpdatesRequest = Schema.Struct({
  channel: T3CodeWebChannel,
});

export type CheckT3CodeWebUpdatesRequest = typeof CheckT3CodeWebUpdatesRequest.Type;

export const T3CodeWebVersionRequest = Schema.Struct({
  channel: T3CodeWebChannel,
  version: Schema.String,
});

export type T3CodeWebVersionRequest = typeof T3CodeWebVersionRequest.Type;

export const SetT3CodeWebVersionPinRequest = Schema.Struct({
  channel: T3CodeWebChannel,
  version: Schema.NullOr(Schema.String),
});

export type SetT3CodeWebVersionPinRequest = typeof SetT3CodeWebVersionPinRequest.Type;

export const InstallT3CodeWebReleaseRequest = Schema.Struct({
  channel: T3CodeWebChannel,
  version: Schema.String,
});

export type InstallT3CodeWebReleaseRequest = typeof InstallT3CodeWebReleaseRequest.Type;

export class T3CodeWebFailure extends Schema.TaggedError<T3CodeWebFailure>()("T3CodeWebFailure", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
}) {}

export const LoginRequest = Schema.Struct({
  username: Schema.String,
  password: Schema.String,
});

export type LoginRequest = typeof LoginRequest.Type;

export const CurrentUser = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
});

export type CurrentUser = typeof CurrentUser.Type;

export const LoginResponse = Schema.Struct({
  user: CurrentUser,
});

export type LoginResponse = typeof LoginResponse.Type;

export const ChangePasswordRequest = Schema.Struct({
  currentPassword: Schema.String,
  nextPassword: Schema.String,
});

export type ChangePasswordRequest = typeof ChangePasswordRequest.Type;

export class AuthFailure extends Schema.TaggedError<AuthFailure>()("AuthFailure", {
  message: Schema.String,
}) {}

export const T3CodeCatalogEntryRequest = Schema.Struct({
  clientLabel: Schema.optional(Schema.String),
});

export type T3CodeCatalogEntryRequest = typeof T3CodeCatalogEntryRequest.Type;

export const BearerConnectionTarget = Schema.TaggedStruct("BearerConnectionTarget", {
  environmentId: Schema.String,
  label: Schema.String,
  connectionId: Schema.String,
});

export type BearerConnectionTarget = typeof BearerConnectionTarget.Type;

export const BearerConnectionProfile = Schema.TaggedStruct("BearerConnectionProfile", {
  connectionId: Schema.String,
  environmentId: Schema.String,
  label: Schema.String,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
});

export type BearerConnectionProfile = typeof BearerConnectionProfile.Type;

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: Schema.TaggedStruct("BearerConnectionCredential", {
    token: Schema.String,
  }),
});

export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

export const T3CodeCatalogEntryResponse = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  target: BearerConnectionTarget,
  profile: BearerConnectionProfile,
  credential: StoredConnectionCredential,
});

export type T3CodeCatalogEntryResponse = typeof T3CodeCatalogEntryResponse.Type;

/** T3 Code's standard client grant; T3 Code never infers these from broader scopes. */
export const DEFAULT_BROWSER_TOKEN_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
] as const;

export const EnvironmentInput = Schema.Struct({
  environmentId: Schema.optional(Schema.String),
  slug: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  endpoint: Schema.String,
  pairingCode: Schema.optional(Schema.String),
  adminBearerToken: Schema.optional(Schema.String),
  browserTokenScopes: Schema.optional(Schema.Array(Schema.String)),
});

export type EnvironmentInput = typeof EnvironmentInput.Type;

export const UpdateEnvironmentRequest = Schema.Struct({
  slug: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  endpoint: Schema.optional(Schema.String),
  pairingCode: Schema.optional(Schema.String),
  adminBearerToken: Schema.optional(Schema.String),
  browserTokenScopes: Schema.optional(Schema.Array(Schema.String)),
  enabled: Schema.optional(Schema.Boolean),
  mcpEnabled: Schema.optional(Schema.Boolean),
});

export type UpdateEnvironmentRequest = typeof UpdateEnvironmentRequest.Type;

export const EnvironmentAdminTokenStatus = Schema.Union([
  Schema.TaggedStruct("Unknown", {}),
  Schema.TaggedStruct("Healthy", {
    expiresAt: Schema.String,
    lastCheckedAt: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("RotationDue", {
    expiresAt: Schema.String,
    lastCheckedAt: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("Retrying", {
    expiresAt: Schema.NullOr(Schema.String),
    lastAttemptAt: Schema.String,
    message: Schema.String,
  }),
  Schema.TaggedStruct("RepairRequired", {
    expiresAt: Schema.NullOr(Schema.String),
    lastAttemptAt: Schema.String,
    message: Schema.String,
  }),
  Schema.TaggedStruct("Paused", {
    expiresAt: Schema.NullOr(Schema.String),
    lastCheckedAt: Schema.NullOr(Schema.String),
    lastFailure: Schema.NullOr(Schema.String),
  }),
]);

export type EnvironmentAdminTokenStatus = typeof EnvironmentAdminTokenStatus.Type;

export const EnvironmentRecord = Schema.Struct({
  environmentId: Schema.String,
  slug: Schema.String,
  label: Schema.String,
  enabled: Schema.Boolean,
  /** Whether agents reach this environment through the gateway's MCP relay. */
  mcpEnabled: Schema.Boolean,
  endpoint: Schema.String,
  publicUrl: Schema.String,
  descriptor: Schema.optional(Schema.Unknown),
  browserTokenScopes: Schema.Array(Schema.String),
  adminTokenStatus: EnvironmentAdminTokenStatus,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export type EnvironmentRecord = typeof EnvironmentRecord.Type;

export const CreateEnvironmentPairingLinkRequest = Schema.Struct({
  label: Schema.String,
  scopes: Schema.Array(Schema.String),
});

export type CreateEnvironmentPairingLinkRequest = typeof CreateEnvironmentPairingLinkRequest.Type;

export const EnvironmentPairingLink = Schema.Struct({
  label: Schema.String,
  scopes: Schema.Array(Schema.String),
  pairingCode: Schema.String,
  pairingUrl: Schema.String,
});

export type EnvironmentPairingLink = typeof EnvironmentPairingLink.Type;

export class EnvironmentFailure extends Schema.TaggedError<EnvironmentFailure>()(
  "EnvironmentFailure",
  {
    message: Schema.String,
    status: Schema.optional(Schema.Number),
  },
) {}

export const ValidateEnvironmentResponse = Schema.Struct({
  environmentId: Schema.String,
  descriptor: Schema.Unknown,
  publicUrl: Schema.String,
});

export type ValidateEnvironmentResponse = typeof ValidateEnvironmentResponse.Type;

export const TraefikConfigResponse = Schema.Struct({
  yaml: Schema.String,
  dynamicFilePath: Schema.optional(Schema.String),
});

export type TraefikConfigResponse = typeof TraefikConfigResponse.Type;

export const EnvironmentClientMetadataDeviceType = Schema.Literals([
  "desktop",
  "mobile",
  "tablet",
  "bot",
  "unknown",
]);

export type EnvironmentClientMetadataDeviceType = typeof EnvironmentClientMetadataDeviceType.Type;

export const EnvironmentClientMetadata = Schema.Struct({
  label: Schema.optional(Schema.String),
  ipAddress: Schema.optional(Schema.String),
  userAgent: Schema.optional(Schema.String),
  deviceType: EnvironmentClientMetadataDeviceType,
  os: Schema.optional(Schema.String),
  browser: Schema.optional(Schema.String),
});

export type EnvironmentClientMetadata = typeof EnvironmentClientMetadata.Type;

export const EnvironmentClientSessionMethod = Schema.Literals([
  "browser-session-cookie",
  "bearer-access-token",
  "dpop-access-token",
]);

export type EnvironmentClientSessionMethod = typeof EnvironmentClientSessionMethod.Type;

/** A session the gateway itself holds: its admin token, or its MCP relay sign-in. */
export const EnvironmentClientGatewayRole = Schema.Literals(["admin", "mcp-relay"]);

export type EnvironmentClientGatewayRole = typeof EnvironmentClientGatewayRole.Type;

export const EnvironmentClientSession = Schema.Struct({
  sessionId: Schema.String,
  subject: Schema.String,
  scopes: Schema.Array(Schema.String),
  method: EnvironmentClientSessionMethod,
  client: EnvironmentClientMetadata,
  issuedAt: Schema.String,
  expiresAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  connected: Schema.Boolean,
  current: Schema.Boolean,
  gatewayRole: Schema.optional(EnvironmentClientGatewayRole),
});

export type EnvironmentClientSession = typeof EnvironmentClientSession.Type;

export const RevokeEnvironmentClientResponse = Schema.Struct({
  revoked: Schema.Boolean,
});

export type RevokeEnvironmentClientResponse = typeof RevokeEnvironmentClientResponse.Type;

/** What a T3 Code MCP client may do, least to most: only read, or act on threads up to the given runtime mode. */
export const McpAccess = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

export type McpAccess = typeof McpAccess.Type;

/** How a relay client signs in to the gateway: a token created in the gateway, or OAuth. */
export const McpGrantKind = Schema.Literals(["token", "oauth"]);

export type McpGrantKind = typeof McpGrantKind.Type;

/** What one relay client may do: which environments it reaches and with what access. */
export const McpGrant = Schema.Struct({
  grantId: Schema.String,
  kind: McpGrantKind,
  label: Schema.String,
  access: McpAccess,
  /** `null` reaches every environment, including ones added later. */
  environmentIds: Schema.NullOr(Schema.Array(Schema.String)),
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
});

export type McpGrant = typeof McpGrant.Type;

export const CreateMcpTokenRequest = Schema.Struct({
  label: Schema.String,
  access: McpAccess,
  environmentIds: Schema.NullOr(Schema.Array(Schema.String)),
  /** `null` never expires. */
  expiresInDays: Schema.NullOr(Schema.Int),
});

export type CreateMcpTokenRequest = typeof CreateMcpTokenRequest.Type;

export const CreatedMcpToken = Schema.Struct({
  grant: McpGrant,
  /** Shown once; the gateway stores only its hash. */
  token: Schema.String,
});

export type CreatedMcpToken = typeof CreatedMcpToken.Type;

/** The gateway's own sign-in to one environment's MCP server at one access level. */
export const McpUpstreamCredentialStatus = Schema.Struct({
  environmentId: Schema.String,
  access: McpAccess,
  expiresAt: Schema.NullOr(Schema.String),
  lastAttemptAt: Schema.NullOr(Schema.String),
  lastFailure: Schema.NullOr(Schema.String),
});

export type McpUpstreamCredentialStatus = typeof McpUpstreamCredentialStatus.Type;

/** How the source environment last reported a link: whether it can use it now. */
export const EnvironmentPeerLinkPeerStatus = Schema.Literals([
  "reachable",
  "unreachable",
  "expired",
]);

export type EnvironmentPeerLinkPeerStatus = typeof EnvironmentPeerLinkPeerStatus.Type;

/**
 * A tag environments share to be linked to each other in both directions, at `access`. Of
 * several tags two environments share, the highest access wins.
 */
export const EnvironmentTag = Schema.Struct({
  name: Schema.String,
  access: McpAccess,
  /** The environments that carry the tag. */
  environmentIds: Schema.Array(Schema.String),
});

export type EnvironmentTag = typeof EnvironmentTag.Type;

export const SetEnvironmentTagsRequest = Schema.Struct({
  environmentId: Schema.String,
  /** The environment's whole set of tags; a tag not seen before starts at `read-only`. */
  tags: Schema.Array(Schema.String),
});

export type SetEnvironmentTagsRequest = typeof SetEnvironmentTagsRequest.Type;

export const SetEnvironmentTagAccessRequest = Schema.Struct({
  name: Schema.String,
  access: McpAccess,
});

export type SetEnvironmentTagAccessRequest = typeof SetEnvironmentTagAccessRequest.Type;

export const EnvironmentTagNamePayload = Schema.Struct({
  name: Schema.String,
});

export type EnvironmentTagNamePayload = typeof EnvironmentTagNamePayload.Type;

/**
 * A pair the gateway keeps linked, or keeps from linking: the source environment links the
 * target, so its agents and clients read and follow the target's threads at `access`. Tags the two
 * share derive the pair; a pair set by hand overrides them.
 */
export const EnvironmentPeerLink = Schema.Struct({
  sourceEnvironmentId: Schema.String,
  targetEnvironmentId: Schema.String,
  /** The access the pair is linked at; `null` when it is set by hand not to link. */
  access: Schema.NullOr(McpAccess),
  /** Whether the pair is set by hand rather than derived from tags. */
  manual: Schema.Boolean,
  /** The tags both environments carry, which derive the pair unless it is set by hand. */
  tags: Schema.Array(Schema.String),
  /** The access the shared tags derive: the highest among them; `null` with no shared tag. */
  tagAccess: Schema.NullOr(McpAccess),
  /** When the gateway last linked the pair; `null` until it has. */
  linkedAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  peerStatus: Schema.NullOr(EnvironmentPeerLinkPeerStatus),
  lastAttemptAt: Schema.NullOr(Schema.String),
  /** Why the last attempt to link, check or unlink the pair failed; `null` once one succeeds. */
  lastFailure: Schema.NullOr(Schema.String),
});

export type EnvironmentPeerLink = typeof EnvironmentPeerLink.Type;

/** How one pair is decided: set by hand, at an access or not linked (`null`), or by shared tags. */
export const EnvironmentPeerLinkSetting = Schema.Union([
  Schema.TaggedStruct("Manual", { access: Schema.NullOr(McpAccess) }),
  Schema.TaggedStruct("FromTags", {}),
]);

export type EnvironmentPeerLinkSetting = typeof EnvironmentPeerLinkSetting.Type;

export const SetEnvironmentPeerLinkRequest = Schema.Struct({
  sourceEnvironmentId: Schema.String,
  targetEnvironmentId: Schema.String,
  setting: EnvironmentPeerLinkSetting,
});

export type SetEnvironmentPeerLinkRequest = typeof SetEnvironmentPeerLinkRequest.Type;

export class McpFailure extends Schema.TaggedError<McpFailure>()("McpFailure", {
  message: Schema.String,
}) {}

/** An OAuth authorization request as the consent page received it; the gateway checks every field. */
export const McpAuthorizationRequest = Schema.Struct({
  response_type: Schema.optionalKey(Schema.String),
  client_id: Schema.optionalKey(Schema.String),
  redirect_uri: Schema.optionalKey(Schema.String),
  code_challenge: Schema.optionalKey(Schema.String),
  code_challenge_method: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  resource: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
});

export type McpAuthorizationRequest = typeof McpAuthorizationRequest.Type;

export const McpAuthorizationDetails = Schema.Union([
  /** A valid request the signed-in user may approve. */
  Schema.TaggedStruct("Pending", {
    /** Self-declared by the client. */
    clientName: Schema.String,
    redirectUri: Schema.String,
  }),
  /** A protocol error the client must receive through its redirect. */
  Schema.TaggedStruct("Redirect", {
    redirectTo: Schema.String,
  }),
]);

export type McpAuthorizationDetails = typeof McpAuthorizationDetails.Type;

export const McpAuthorizationDecision = Schema.Union([
  Schema.TaggedStruct("Approve", {
    label: Schema.String,
    access: McpAccess,
    environmentIds: Schema.NullOr(Schema.Array(Schema.String)),
  }),
  Schema.TaggedStruct("Deny", {}),
]);

export type McpAuthorizationDecision = typeof McpAuthorizationDecision.Type;

export const McpAuthorizationRedirect = Schema.Struct({
  redirectTo: Schema.String,
});

export type McpAuthorizationRedirect = typeof McpAuthorizationRedirect.Type;
