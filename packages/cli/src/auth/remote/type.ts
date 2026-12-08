import type { AuthClientPresentationMetadata } from "@tarik02/t3code-client/contracts";
import type { AuthBearerBootstrapResult } from "./schema.ts";

export type AuthSessionRole = AuthBearerBootstrapResult["role"];

export type PairingUrl = {
  readonly baseUrl: string;
  readonly credential: string;
};

export interface AuthPairInput {
  readonly pairingUrl: string;
  readonly clientMetadata?: AuthClientPresentationMetadata;
}

export type PairResult = {
  readonly url: string;
  readonly token: string;
  readonly role: AuthBearerBootstrapResult["role"];
  readonly expiresAt: string;
};
