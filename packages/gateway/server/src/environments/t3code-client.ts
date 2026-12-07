// The T3 Code server API calls the gateway makes, from the shared client: each fails with the
// EnvironmentFailure that the gateway's own API reports, status included.
import { EnvironmentFailure } from "@t3code-gateway/contracts/schemas";
import type { T3CodeServerError } from "@t3code-tools/client/server-api/error.ts";
import * as ServerApi from "@t3code-tools/client/server-api/http.ts";
import * as Effect from "effect/Effect";

export {
  type AdminTokenSession,
  type McpClientToken,
  mcpClientScopes,
  readEnvironmentId,
  readEnvironmentLabel,
} from "@t3code-tools/client/server-api/http.ts";

const asEnvironmentFailure = <A, R>(effect: Effect.Effect<A, T3CodeServerError, R>) =>
  effect.pipe(
    Effect.catchTag("T3CodeServerError", (error) =>
      Effect.fail(new EnvironmentFailure({ message: error.message, status: error.status })),
    ),
  );

export const fetchEnvironmentDescriptor = (
  ...args: Parameters<typeof ServerApi.fetchEnvironmentDescriptor>
) => asEnvironmentFailure(ServerApi.fetchEnvironmentDescriptor(...args));

export const validateAdminBearerToken = (
  ...args: Parameters<typeof ServerApi.validateAdminBearerToken>
) => asEnvironmentFailure(ServerApi.validateAdminBearerToken(...args));

export const exchangePairingCodeForBearerToken = (
  ...args: Parameters<typeof ServerApi.exchangePairingCodeForBearerToken>
) => asEnvironmentFailure(ServerApi.exchangePairingCodeForBearerToken(...args));

export const exchangePairingCodeForBearerAccessToken = (
  ...args: Parameters<typeof ServerApi.exchangePairingCodeForBearerAccessToken>
) => asEnvironmentFailure(ServerApi.exchangePairingCodeForBearerAccessToken(...args));

export const createPairingCredential = (
  ...args: Parameters<typeof ServerApi.createPairingCredential>
) => asEnvironmentFailure(ServerApi.createPairingCredential(...args));

export const createBearerTokenForClient = (
  ...args: Parameters<typeof ServerApi.createBearerTokenForClient>
) => asEnvironmentFailure(ServerApi.createBearerTokenForClient(...args));

export const revokeClientSession = (...args: Parameters<typeof ServerApi.revokeClientSession>) =>
  asEnvironmentFailure(ServerApi.revokeClientSession(...args));

export const createMcpClientToken = (...args: Parameters<typeof ServerApi.createMcpClientToken>) =>
  asEnvironmentFailure(ServerApi.createMcpClientToken(...args));
