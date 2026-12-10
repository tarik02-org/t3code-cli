import type {
  ChangePasswordRequest,
  CheckT3CodeWebUpdatesRequest,
  CreatedMcpToken,
  CreateEnvironmentPairingLinkRequest,
  CreateMcpTokenRequest,
  CurrentUser,
  EnvironmentClientSession,
  EnvironmentInput,
  EnvironmentPairingLink,
  EnvironmentPeerLink,
  EnvironmentRecord,
  GatewayStatus,
  InstallT3CodeWebReleaseRequest,
  LoginRequest,
  McpAuthorizationDecision,
  McpAuthorizationDetails,
  McpAuthorizationRedirect,
  McpAuthorizationRequest,
  McpGrant,
  McpUpstreamCredentialStatus,
  RevokeEnvironmentClientResponse,
  SetEnvironmentPeerLinkRequest,
  T3CodePairingRequest,
  T3CodePairingResponse,
  T3CodeWebRelease,
  TraefikConfigResponse,
  UpdateT3CodeWebSettingsRequest,
  SetT3CodeWebVersionPinRequest,
  T3CodeWebVersionRequest,
  UpdateEnvironmentRequest,
  ValidateEnvironmentResponse,
} from "@t3code-gateway/contracts/schemas";
import { LoginResponse } from "@t3code-gateway/contracts/schemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { runGatewayRpc } from "./gateway-rpc.ts";

const jsonHeaders = {
  "content-type": "application/json",
} as const;

const decodeErrorResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);
const decodeLoginResponse = Schema.decodeUnknownSync(Schema.fromJsonString(LoginResponse));

/** The gateway names the failure in its JSON body; a proxy's own error page does not. */
async function requestFailure(response: Response) {
  return new Error(
    Option.match(decodeErrorResponse(await response.text()), {
      onNone: () => `Request failed with status ${response.status}`,
      onSome: (body) => body.error,
    }),
  );
}

export async function login(payload: LoginRequest): Promise<LoginResponse> {
  const response = await fetch("/api/gateway/auth/login", {
    method: "POST",
    credentials: "include",
    headers: jsonHeaders,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw await requestFailure(response);
  }
  return decodeLoginResponse(await response.text());
}

export async function logout(): Promise<void> {
  const response = await fetch("/api/gateway/auth/logout", {
    method: "POST",
    credentials: "include",
  });

  if (!response.ok) {
    throw await requestFailure(response);
  }
}

export async function getCurrentUser(): Promise<CurrentUser | null> {
  return runGatewayRpc((client) => client["gateway.auth.me"](undefined));
}

export async function changePassword(payload: ChangePasswordRequest): Promise<void> {
  await runGatewayRpc((client) => client["gateway.auth.changePassword"](payload));
}

export async function getGatewayStatus(): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.status"](undefined));
}

export async function updateT3CodeWebSettings(
  payload: UpdateT3CodeWebSettingsRequest,
): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.settings.update"](payload));
}

export async function checkT3CodeWebUpdates(
  payload: CheckT3CodeWebUpdatesRequest,
): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.updates.check"](payload));
}

export async function listT3CodeWebReleases(): Promise<ReadonlyArray<T3CodeWebRelease>> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.releases.list"](undefined));
}

export async function installT3CodeWebRelease(
  payload: InstallT3CodeWebReleaseRequest,
): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.releases.install"](payload));
}

export async function activateT3CodeWebVersion(
  payload: T3CodeWebVersionRequest,
): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.versions.activate"](payload));
}

export async function removeT3CodeWebVersion(
  payload: T3CodeWebVersionRequest,
): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.versions.remove"](payload));
}

export async function setT3CodeWebVersionPin(
  payload: SetT3CodeWebVersionPinRequest,
): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.versions.pin"](payload));
}

export async function garbageCollectT3CodeWebVersions(): Promise<GatewayStatus> {
  return runGatewayRpc((client) => client["gateway.t3codeWeb.versions.gc"](undefined));
}

export async function getTraefikConfig(): Promise<TraefikConfigResponse> {
  return runGatewayRpc((client) => client["gateway.traefik.config"](undefined));
}

export async function listEnvironments(): Promise<ReadonlyArray<EnvironmentRecord>> {
  return runGatewayRpc((client) => client["gateway.environments.list"](undefined));
}

export async function getEnvironment(environmentId: string): Promise<EnvironmentRecord> {
  return runGatewayRpc((client) => client["gateway.environments.get"]({ environmentId }));
}

export async function validateEnvironment(
  payload: EnvironmentInput,
): Promise<ValidateEnvironmentResponse> {
  return runGatewayRpc((client) => client["gateway.environments.validate"](payload));
}

export async function validateEnvironmentForEdit(
  environmentId: string,
  payload: EnvironmentInput,
): Promise<ValidateEnvironmentResponse> {
  return runGatewayRpc((client) =>
    client["gateway.environments.validateForEdit"]({ environmentId, input: payload }),
  );
}

export async function createEnvironment(payload: EnvironmentInput): Promise<EnvironmentRecord> {
  return runGatewayRpc((client) => client["gateway.environments.create"](payload));
}

export async function updateEnvironment(
  environmentId: string,
  payload: UpdateEnvironmentRequest,
): Promise<EnvironmentRecord> {
  return runGatewayRpc((client) =>
    client["gateway.environments.update"]({ environmentId, input: payload }),
  );
}

export async function deleteEnvironment(environmentId: string): Promise<void> {
  await runGatewayRpc((client) => client["gateway.environments.delete"]({ environmentId }));
}

export async function listEnvironmentClients(
  environmentId: string,
): Promise<ReadonlyArray<EnvironmentClientSession>> {
  return runGatewayRpc((client) => client["gateway.environments.clients.list"]({ environmentId }));
}

export async function listEnvironmentPeerLinks(): Promise<ReadonlyArray<EnvironmentPeerLink>> {
  return runGatewayRpc((client) => client["gateway.environments.peerLinks.list"]());
}

export async function setEnvironmentPeerLink(
  payload: SetEnvironmentPeerLinkRequest,
): Promise<ReadonlyArray<EnvironmentPeerLink>> {
  return runGatewayRpc((client) => client["gateway.environments.peerLinks.set"](payload));
}

export async function createEnvironmentPairingLink(
  environmentId: string,
  payload: CreateEnvironmentPairingLinkRequest,
): Promise<EnvironmentPairingLink> {
  return runGatewayRpc((client) =>
    client["gateway.environments.pairingLink"]({ environmentId, input: payload }),
  );
}

export async function createT3CodePairing(
  environmentId: string,
  payload: T3CodePairingRequest,
): Promise<T3CodePairingResponse> {
  return runGatewayRpc((client) =>
    client["gateway.environments.t3codePairing"]({ environmentId, input: payload }),
  );
}

export async function revokeEnvironmentClient(
  environmentId: string,
  sessionId: string,
): Promise<RevokeEnvironmentClientResponse> {
  return runGatewayRpc((client) =>
    client["gateway.environments.clients.revoke"]({ environmentId, sessionId }),
  );
}

export async function listMcpGrants(): Promise<ReadonlyArray<McpGrant>> {
  return runGatewayRpc((client) => client["gateway.mcp.grants.list"](undefined));
}

export async function createMcpToken(payload: CreateMcpTokenRequest): Promise<CreatedMcpToken> {
  return runGatewayRpc((client) => client["gateway.mcp.tokens.create"](payload));
}

export async function revokeMcpGrant(grantId: string): Promise<void> {
  await runGatewayRpc((client) => client["gateway.mcp.grants.revoke"]({ grantId }));
}

export async function listMcpUpstreamCredentials(): Promise<
  ReadonlyArray<McpUpstreamCredentialStatus>
> {
  return runGatewayRpc((client) => client["gateway.mcp.upstream.list"](undefined));
}

export async function describeMcpAuthorization(
  payload: McpAuthorizationRequest,
): Promise<McpAuthorizationDetails> {
  return runGatewayRpc((client) => client["gateway.mcp.oauth.describe"](payload));
}

export async function decideMcpAuthorization(
  authorization: McpAuthorizationRequest,
  decision: McpAuthorizationDecision,
): Promise<McpAuthorizationRedirect> {
  return runGatewayRpc((client) => client["gateway.mcp.oauth.decide"]({ authorization, decision }));
}
