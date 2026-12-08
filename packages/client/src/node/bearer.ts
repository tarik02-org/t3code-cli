import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
  EnvironmentRegistry,
  mapRemoteEnvironmentError,
  orchestrationProtocolCompatibilityError,
} from "@t3tools/client-runtime/connection";
import {
  deriveWsBaseUrl,
  fetchRemoteEnvironmentDescriptor,
  normalizeHttpBaseUrl,
} from "@t3tools/client-runtime/environment";
import * as Effect from "effect/Effect";

export interface BearerEnvironmentInput {
  readonly httpBaseUrl: string;
  /** An access token the server issued, e.g. by pairing. */
  readonly token: string;
  /** Defaults to the name the server reports. */
  readonly label?: string;
}

/**
 * Saves a server reached with a bearer token, as client-runtime's pairing onboarding saves one
 * after redeeming a pairing code, and returns its environment id. The registry connects it.
 */
export const registerBearerEnvironment = Effect.fn("NodeHost.registerBearerEnvironment")(function* (
  input: BearerEnvironmentInput,
) {
  const httpBaseUrl = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(input.httpBaseUrl),
    catch: () =>
      new ConnectionBlockedError({
        reason: "configuration",
        detail: "The environment URL is invalid.",
      }),
  });
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
    Effect.mapError((error) => mapRemoteEnvironmentError(error)),
  );
  const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
  // An outdated server is still saved, as onboarding saves it, so it can be updated.
  if (compatibilityError !== null && compatibilityError.serverUpdateRequired !== true) {
    return yield* compatibilityError;
  }
  const environmentId = descriptor.environmentId;
  const label = input.label ?? descriptor.label;
  // The id client-runtime's onboarding gives a bearer connection.
  const connectionId = `bearer:${environmentId}:${new URL(httpBaseUrl).origin}`;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const registered = yield* registry.register(
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId, label, connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
      }),
      credential: new BearerConnectionCredential({ token: input.token }),
    }),
  );
  // A platform-managed environment keeps its own registration.
  if (!registered) {
    return environmentId;
  }
  // As onboarding does: a fresh save clears an earlier rejection and connects again.
  yield* registry.setCompatibility(environmentId, null);
  yield* registry
    .setEnabled(environmentId, true)
    .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  return environmentId;
});
