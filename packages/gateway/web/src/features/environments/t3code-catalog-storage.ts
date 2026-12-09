import {
  type CatalogDocument,
  type GatewayEnvironmentAddress,
  gatewayInstalls,
  parseCatalog,
  removeGatewayRoutes,
  type T3CodeInstallKind,
} from "./t3code-catalog.ts";

const databaseName = "t3code:connection-runtime";
const storeName = "catalog";
const queryStoreName = "query";
// Caches T3 Code keeps per environment: keyed by its id, or by `<id>:<key>`.
const environmentKeyedStoreNames = ["shell", "server-config"] as const;
const environmentPrefixedStoreNames = ["thread", "vcs-refs", queryStoreName] as const;
const documentKey = "document";

const openDatabaseRequest = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("blocked", () => reject(new Error("IndexedDB open was blocked.")));
  });

// Open at whatever schema version T3 Code already initialized so older (v4) and newer (v6+)
// T3 Code builds work without VersionError or bumping an existing database ahead of them.
const openExistingCatalogDatabase = async (): Promise<IDBDatabase | null> => {
  const database = await openDatabaseRequest();
  if (database.objectStoreNames.contains(storeName)) {
    return database;
  }
  database.close();
  return null;
};

const readCatalog = (database: IDBDatabase) =>
  new Promise<unknown>((resolve, reject) => {
    const transaction = database.transaction(storeName, "readonly");
    const request: IDBRequest<unknown> = transaction.objectStore(storeName).get(documentKey);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });

export async function listT3CodeInstalls(
  environments: ReadonlyArray<GatewayEnvironmentAddress>,
): Promise<ReadonlyMap<string, T3CodeInstallKind>> {
  const database = await openExistingCatalogDatabase();
  if (database === null) {
    return new Map();
  }
  try {
    let catalog: CatalogDocument;
    try {
      catalog = parseCatalog(await readCatalog(database));
    } catch {
      // Listing shows nothing installed; removing reports why.
      return new Map();
    }
    return gatewayInstalls(catalog, environments);
  } finally {
    database.close();
  }
}

export async function removeT3CodeCatalogEnvironment(
  environment: GatewayEnvironmentAddress,
): Promise<void> {
  const { environmentId } = environment;
  const database = await openExistingCatalogDatabase();
  if (database === null) {
    return;
  }
  try {
    const { catalog, environmentRemoved } = removeGatewayRoutes(
      parseCatalog(await readCatalog(database)),
      environment,
    );
    const keyedStores = environmentRemoved
      ? environmentKeyedStoreNames.filter((name) => database.objectStoreNames.contains(name))
      : [];
    const prefixedStores = environmentRemoved
      ? environmentPrefixedStoreNames.filter((name) => database.objectStoreNames.contains(name))
      : [];
    const storeNames = [storeName, ...keyedStores, ...prefixedStores];
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeNames, "readwrite");
      transaction.objectStore(storeName).put(JSON.stringify(catalog), documentKey);
      for (const name of keyedStores) {
        transaction.objectStore(name).delete(environmentId);
      }
      for (const name of prefixedStores) {
        transaction
          .objectStore(name)
          .delete(IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`));
      }
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("error", () => reject(transaction.error));
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  } finally {
    database.close();
  }
}
