// The stores client-runtime persists connections and their data in, as the web app keeps them in
// IndexedDB (`apps/web/src/connection/storage.ts`). Saved connections, their profiles, credentials
// and DPoP tokens live in one `ConnectionCatalogDocument`, so a host that wants them to outlive the
// process swaps `ConnectionCatalog` for a file-backed one; everything here works on top of it.

import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  type ConnectionTransientError,
  CredentialStore,
  ProfileStore,
} from "@t3tools/client-runtime/connection";
import {
  type ConnectionCatalogDocument,
  ConnectionPersistenceError,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  forgetRemovedConnectionsInCatalog,
  Persistence,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  replaceCatalogValue,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setRoutesInCatalog,
} from "@t3tools/client-runtime/platform";
import type {
  EnvironmentId,
  OrchestrationV2ThreadDetailSnapshot,
  ServerConfig,
  VcsListRefsResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SynchronizedRef from "effect/SynchronizedRef";

/** The document of saved connections. Writes are serialized, so `update` sees the latest one. */
export class ConnectionCatalog extends Context.Service<
  ConnectionCatalog,
  {
    readonly read: Effect.Effect<ConnectionCatalogDocument, ConnectionTransientError>;
    readonly update: (
      transform: (document: ConnectionCatalogDocument) => ConnectionCatalogDocument,
    ) => Effect.Effect<void, ConnectionTransientError>;
  }
>()("@tarik02/t3code-client/node-host/storage/ConnectionCatalog") {}

/** A catalog that lives as long as its layer. */
export const layerMemoryCatalog = (
  initial: ConnectionCatalogDocument = EMPTY_CONNECTION_CATALOG_DOCUMENT,
) =>
  Layer.effect(
    ConnectionCatalog,
    Effect.gen(function* () {
      const document = yield* SynchronizedRef.make(initial);
      return ConnectionCatalog.of({
        read: SynchronizedRef.get(document),
        update: (transform) => SynchronizedRef.update(document, transform),
      });
    }),
  );

const persistenceError =
  (operation: ConnectionPersistenceError["operation"]) => (cause: ConnectionTransientError) =>
    new ConnectionPersistenceError({ operation, message: cause.message });

/** The connection stores client-runtime reads and writes, all kept in the `ConnectionCatalog`. */
export const layerConnectionStores = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* ConnectionCatalog;

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError(persistenceError("list-targets")),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError(persistenceError("list-disabled-targets")),
      ),
      listRemoved: catalog.read.pipe(
        Effect.map((document) => document.removedEnvironmentIds ?? []),
        Effect.mapError(persistenceError("list-targets")),
      ),
      listPinned: catalog.read.pipe(
        Effect.map((document) => document.pinnedEnvironmentIds),
        Effect.mapError(persistenceError("list-pinned-targets")),
      ),
    });

    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: (registration, routes) =>
        catalog
          .update((document) => registerConnectionInCatalog(document, registration, routes))
          .pipe(Effect.mapError(persistenceError("register-connection"))),
      setRoutes: (environmentId, routes) =>
        catalog
          .update((document) => setRoutesInCatalog(document, environmentId, routes))
          .pipe(Effect.mapError(persistenceError("set-connection-routes"))),
      remove: (environmentId, options) =>
        catalog
          .update((document) => removeConnectionFromCatalog(document, environmentId, options))
          .pipe(Effect.mapError(persistenceError("remove-connection"))),
      setEnabled: (environmentId, enabled) =>
        catalog
          .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
          .pipe(Effect.mapError(persistenceError("set-connection-enabled"))),
      forgetRemoved: catalog
        .update(forgetRemovedConnectionsInCatalog)
        .pipe(Effect.mapError(persistenceError("remove-connection"))),
      setPinned: (environmentId, pinned) =>
        catalog
          .update((document) => setConnectionPinnedInCatalog(document, environmentId, pinned))
          .pipe(Effect.mapError(persistenceError("set-connection-pinned"))),
    });

    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });

    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });

    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) => catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });

    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
    );
  }),
);

const entriesOf = <A>(maps: Map<EnvironmentId, Map<string, A>>, environmentId: EnvironmentId) => {
  const existing = maps.get(environmentId);
  if (existing !== undefined) {
    return existing;
  }
  const created = new Map<string, A>();
  maps.set(environmentId, created);
  return created;
};

/**
 * The last shell, thread, server config and VCS refs each environment sent, which client-runtime
 * shows while it reconnects. Entries stay until the environment is cleared or its thread removed.
 */
export const layerMemoryEnvironmentCache = Layer.sync(Persistence.EnvironmentCacheStore, () => {
  const shells = new Map<EnvironmentId, Persistence.CachedShellSnapshot>();
  const threads = new Map<EnvironmentId, Map<string, OrchestrationV2ThreadDetailSnapshot>>();
  const serverConfigs = new Map<EnvironmentId, ServerConfig>();
  const vcsRefs = new Map<EnvironmentId, Map<string, VcsListRefsResult>>();
  return Persistence.EnvironmentCacheStore.of({
    loadShell: (environmentId) =>
      Effect.sync(() => Option.fromUndefinedOr(shells.get(environmentId))),
    saveShell: (environmentId, snapshot, origin) =>
      Effect.sync(() => {
        shells.set(environmentId, origin === undefined ? snapshot : { ...snapshot, origin });
      }),
    loadThread: (environmentId, threadId) =>
      Effect.sync(() => Option.fromUndefinedOr(threads.get(environmentId)?.get(threadId))),
    saveThread: (environmentId, snapshot) =>
      Effect.sync(() => {
        entriesOf(threads, environmentId).set(snapshot.projection.thread.id, snapshot);
      }),
    removeThread: (environmentId, threadId) =>
      Effect.sync(() => {
        threads.get(environmentId)?.delete(threadId);
      }),
    loadServerConfig: (environmentId) =>
      Effect.sync(() => Option.fromUndefinedOr(serverConfigs.get(environmentId))),
    saveServerConfig: (environmentId, config) =>
      Effect.sync(() => {
        serverConfigs.set(environmentId, config);
      }),
    loadVcsRefs: (environmentId, cwd) =>
      Effect.sync(() => Option.fromUndefinedOr(vcsRefs.get(environmentId)?.get(cwd))),
    saveVcsRefs: (environmentId, cwd, refs) =>
      Effect.sync(() => {
        entriesOf(vcsRefs, environmentId).set(cwd, refs);
      }),
    removeVcsRefs: (environmentId, cwd) =>
      Effect.sync(() => {
        vcsRefs.get(environmentId)?.delete(cwd);
      }),
    clearVcsRefs: (environmentId) =>
      Effect.sync(() => {
        vcsRefs.delete(environmentId);
      }),
    clear: (environmentId) =>
      Effect.sync(() => {
        shells.delete(environmentId);
        threads.delete(environmentId);
        serverConfigs.delete(environmentId);
        vcsRefs.delete(environmentId);
      }),
  });
});
