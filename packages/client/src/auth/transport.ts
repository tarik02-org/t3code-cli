import {
  bootstrapRemoteBearerSession,
  fetchRemoteSessionState,
  issueRemoteWebSocketTicket,
} from "@t3tools/client-runtime/authorization";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient } from "effect/http";

import type { AuthClientPresentationMetadata } from "../contracts/index.ts";
import { AuthTransportError } from "./error.ts";
import {
  type AuthBearerBootstrapResult,
  type AuthSessionState,
  type AuthWebSocketTicketResult,
} from "./schema.ts";

export type AuthTransportConnection = {
  readonly url: string;
  readonly token: string;
};

export class T3CodeAuthTransport extends Context.Service<
  T3CodeAuthTransport,
  {
    readonly bootstrapBearer: (input: {
      readonly baseUrl: string;
      readonly credential: string;
      readonly clientMetadata?: AuthClientPresentationMetadata;
    }) => Effect.Effect<AuthBearerBootstrapResult, AuthTransportError>;
    readonly getSession: (
      connection: AuthTransportConnection,
    ) => Effect.Effect<AuthSessionState, AuthTransportError>;
    readonly issueWebSocketTicket: (
      connection: AuthTransportConnection,
    ) => Effect.Effect<AuthWebSocketTicketResult, AuthTransportError>;
  }
>()("@tarik02/t3code-client/T3CodeAuthTransport") {}

const makeT3AuthTransport = Effect.fn("makeT3AuthTransport")(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const bootstrapBearer = Effect.fn("AuthTransport.bootstrapBearer")(function* (input: {
    readonly baseUrl: string;
    readonly credential: string;
    readonly clientMetadata?: AuthClientPresentationMetadata;
  }) {
    const result = yield* bootstrapRemoteBearerSession({
      httpBaseUrl: input.baseUrl,
      credential: input.credential,
      ...(input.clientMetadata !== undefined ? { clientMetadata: input.clientMetadata } : {}),
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.mapError(
        (error) => new AuthTransportError({ message: "auth request failed", cause: error }),
      ),
    );
    const now = yield* DateTime.now;
    return {
      authenticated: true,
      role: inferRole(result.scope),
      sessionMethod: "bearer-access-token",
      expiresAt: DateTime.formatIso(DateTime.add(now, { seconds: result.expires_in })),
      sessionToken: result.access_token,
    } satisfies AuthBearerBootstrapResult;
  });

  const getSession = Effect.fn("AuthTransport.getSession")(function* (
    connection: AuthTransportConnection,
  ) {
    const result = yield* fetchRemoteSessionState({
      httpBaseUrl: connection.url,
      bearerToken: connection.token,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.mapError(
        (error) => new AuthTransportError({ message: "auth request failed", cause: error }),
      ),
    );
    return {
      authenticated: result.authenticated,
      ...(result.scopes !== undefined ? { role: inferRole(result.scopes.join(" ")) } : {}),
      ...(result.sessionMethod !== undefined ? { sessionMethod: result.sessionMethod } : {}),
      ...(result.expiresAt !== undefined
        ? { expiresAt: DateTime.formatIso(result.expiresAt) }
        : {}),
    } satisfies AuthSessionState;
  });

  const issueWebSocketTicket = Effect.fn("AuthTransport.issueWebSocketTicket")(function* (
    connection: AuthTransportConnection,
  ) {
    const result = yield* issueRemoteWebSocketTicket({
      httpBaseUrl: connection.url,
      bearerToken: connection.token,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.mapError(
        (error) => new AuthTransportError({ message: "auth request failed", cause: error }),
      ),
    );
    return {
      ticket: Redacted.value(result.ticket),
      expiresAt: DateTime.formatIso(result.expiresAt),
    } satisfies AuthWebSocketTicketResult;
  });

  return T3CodeAuthTransport.of({
    bootstrapBearer,
    getSession,
    issueWebSocketTicket,
  });
});

export const T3CodeAuthTransportLive = Layer.effect(T3CodeAuthTransport, makeT3AuthTransport());

function inferRole(scope: string): AuthBearerBootstrapResult["role"] {
  return scope.split(/\s+/u).includes("access:write") ? "owner" : "client";
}
