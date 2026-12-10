import * as NodeServices from "@effect/platform-node/NodeServices";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import { EnvironmentFailure } from "@t3code-gateway/contracts/schemas";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import { configLayer } from "../config.ts";
import { GatewayDatabase, layer as databaseLayer } from "../db/database.ts";
import { layer as peerLinkRepositoryLayer } from "../db/environment-peer-link-repository.ts";
import {
  EnvironmentRepository,
  layer as environmentRepositoryLayer,
} from "../db/environment-repository.ts";
import { PeerLinkClient, type PeerLinkListing } from "./peer-link-client.ts";
import { EnvironmentPeerLinks, layer as peerLinksLayer } from "./peer-links.ts";

/** A T3 Code environment as the gateway sees it over the wire: whether it answers, and its links. */
interface FakeEnvironment {
  up: boolean;
  /** Accepts requests but never answers them. */
  hangs: boolean;
  readonly links: Map<string, PeerLinkListing>;
}

/** T3 Code gives a link's session 30 days. */
const LINK_LIFETIME = "30 days";

const down = (environmentId: string) =>
  new EnvironmentFailure({ message: `${environmentId} is not reachable` });

const makeWorld = () => {
  const environments = new Map<string, FakeEnvironment>();
  const codes = new Map<string, { readonly issuer: string; readonly access: McpAccess }>();
  const linkCalls: Array<{ readonly source: string; readonly target: string }> = [];
  let nextCode = 0;

  const environment = (environmentId: string) => {
    const found = environments.get(environmentId);
    if (found === undefined) {
      throw new Error(`unknown environment ${environmentId}`);
    }
    return found;
  };

  const client = PeerLinkClient.of({
    connect: (source) =>
      Effect.gen(function* () {
        const holder = environment(source.environmentId);
        if (!holder.up) {
          return yield* down(source.environmentId);
        }
        const whileUp = <A>(effect: Effect.Effect<A, EnvironmentFailure>) =>
          Effect.suspend(() =>
            holder.hangs
              ? Effect.never
              : holder.up
                ? effect
                : Effect.fail(down(source.environmentId)),
          );
        return {
          list: whileUp(
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              for (const [target, link] of holder.links) {
                if (DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(link.expiresAt), now)) {
                  holder.links.set(target, { ...link, status: "expired" });
                }
              }
              return [...holder.links.values()];
            }),
          ),
          link: (request) =>
            whileUp(
              Effect.gen(function* () {
                const code = codes.get(request.pairingCode);
                codes.delete(request.pairingCode);
                if (
                  code === undefined ||
                  code.issuer !== request.expectedEnvironmentId ||
                  code.access !== request.access
                ) {
                  return yield* new EnvironmentFailure({ message: "pairing code rejected" });
                }
                const expiresAt = DateTime.formatIso(
                  DateTime.addDuration(yield* DateTime.now, LINK_LIFETIME),
                );
                holder.links.set(code.issuer, {
                  environmentId: code.issuer,
                  urls: [new URL(request.url).origin],
                  access: request.access,
                  expiresAt,
                  status: "reachable",
                });
                linkCalls.push({ source: source.environmentId, target: code.issuer });
                return { expiresAt };
              }),
            ),
          unlink: (target) =>
            whileUp(
              Effect.sync(() => {
                holder.links.delete(target);
              }),
            ),
        };
      }),
    createLinkPairingCode: (target, input) =>
      Effect.suspend(() => {
        if (environment(target.environmentId).hangs) {
          return Effect.never;
        }
        if (!environment(target.environmentId).up) {
          return Effect.fail(down(target.environmentId));
        }
        const code = `code-${nextCode++}`;
        codes.set(code, { issuer: target.environmentId, access: input.access });
        return Effect.succeed(code);
      }),
  });

  return { environments, linkCalls, client, environment };
};

type World = ReturnType<typeof makeWorld>;

const run = <A, E>(
  test: (
    world: World,
  ) => Effect.Effect<A, E, EnvironmentPeerLinks | EnvironmentRepository | GatewayDatabase>,
) => {
  const world = makeWorld();
  const foundation = Layer.mergeAll(
    configLayer.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3_GATEWAY_DATABASE_PATH: ":memory:",
            T3_GATEWAY_PUBLIC_BASE_DOMAIN: "gateway.test",
          }),
        ),
      ),
    ),
    NodeServices.layer,
  );
  const repositories = Layer.mergeAll(environmentRepositoryLayer, peerLinkRepositoryLayer).pipe(
    Layer.provideMerge(databaseLayer),
  );
  const testLayer = peerLinksLayer.pipe(
    Layer.provideMerge(Layer.succeed(PeerLinkClient, world.client)),
    Layer.provideMerge(repositories),
    Layer.provideMerge(foundation),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* GatewayDatabase).runMigrations;
      return yield* test(world);
    }).pipe(Effect.provide(Layer.merge(testLayer, TestClock.layer()))),
  );
};

/** Registers an environment with the gateway and brings up its fake T3 Code server. */
const addEnvironment = (
  world: World,
  environmentId: string,
  options?: { readonly enabled?: boolean },
) =>
  Effect.gen(function* () {
    world.environments.set(environmentId, { up: true, hangs: false, links: new Map() });
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    yield* (yield* EnvironmentRepository).createEnvironment({
      environmentId,
      slug: environmentId,
      label: environmentId.toUpperCase(),
      enabled: options?.enabled ?? true,
      mcpEnabled: true,
      endpoint: `http://${environmentId}.internal:3773`,
      descriptorJson: "null",
      browserTokenScopesJson: "[]",
      adminTokenEncrypted: Buffer.from("token"),
      adminTokenExpiresAt: null,
      adminTokenLastCheckedAt: null,
      adminTokenFailureJson: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });

const setPair = (
  sourceEnvironmentId: string,
  targetEnvironmentId: string,
  access: McpAccess | null,
) =>
  EnvironmentPeerLinks.use((links) =>
    links.set({ sourceEnvironmentId, targetEnvironmentId, access }),
  );

const reconcile = EnvironmentPeerLinks.use((links) => links.reconcile);

const pairStatus = (source: string, target: string) =>
  EnvironmentPeerLinks.use((links) => links.list).pipe(
    Effect.map((pairs) =>
      pairs.find(
        (pair) => pair.sourceEnvironmentId === source && pair.targetEnvironmentId === target,
      ),
    ),
  );

describe("pair selection", () => {
  it("links only the configured direction, at the target's public URL and the chosen access", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* addEnvironment(world, "gamma");
        yield* setPair("alpha", "beta", "read-only");

        yield* reconcile;

        expect([...world.environment("alpha").links.values()]).toMatchObject([
          { environmentId: "beta", urls: ["https://beta.gateway.test"], access: "read-only" },
        ]);
        expect(world.environment("beta").links.size).toBe(0);
        expect(world.environment("gamma").links.size).toBe(0);
        expect(yield* pairStatus("alpha", "beta")).toMatchObject({
          access: "read-only",
          peerStatus: "reachable",
          lastFailure: null,
        });
      }),
    ));

  it("links nothing until a pair is configured", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");

        yield* reconcile;

        expect(world.linkCalls).toEqual([]);
        expect(yield* EnvironmentPeerLinks.use((links) => links.list)).toEqual([]);
      }),
    ));

  it("does not touch pairs whose source is paused", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha", { enabled: false });
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");

        yield* reconcile;

        expect(world.linkCalls).toEqual([]);
      }),
    ));

  it("refuses to link an environment to itself", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");

        const error = yield* Effect.flip(setPair("alpha", "alpha", "read-only"));

        expect(error).toMatchObject({ message: "An environment cannot link itself" });
      }),
    ));
});

describe("keeping links alive", () => {
  it("leaves a fresh link alone and links again once it nears its end", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;

        yield* TestClock.adjust("22 days");
        yield* reconcile;
        expect(world.linkCalls).toHaveLength(1);

        yield* TestClock.adjust("2 days");
        yield* reconcile;
        expect(world.linkCalls).toHaveLength(2);
        expect(world.environment("alpha").links.get("beta")?.expiresAt).toBe(
          DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, LINK_LIFETIME)),
        );
      }),
    ));

  it("links again when the source reports the link expired", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        const link = world.environment("alpha").links.get("beta");
        if (link === undefined) {
          return expect.unreachable();
        }
        world.environment("alpha").links.set("beta", { ...link, status: "expired" });

        yield* reconcile;

        expect(world.linkCalls).toHaveLength(2);
        expect(world.environment("alpha").links.get("beta")?.status).toBe("reachable");
      }),
    ));

  it("links again at the new address after the target's slug changes", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        const environments = yield* EnvironmentRepository;
        const beta = yield* environments.findEnvironment("beta");
        if (beta === undefined) {
          return expect.unreachable();
        }
        yield* environments.updateEnvironment("beta", {
          _tag: "KeepAdminToken",
          slug: "beta-renamed",
          label: beta.label,
          endpoint: beta.endpoint,
          descriptorJson: "null",
          browserTokenScopesJson: beta.browserTokenScopesJson,
          enabled: true,
          mcpEnabled: true,
          updatedAt: beta.updatedAt,
        });

        yield* reconcile;

        expect(world.environment("alpha").links.get("beta")?.urls).toEqual([
          "https://beta-renamed.gateway.test",
        ]);
      }),
    ));

  it("links again at a changed access", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        yield* setPair("alpha", "beta", "full-access");

        yield* reconcile;

        expect(world.environment("alpha").links.get("beta")?.access).toBe("full-access");
      }),
    ));
});

describe("unlinking", () => {
  it("unlinks a pair that is turned off", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        yield* setPair("alpha", "beta", null);

        yield* reconcile;

        expect(world.environment("alpha").links.size).toBe(0);
        expect(yield* pairStatus("alpha", "beta")).toBeUndefined();
      }),
    ));

  it("unlinks a removed target on the source, and keeps links the gateway did not make", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        world.environment("alpha").links.set("elsewhere", {
          environmentId: "elsewhere",
          urls: ["https://elsewhere.test"],
          access: "read-only",
          expiresAt: "2100-01-01T00:00:00.000Z",
          status: "reachable",
        });
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        yield* (yield* EnvironmentRepository).deleteEnvironment("beta");

        yield* reconcile;

        expect([...world.environment("alpha").links.keys()]).toEqual(["elsewhere"]);
      }),
    ));

  it("unlinks on a source before it is removed", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;

        yield* EnvironmentPeerLinks.use((links) => links.forgetSource("alpha"));

        expect(world.environment("alpha").links.size).toBe(0);
      }),
    ));

  it("unlinks a removed target once its source is reachable again", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        world.environment("alpha").up = false;
        yield* (yield* EnvironmentRepository).deleteEnvironment("beta");
        yield* reconcile;
        world.environment("alpha").up = true;

        yield* reconcile;

        expect(world.environment("alpha").links.size).toBe(0);
      }),
    ));
});

describe("environments that are down", () => {
  it("records a down source and links it after the retry wait, not every round", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        world.environment("alpha").up = false;
        yield* setPair("alpha", "beta", "read-only");

        yield* reconcile;
        expect(yield* pairStatus("alpha", "beta")).toMatchObject({
          linkedAt: null,
          lastFailure: "alpha is not reachable",
        });

        world.environment("alpha").up = true;
        yield* TestClock.adjust("5 minutes");
        yield* reconcile;
        expect(world.linkCalls).toEqual([]);

        yield* TestClock.adjust("10 minutes");
        yield* reconcile;
        expect(world.linkCalls).toEqual([{ source: "alpha", target: "beta" }]);
        expect((yield* pairStatus("alpha", "beta"))?.lastFailure).toBeNull();
      }),
    ));

  it("keeps the existing link while the target cannot mint a code", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        world.environment("beta").up = false;
        yield* TestClock.adjust("24 days");

        yield* reconcile;

        expect(world.environment("alpha").links.has("beta")).toBe(true);
        expect((yield* pairStatus("alpha", "beta"))?.lastFailure).toBe("beta is not reachable");
      }),
    ));

  it("still links the other pairs of a source when one target is down", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* addEnvironment(world, "gamma");
        world.environment("beta").up = false;
        yield* setPair("alpha", "beta", "read-only");
        yield* setPair("alpha", "gamma", "read-only");

        yield* reconcile;

        expect([...world.environment("alpha").links.keys()]).toEqual(["gamma"]);
      }),
    ));

  it("fails a target that never answers on its own and still links the others", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* addEnvironment(world, "gamma");
        world.environment("beta").hangs = true;
        yield* setPair("alpha", "beta", "read-only");
        yield* setPair("alpha", "gamma", "read-only");

        const reconciling = yield* Effect.forkChild(reconcile);
        // Well inside the source's two minutes: only a per-call bound lets the round end now.
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(reconciling);

        expect([...world.environment("alpha").links.keys()]).toEqual(["gamma"]);
        expect((yield* pairStatus("alpha", "beta"))?.lastFailure).toContain("did not answer");
      }),
    ));
});

describe("removing an environment", () => {
  it("gives up within its timeout even while a reconciliation holds the lock", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* addEnvironment(world, "alpha");
        yield* addEnvironment(world, "beta");
        yield* setPair("alpha", "beta", "read-only");
        yield* reconcile;
        world.environment("alpha").hangs = true;
        yield* TestClock.adjust("24 days");

        const reconciling = yield* Effect.forkChild(reconcile);
        yield* TestClock.adjust("1 second");
        let forgotten = false;
        yield* Effect.forkChild(
          EnvironmentPeerLinks.use((links) => links.forgetSource("alpha")).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                forgotten = true;
              }),
            ),
          ),
        );
        // The reconciliation waits 30 seconds on alpha's listing; removal waits 15 at most.
        yield* TestClock.adjust("16 seconds");

        expect(forgotten).toBe(true);
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(reconciling);
      }),
    ));
});
