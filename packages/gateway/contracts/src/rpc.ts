import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { GatewaySessionMiddleware } from "./gateway-session.ts";
import {
  AuthFailure,
  ChangePasswordRequest,
  CheckT3CodeWebUpdatesRequest,
  CreatedMcpToken,
  CreateMcpTokenRequest,
  McpAuthorizationDecision,
  McpAuthorizationDetails,
  McpAuthorizationRedirect,
  McpAuthorizationRequest,
  McpFailure,
  McpGrant,
  McpUpstreamCredentialStatus,
  InstallT3CodeWebReleaseRequest,
  SetT3CodeWebVersionPinRequest,
  T3CodeWebVersionRequest,
  CreateEnvironmentPairingLinkRequest,
  CurrentUser,
  EnvironmentClientSession,
  EnvironmentFailure,
  EnvironmentInput,
  EnvironmentPairingLink,
  EnvironmentPeerLink,
  EnvironmentTag,
  EnvironmentTagNamePayload,
  SetEnvironmentPeerLinkRequest,
  SetEnvironmentTagAccessRequest,
  SetEnvironmentTagsRequest,
  EnvironmentRecord,
  GatewayStatus,
  RevokeEnvironmentClientResponse,
  T3CodeCatalogEntryRequest,
  T3CodeCatalogEntryResponse,
  T3CodeWebFailure,
  T3CodeWebRelease,
  UpdateT3CodeWebSettingsRequest,
  TraefikConfigResponse,
  UpdateEnvironmentRequest,
  ValidateEnvironmentResponse,
} from "./schemas.ts";

export const EnvironmentIdPayload = Schema.Struct({
  environmentId: Schema.String,
});

export type EnvironmentIdPayload = typeof EnvironmentIdPayload.Type;

export const ValidateEnvironmentForEditPayload = Schema.Struct({
  environmentId: Schema.String,
  input: EnvironmentInput,
});

export type ValidateEnvironmentForEditPayload = typeof ValidateEnvironmentForEditPayload.Type;

export const UpdateEnvironmentPayload = Schema.Struct({
  environmentId: Schema.String,
  input: UpdateEnvironmentRequest,
});

export type UpdateEnvironmentPayload = typeof UpdateEnvironmentPayload.Type;

export const CreateEnvironmentPairingLinkPayload = Schema.Struct({
  environmentId: Schema.String,
  input: CreateEnvironmentPairingLinkRequest,
});

export type CreateEnvironmentPairingLinkPayload = typeof CreateEnvironmentPairingLinkPayload.Type;

export const CreateT3CodeCatalogEntryPayload = Schema.Struct({
  environmentId: Schema.String,
  input: T3CodeCatalogEntryRequest,
});

export type CreateT3CodeCatalogEntryPayload = typeof CreateT3CodeCatalogEntryPayload.Type;

export const RevokeEnvironmentClientPayload = Schema.Struct({
  environmentId: Schema.String,
  sessionId: Schema.String,
});

export type RevokeEnvironmentClientPayload = typeof RevokeEnvironmentClientPayload.Type;

export class UpdateT3CodeWebSettings extends Rpc.make("gateway.t3codeWeb.settings.update", {
  payload: UpdateT3CodeWebSettingsRequest,
  success: GatewayStatus,
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class CheckT3CodeWebUpdates extends Rpc.make("gateway.t3codeWeb.updates.check", {
  payload: CheckT3CodeWebUpdatesRequest,
  success: GatewayStatus,
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class ListT3CodeWebReleases extends Rpc.make("gateway.t3codeWeb.releases.list", {
  success: Schema.Array(T3CodeWebRelease),
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class InstallT3CodeWebRelease extends Rpc.make("gateway.t3codeWeb.releases.install", {
  payload: InstallT3CodeWebReleaseRequest,
  success: GatewayStatus,
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class ActivateT3CodeWebVersion extends Rpc.make("gateway.t3codeWeb.versions.activate", {
  payload: T3CodeWebVersionRequest,
  success: GatewayStatus,
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class RemoveT3CodeWebVersion extends Rpc.make("gateway.t3codeWeb.versions.remove", {
  payload: T3CodeWebVersionRequest,
  success: GatewayStatus,
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class SetT3CodeWebVersionPin extends Rpc.make("gateway.t3codeWeb.versions.pin", {
  payload: SetT3CodeWebVersionPinRequest,
  success: GatewayStatus,
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class GarbageCollectT3CodeWebVersions extends Rpc.make("gateway.t3codeWeb.versions.gc", {
  success: GatewayStatus,
  error: T3CodeWebFailure,
}).middleware(GatewaySessionMiddleware) {}

export class GetCurrentUser extends Rpc.make("gateway.auth.me", {
  success: Schema.NullOr(CurrentUser),
}).middleware(GatewaySessionMiddleware) {}

export class ChangePassword extends Rpc.make("gateway.auth.changePassword", {
  payload: ChangePasswordRequest,
  error: AuthFailure,
}).middleware(GatewaySessionMiddleware) {}

export class GetGatewayStatus extends Rpc.make("gateway.status", {
  success: GatewayStatus,
}).middleware(GatewaySessionMiddleware) {}

export class ListEnvironments extends Rpc.make("gateway.environments.list", {
  success: Schema.Array(EnvironmentRecord),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class GetEnvironment extends Rpc.make("gateway.environments.get", {
  payload: EnvironmentIdPayload,
  success: EnvironmentRecord,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class ValidateEnvironment extends Rpc.make("gateway.environments.validate", {
  payload: EnvironmentInput,
  success: ValidateEnvironmentResponse,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class ValidateEnvironmentForEdit extends Rpc.make("gateway.environments.validateForEdit", {
  payload: ValidateEnvironmentForEditPayload,
  success: ValidateEnvironmentResponse,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class CreateEnvironment extends Rpc.make("gateway.environments.create", {
  payload: EnvironmentInput,
  success: EnvironmentRecord,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class UpdateEnvironment extends Rpc.make("gateway.environments.update", {
  payload: UpdateEnvironmentPayload,
  success: EnvironmentRecord,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class DeleteEnvironment extends Rpc.make("gateway.environments.delete", {
  payload: EnvironmentIdPayload,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class ListEnvironmentClients extends Rpc.make("gateway.environments.clients.list", {
  payload: EnvironmentIdPayload,
  success: Schema.Array(EnvironmentClientSession),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class CreateEnvironmentPairingLink extends Rpc.make("gateway.environments.pairingLink", {
  payload: CreateEnvironmentPairingLinkPayload,
  success: EnvironmentPairingLink,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class CreateT3CodeCatalogEntry extends Rpc.make("gateway.environments.t3codeCatalogEntry", {
  payload: CreateT3CodeCatalogEntryPayload,
  success: T3CodeCatalogEntryResponse,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class RevokeEnvironmentClient extends Rpc.make("gateway.environments.clients.revoke", {
  payload: RevokeEnvironmentClientPayload,
  success: RevokeEnvironmentClientResponse,
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

/** Every tag, with its access and the environments that carry it. */
export class ListEnvironmentTags extends Rpc.make("gateway.environments.tags.list", {
  success: Schema.Array(EnvironmentTag),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

/** Replaces an environment's tags; answers with every tag. */
export class SetEnvironmentTags extends Rpc.make("gateway.environments.tags.set", {
  payload: SetEnvironmentTagsRequest,
  success: Schema.Array(EnvironmentTag),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

/** Changes the access a tag links its environments at; answers with every tag. */
export class SetEnvironmentTagAccess extends Rpc.make("gateway.environments.tags.setAccess", {
  payload: SetEnvironmentTagAccessRequest,
  success: Schema.Array(EnvironmentTag),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

/** Removes a tag from every environment; answers with the tags left. */
export class DeleteEnvironmentTag extends Rpc.make("gateway.environments.tags.delete", {
  payload: EnvironmentTagNamePayload,
  success: Schema.Array(EnvironmentTag),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

/** The pairs whose source is the given environment, set by hand or derived from tags. */
export class ListEnvironmentPeerLinks extends Rpc.make("gateway.environments.peerLinks.list", {
  payload: EnvironmentIdPayload,
  success: Schema.Array(EnvironmentPeerLink),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

/** Sets one pair by hand, or hands it back to tags; answers with the source's pairs. */
export class SetEnvironmentPeerLink extends Rpc.make("gateway.environments.peerLinks.set", {
  payload: SetEnvironmentPeerLinkRequest,
  success: Schema.Array(EnvironmentPeerLink),
  error: EnvironmentFailure,
}).middleware(GatewaySessionMiddleware) {}

export class GetTraefikConfig extends Rpc.make("gateway.traefik.config", {
  success: TraefikConfigResponse,
}).middleware(GatewaySessionMiddleware) {}

export const McpGrantIdPayload = Schema.Struct({
  grantId: Schema.String,
});

export type McpGrantIdPayload = typeof McpGrantIdPayload.Type;

export class ListMcpGrants extends Rpc.make("gateway.mcp.grants.list", {
  success: Schema.Array(McpGrant),
  error: McpFailure,
}).middleware(GatewaySessionMiddleware) {}

export class CreateMcpToken extends Rpc.make("gateway.mcp.tokens.create", {
  payload: CreateMcpTokenRequest,
  success: CreatedMcpToken,
  error: McpFailure,
}).middleware(GatewaySessionMiddleware) {}

export class RevokeMcpGrant extends Rpc.make("gateway.mcp.grants.revoke", {
  payload: McpGrantIdPayload,
  error: McpFailure,
}).middleware(GatewaySessionMiddleware) {}

export class ListMcpUpstreamCredentials extends Rpc.make("gateway.mcp.upstream.list", {
  success: Schema.Array(McpUpstreamCredentialStatus),
  error: McpFailure,
}).middleware(GatewaySessionMiddleware) {}

export class DescribeMcpAuthorization extends Rpc.make("gateway.mcp.oauth.describe", {
  payload: McpAuthorizationRequest,
  success: McpAuthorizationDetails,
  error: McpFailure,
}).middleware(GatewaySessionMiddleware) {}

export const DecideMcpAuthorizationPayload = Schema.Struct({
  authorization: McpAuthorizationRequest,
  decision: McpAuthorizationDecision,
});

export type DecideMcpAuthorizationPayload = typeof DecideMcpAuthorizationPayload.Type;

export class DecideMcpAuthorization extends Rpc.make("gateway.mcp.oauth.decide", {
  payload: DecideMcpAuthorizationPayload,
  success: McpAuthorizationRedirect,
  error: McpFailure,
}).middleware(GatewaySessionMiddleware) {}

export class GatewayRpcs extends RpcGroup.make(
  GetCurrentUser,
  ChangePassword,
  GetGatewayStatus,
  ListEnvironments,
  GetEnvironment,
  ValidateEnvironment,
  ValidateEnvironmentForEdit,
  CreateEnvironment,
  UpdateEnvironment,
  DeleteEnvironment,
  ListEnvironmentClients,
  CreateEnvironmentPairingLink,
  CreateT3CodeCatalogEntry,
  RevokeEnvironmentClient,
  ListEnvironmentTags,
  SetEnvironmentTags,
  SetEnvironmentTagAccess,
  DeleteEnvironmentTag,
  ListEnvironmentPeerLinks,
  SetEnvironmentPeerLink,
  GetTraefikConfig,
  ListMcpGrants,
  CreateMcpToken,
  RevokeMcpGrant,
  ListMcpUpstreamCredentials,
  DescribeMcpAuthorization,
  DecideMcpAuthorization,
  UpdateT3CodeWebSettings,
  CheckT3CodeWebUpdates,
  ListT3CodeWebReleases,
  InstallT3CodeWebRelease,
  ActivateT3CodeWebVersion,
  RemoveT3CodeWebVersion,
  SetT3CodeWebVersionPin,
  GarbageCollectT3CodeWebVersions,
) {}
