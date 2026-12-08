// client-runtime's connection stack on Node, composed the way `apps/web/src/connection/runtime.ts`
// and `apps/web/src/lib/runtime.ts` compose it in a browser.

import {
  Connection,
  type PlatformConnectionRegistration,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import type { AuthClientPresentationMetadata } from "@t3tools/contracts";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import * as Dpop from "./dpop.ts";
import * as Platform from "./platform.ts";
import * as Storage from "./storage.ts";

export interface NodeHostOptions {
  /** How servers list this client among their sessions, e.g. `{ label, deviceType: "bot", os }`. */
  readonly clientMetadata: AuthClientPresentationMetadata;
  readonly connection?: Connection.ConnectionLayerOptions;
  /** Defaults to a catalog in memory, which forgets every registered environment on exit. */
  readonly catalog?: Layer.Layer<Storage.ConnectionCatalog>;
  readonly platformRegistrations?: ReadonlyArray<PlatformConnectionRegistration>;
}

const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));

// Unreachable on purpose, as the web app's relay URL is when none is configured: with the
// signed-out `CloudSession`, nothing asks the relay anything.
const RELAY_URL = "http://relay.invalid";

/** Node's fetch and WebSocket, WebCrypto, the DPoP signer and the (idle) managed relay client. */
export const layerRuntime = ManagedRelay.layer({
  relayUrl: RELAY_URL,
  clientId: RelayWebClientId,
}).pipe(
  Layer.provideMerge(Dpop.layerSigner),
  Layer.provideMerge(Layer.mergeAll(layerHttpClient, Dpop.layerCrypto)),
  // Node 26 has a global WebSocket. Sockets authenticate with a ticket in the URL, so no headers.
  Layer.merge(Socket.layerWebSocketConstructorGlobal),
);

export const layerPlatform = (options: NodeHostOptions) =>
  Layer.mergeAll(
    Storage.layerConnectionStores.pipe(
      Layer.provide(options.catalog ?? Storage.layerMemoryCatalog()),
    ),
    Storage.layerMemoryEnvironmentCache,
    Platform.layerConnectivity,
    Platform.layerWakeups,
    Platform.layerCapabilities(options.clientMetadata),
    Platform.layerPlatformConnectionSource(options.platformRegistrations ?? []),
  );

const layerSnapshotLoaders = Layer.mergeAll(
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
);

/**
 * The environment registry and everything client-runtime's state and operations need to reach a
 * registered environment.
 */
export const layer = (options: NodeHostOptions) =>
  layerSnapshotLoaders.pipe(
    Layer.provideMerge(Connection.layerWithOptions(options.connection ?? {})),
    Layer.provideMerge(Layer.mergeAll(layerRuntime, layerPlatform(options))),
  );
