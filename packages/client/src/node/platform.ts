// What the device tells client-runtime about itself, as `apps/web/src/connection/platform.ts` and
// `apps/mobile/src/connection/platform.ts` do. A Node process has no network or focus events, no
// T3 Connect account and no desktop bridge for SSH.

import {
  ConnectionBlockedError,
  Connectivity,
  type PlatformConnectionRegistration,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import type { AuthClientPresentationMetadata } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

// No network status to watch: the supervisor's own probes and retries find a lost server.
export const layerConnectivity = Connectivity.layer({
  status: Effect.succeed("online"),
  changes: Stream.never,
});

// No application lifecycle to wake connections on.
export const layerWakeups = Wakeups.layer({ changes: Stream.never });

const tConnectUnavailable = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    detail: "T3 Connect is not available on this client.",
  });

const sshUnavailable = () =>
  new ConnectionBlockedError({
    reason: "unsupported",
    detail: "SSH environments are only available in the desktop app.",
  });

/** `metadata` is how servers list this client among their sessions. */
export const layerCapabilities = (metadata: AuthClientPresentationMetadata) =>
  Layer.succeedContext(
    Context.make(ClientCapabilities.ClientPresentation, { metadata }).pipe(
      // Deliberately signed out: T3 Connect relay routes and account discovery are not supported,
      // so they stop at this error.
      Context.add(ClientCapabilities.CloudSession, {
        identity: Effect.succeedNone,
        clerkToken: Effect.fail(tConnectUnavailable()),
      }),
      Context.add(ClientCapabilities.RelayDeviceIdentity, { deviceId: Effect.succeedNone }),
      // No primary environment: every server is added with its own credential.
      Context.add(ClientCapabilities.PrimaryEnvironmentAuth, { bearerToken: Effect.succeedNone }),
      Context.add(ClientCapabilities.SshEnvironmentGateway, {
        provision: () => Effect.fail(sshUnavailable()),
        prepare: () => Effect.fail(sshUnavailable()),
        disconnect: () => Effect.void,
      }),
    ),
  );

/**
 * Environments the host manages itself, which client-runtime keeps connected and does not let
 * anyone remove. Most hosts pass none and register environments instead.
 */
export const layerPlatformConnectionSource = (
  registrations: ReadonlyArray<PlatformConnectionRegistration>,
) =>
  Layer.succeed(PlatformConnectionSource.PlatformConnectionSource, {
    registrations: registrations.length === 0 ? Stream.empty : Stream.make(registrations),
  });
