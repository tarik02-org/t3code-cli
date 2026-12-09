import { describe, expect, it } from "vite-plus/test";

import {
  type CatalogDocument,
  gatewayInstalls,
  removeGatewayRoutes,
  t3CodePairingUrl,
} from "./t3code-catalog.ts";

const environment = { environmentId: "env-1", publicUrl: "https://desk.gw.example/" };

// The route the gateway used to write itself, with a token that cannot be renewed.
const legacyRoute = {
  target: {
    _tag: "BearerConnectionTarget",
    environmentId: "env-1",
    label: "Desk",
    connectionId: "gateway:env-1",
  },
  profile: {
    _tag: "BearerConnectionProfile",
    connectionId: "gateway:env-1",
    environmentId: "env-1",
    label: "Desk",
    httpBaseUrl: "https://desk.gw.example/",
    wsBaseUrl: "wss://desk.gw.example/",
  },
  credential: {
    connectionId: "gateway:env-1",
    credential: { _tag: "BearerConnectionCredential", token: "bearer" },
  },
};

// What T3 Code's pairing (`preparePairingRegistration`) saves for the same public URL.
const pairedConnectionId = "bearer:env-1:https://desk.gw.example";
const pairedRoute = {
  target: {
    _tag: "BearerConnectionTarget",
    environmentId: "env-1",
    label: "Desk",
    connectionId: pairedConnectionId,
  },
  profile: {
    _tag: "BearerConnectionProfile",
    connectionId: pairedConnectionId,
    environmentId: "env-1",
    label: "Desk",
    httpBaseUrl: "https://desk.gw.example",
    wsBaseUrl: "wss://desk.gw.example",
  },
  credential: {
    connectionId: pairedConnectionId,
    credential: {
      _tag: "DpopConnectionCredential",
      accessToken: "dpop",
      expiresAtEpochMs: 1,
    },
  },
};

// The same machine added directly over its LAN address, not through the gateway.
const lanRoute = {
  target: {
    _tag: "BearerConnectionTarget",
    environmentId: "env-1",
    label: "Desk",
    connectionId: "bearer:env-1:http://192.168.1.5:3773",
  },
  profile: {
    _tag: "BearerConnectionProfile",
    connectionId: "bearer:env-1:http://192.168.1.5:3773",
    environmentId: "env-1",
    label: "Desk",
    httpBaseUrl: "http://192.168.1.5:3773",
    wsBaseUrl: "ws://192.168.1.5:3773",
  },
  credential: {
    connectionId: "bearer:env-1:http://192.168.1.5:3773",
    credential: { _tag: "BearerConnectionCredential", token: "lan" },
  },
};

interface Route {
  readonly target: { readonly connectionId: string };
  readonly profile: unknown;
  readonly credential: unknown;
}

const catalogOf = (...routes: ReadonlyArray<Route>): CatalogDocument => ({
  schemaVersion: 1,
  targets: routes.map((route) => route.target),
  profiles: routes.map((route) => route.profile),
  credentials: routes.map((route) => route.credential),
  remoteDpopTokens: [],
});

describe("gatewayInstalls", () => {
  it("reports a route the gateway wrote with a bearer token as expiring", () => {
    expect(gatewayInstalls(catalogOf(legacyRoute), [environment])).toEqual(
      new Map([["env-1", "expiring"]]),
    );
  });

  it("reports a DPoP session T3 Code paired at the public URL as renewable", () => {
    expect(gatewayInstalls(catalogOf(pairedRoute), [environment])).toEqual(
      new Map([["env-1", "renewable"]]),
    );
  });

  it("reports a route T3 Code learned from a paired route as renewable", () => {
    const learnedId = `learned:tailnet@${pairedConnectionId}`;
    const catalog = catalogOf(pairedRoute);
    const learned: CatalogDocument = {
      ...catalog,
      targets: [{ ...pairedRoute.target, connectionId: learnedId }],
    };
    expect(gatewayInstalls(learned, [environment])).toEqual(new Map([["env-1", "renewable"]]));
  });

  it("does not count the same machine saved at another address", () => {
    expect(gatewayInstalls(catalogOf(lanRoute), [environment])).toEqual(new Map());
  });
});

describe("removeGatewayRoutes", () => {
  it("drops the paired route but keeps the environment when another address remains", () => {
    const { catalog, environmentRemoved } = removeGatewayRoutes(
      catalogOf(pairedRoute, lanRoute),
      environment,
    );
    expect(environmentRemoved).toBe(false);
    expect(catalog.targets).toEqual([lanRoute.target]);
    expect(catalog.profiles).toEqual([lanRoute.profile]);
    expect(catalog.credentials).toEqual([lanRoute.credential]);
  });

  it("forgets the environment's DPoP tokens and settings when its last route goes", () => {
    const { catalog, environmentRemoved } = removeGatewayRoutes(
      {
        ...catalogOf(legacyRoute),
        remoteDpopTokens: [{ environmentId: "env-1" }, { environmentId: "env-2" }],
        disabledEnvironmentIds: ["env-1", "env-2"],
      },
      environment,
    );
    expect(environmentRemoved).toBe(true);
    expect(catalog.targets).toEqual([]);
    expect(catalog.remoteDpopTokens).toEqual([{ environmentId: "env-2" }]);
    expect(catalog.disabledEnvironmentIds).toEqual(["env-2"]);
  });
});

describe("t3CodePairingUrl", () => {
  it("opens T3 Code's pairing page with the code in the fragment", () => {
    const url = new URL(
      t3CodePairingUrl("https://gw.example", {
        environmentId: "env-1",
        label: "Desk",
        httpBaseUrl: "https://desk.gw.example/",
        pairingCode: "one-time",
      }),
    );
    expect(url.origin).toBe("https://gw.example");
    expect(url.pathname).toBe("/pair");
    expect(url.searchParams.get("host")).toBe("https://desk.gw.example/");
    expect(url.searchParams.get("label")).toBe("Desk");
    expect(url.searchParams.has("token")).toBe(false);
    expect(new URLSearchParams(url.hash.slice(1)).get("token")).toBe("one-time");
  });
});
