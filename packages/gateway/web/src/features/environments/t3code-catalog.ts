import type { T3CodePairingResponse } from "@t3code-gateway/contracts/schemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const legacyGatewayPrefix = "gateway:";
const learnedPrefix = "learned:";

// T3 Code owns this document and keeps adding keys (githubRoutingPermissions, ...);
// the rest record carries keys we don't know through our writes.
const CatalogDocumentSchema = Schema.StructWithRest(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    targets: Schema.Array(Schema.Unknown),
    profiles: Schema.Array(Schema.Unknown),
    credentials: Schema.Array(Schema.Unknown),
    remoteDpopTokens: Schema.Array(Schema.Unknown),
    disabledEnvironmentIds: Schema.optionalKey(Schema.Array(Schema.String)),
    githubRoutingPermissions: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

export type CatalogDocument = typeof CatalogDocumentSchema.Type;

const decodeCatalogDocument = Schema.decodeUnknownSync(
  Schema.fromJsonString(CatalogDocumentSchema),
);
const decodeConnectionEntry = Schema.decodeUnknownOption(
  Schema.Struct({ connectionId: Schema.String }),
);
const decodeEnvironmentRecord = Schema.decodeUnknownOption(
  Schema.Struct({ environmentId: Schema.String }),
);
const decodeBearerProfile = Schema.decodeUnknownOption(
  Schema.TaggedStruct("BearerConnectionProfile", {
    connectionId: Schema.String,
    environmentId: Schema.String,
    httpBaseUrl: Schema.String,
  }),
);
const decodeStoredCredential = Schema.decodeUnknownOption(
  Schema.Struct({
    connectionId: Schema.String,
    credential: Schema.Struct({ _tag: Schema.String }),
  }),
);
const dpopCredentialTag = "DpopConnectionCredential";

/** The environment as the gateway publishes it: T3 Code reaches it at `publicUrl`. */
export interface GatewayEnvironmentAddress {
  readonly environmentId: string;
  readonly publicUrl: string;
}

/**
 * How T3 Code holds an environment installed through the gateway. A renewable install is a DPoP
 * session T3 Code paired itself and renews; an expiring one is a bearer token that ends with
 * its session.
 */
export type T3CodeInstallKind = "renewable" | "expiring";

export const emptyCatalog = (): CatalogDocument => ({
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
});

/** Writing over a document we can't read would erase every environment the user saved. */
export const parseCatalog = (value: unknown): CatalogDocument => {
  if (value === undefined) {
    return emptyCatalog();
  }
  if (typeof value !== "string") {
    throw new Error("T3 Code's saved environments are in an unknown format.");
  }

  try {
    return decodeCatalogDocument(value);
  } catch (cause) {
    throw new Error(
      "T3 Code's saved environments could not be read; open T3 Code to repair them.",
      { cause },
    );
  }
};

const connectionIdOf = (item: unknown) =>
  Option.getOrNull(Option.map(decodeConnectionEntry(item), (entry) => entry.connectionId));

const belongsTo = (environmentId: string) => (item: unknown) =>
  Option.match(decodeEnvironmentRecord(item), {
    onNone: () => false,
    onSome: (record) => record.environmentId === environmentId,
  });

const withoutTrailingSlashes = (url: string) => url.replace(/\/+$/, "");

/**
 * The connection id whose credential a route uses: a route T3 Code learned
 * from another (a LAN or tailnet address) borrows that route's credential.
 */
const credentialConnectionId = (routeConnectionId: string) => {
  const at = routeConnectionId.indexOf("@");
  return routeConnectionId.startsWith(learnedPrefix) && at !== -1
    ? routeConnectionId.slice(at + 1)
    : routeConnectionId;
};

/**
 * The routes T3 Code saved for an environment's gateway address: the bearer route the gateway
 * used to write itself, the route T3 Code saves when it pairs at the public URL, and the
 * routes T3 Code learned from either.
 */
const gatewayRouteIds = (catalog: CatalogDocument, environment: GatewayEnvironmentAddress) => {
  const publicUrl = withoutTrailingSlashes(environment.publicUrl);
  const owned = new Set([`${legacyGatewayPrefix}${environment.environmentId}`]);
  for (const item of catalog.profiles) {
    const profile = Option.getOrNull(decodeBearerProfile(item));
    if (
      profile !== null &&
      profile.environmentId === environment.environmentId &&
      withoutTrailingSlashes(profile.httpBaseUrl) === publicUrl
    ) {
      owned.add(profile.connectionId);
    }
  }

  const routeIds = new Set<string>();
  for (const target of catalog.targets) {
    const connectionId = connectionIdOf(target);
    if (
      connectionId !== null &&
      belongsTo(environment.environmentId)(target) &&
      owned.has(credentialConnectionId(connectionId))
    ) {
      routeIds.add(connectionId);
    }
  }
  return { routeIds, credentialIds: owned };
};

/** Which of the gateway's environments T3 Code holds through the gateway, and how. */
export const gatewayInstalls = (
  catalog: CatalogDocument,
  environments: ReadonlyArray<GatewayEnvironmentAddress>,
): ReadonlyMap<string, T3CodeInstallKind> => {
  const credentialTags = new Map<string, string>();
  for (const item of catalog.credentials) {
    const stored = Option.getOrNull(decodeStoredCredential(item));
    if (stored !== null) {
      credentialTags.set(stored.connectionId, stored.credential["_tag"]);
    }
  }

  const installs = new Map<string, T3CodeInstallKind>();
  for (const environment of environments) {
    const { routeIds } = gatewayRouteIds(catalog, environment);
    if (routeIds.size === 0) {
      continue;
    }
    const renewable = [...routeIds].some(
      (routeId) => credentialTags.get(credentialConnectionId(routeId)) === dpopCredentialTag,
    );
    installs.set(environment.environmentId, renewable ? "renewable" : "expiring");
  }
  return installs;
};

/** Drops the gateway's routes to an environment, and the environment itself once no route is left. */
export const removeGatewayRoutes = (
  catalog: CatalogDocument,
  environment: GatewayEnvironmentAddress,
) => {
  const { environmentId } = environment;
  const { routeIds, credentialIds } = gatewayRouteIds(catalog, environment);
  const removed = new Set([...routeIds, ...credentialIds]);

  const kept = (item: unknown) => {
    const connectionId = connectionIdOf(item);
    return connectionId === null || !removed.has(connectionId);
  };
  const targets = catalog.targets.filter(kept);
  const next: CatalogDocument = {
    ...catalog,
    targets,
    profiles: catalog.profiles.filter(kept),
    credentials: catalog.credentials.filter(kept),
  };
  const environmentRemains = targets.some(belongsTo(environmentId));
  if (environmentRemains) {
    return { catalog: next, environmentRemoved: false };
  }

  // Matches T3 Code: forgetting an environment also forgets its other records.
  const { disabledEnvironmentIds, githubRoutingPermissions, ...rest } = next;
  return {
    catalog: {
      ...rest,
      remoteDpopTokens: next.remoteDpopTokens.filter((token) => !belongsTo(environmentId)(token)),
      ...(disabledEnvironmentIds === undefined
        ? {}
        : { disabledEnvironmentIds: disabledEnvironmentIds.filter((id) => id !== environmentId) }),
      ...(githubRoutingPermissions === undefined
        ? {}
        : {
            githubRoutingPermissions: githubRoutingPermissions.filter(
              (permission) => !belongsTo(environmentId)(permission),
            ),
          }),
    },
    environmentRemoved: true,
  };
};

/**
 * T3 Code's own pairing page for `pairing`, on the T3 Code web app at `appOrigin`. T3 Code
 * redeems the code with its DPoP key where the environment can renew such a session, and
 * replaces a route it already saved for the same address.
 */
export const t3CodePairingUrl = (appOrigin: string, pairing: T3CodePairingResponse) => {
  const url = new URL("/pair", appOrigin);
  url.searchParams.set("host", pairing.httpBaseUrl);
  url.searchParams.set("label", pairing.label);
  url.hash = new URLSearchParams([["token", pairing.pairingCode]]).toString();
  return url.toString();
};
