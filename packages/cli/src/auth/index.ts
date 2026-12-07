export { T3Auth } from "./service.ts";
export type { AuthClientPresentationMetadata } from "@t3code-tools/client/contracts/index.ts";
export { T3AuthLive, makeT3Auth } from "./layer.ts";
export { T3LocalAuth, T3LocalAuthLive, makeT3LocalAuth } from "./local.ts";
export { T3LocalAuthOrigin, T3LocalAuthOriginLive, makeT3LocalAuthOrigin } from "./local-origin.ts";
export { T3LocalAuthToken, T3LocalAuthTokenLive, makeT3LocalAuthToken } from "./local-token.ts";
export {
  T3AuthPairing,
  T3AuthPairingLive,
  makeT3AuthPairing,
  parsePairingUrl,
} from "@t3code-tools/client/auth/pairing.ts";
export {
  AuthConfigError,
  AuthLocalDatabaseError,
  AuthLocalError,
  AuthLocalSecretError,
  AuthLocalSigningError,
  AuthPairingUrlError,
  AuthTransportError,
} from "./error.ts";
export type { AuthError } from "./error.ts";
export type {
  AuthSessionState,
  AuthWebSocketTicketResult,
} from "@t3code-tools/client/auth/schema.ts";
export type {
  AuthConfigInput,
  AuthEnvironmentListItem,
  AuthEnvironmentSummary,
  AuthResolvedConfig,
  AuthSessionRole,
  AuthStatusResult,
  AuthUnpairResult,
  AuthUseResult,
  LocalAuthInput,
  LocalAuthOriginInput,
  LocalAuthResult,
  LocalAuthTokenInput,
  LocalAuthTokenResult,
  AuthPairInput,
  PairingUrl,
  PairResult,
  PersistEnvironmentInput,
} from "./type.ts";
