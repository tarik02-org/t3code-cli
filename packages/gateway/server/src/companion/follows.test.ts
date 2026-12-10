import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@tarik02/t3code-client/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { configLayer } from "../config.ts";
import { layer as companionFollowRepositoryLayer } from "../db/companion-follow-repository.ts";
import { layer as companionInboxRepositoryLayer } from "../db/companion-inbox-repository.ts";
import { GatewayDatabase, layer as databaseLayer } from "../db/database.ts";
import {
  EnvironmentRepository,
  layer as environmentRepositoryLayer,
} from "../db/environment-repository.ts";
import { type CompanionEnvironment, CompanionEnvironments } from "./environments.ts";
import { make as makeCompanionFollows } from "./follows.ts";
import { CompanionInbox, make as makeCompanionInbox } from "./inbox.ts";
import { wakeMessage } from "./yield.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);
// The follower and the thread it follows run on different environments.
const follower = { environmentId: "env-a", threadId: "thread-follower" };
const target = { environmentId: "env-b", threadId: "thread-target" };

interface Message {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly runId: string | null;
  readonly createdBy: "user" | "agent";
  readonly createdAt: DateTime.Utc;
}

interface Sent {
  readonly environmentId: string;
  readonly threadId: string;
  readonly message: string;
  readonly access: McpAccess;
}

/** Two environments with one thread each, whose messages a test appends to; sends are recorded. */
const makeEnvironments = () => {
  const messages = new Map<string, Array<Message>>([
    [follower.threadId, []],
    [target.threadId, []],
  ]);
  const sent: Array<Sent> = [];
  // While set, reads of the followed thread wait for it.
  const gate: { current: Deferred.Deferred<void> | null } = { current: null };
  const projection = (threadId: string) =>
    fromPartial<OrchestrationV2ThreadProjection>({
      thread: fromPartial({ id: threadId, title: "Target", archivedAt: null, deletedAt: null }),
      runs: [
        fromPartial({
          id: "run-1",
          ordinal: 1,
          status: "running",
          requestedAt: at(0),
          startedAt: at(0),
          completedAt: null,
        }),
      ],
      runtimeRequests: [],
      messages: messages.get(threadId) ?? [],
    });
  const environment = (environmentId: string): CompanionEnvironment => ({
    environmentId,
    slug: environmentId === follower.environmentId ? "laptop" : "build-server",
    readThread: (threadId) =>
      gate.current !== null && threadId === target.threadId
        ? Deferred.await(gate.current).pipe(Effect.as(projection(threadId)))
        : Effect.succeed(projection(threadId)),
    watchShell: Stream.empty,
    sendAgentMessage: (input) =>
      Effect.sync(() => {
        sent.push({
          environmentId,
          threadId: input.threadId,
          message: input.message,
          access: input.access,
        });
      }),
  });
  const layer = Layer.succeed(
    CompanionEnvironments,
    CompanionEnvironments.of({
      resolve: (environmentId) => Effect.succeed(environment(environmentId)),
    }),
  );
  return { messages, sent, gate, layer };
};

const shell = (id: string, overrides: Partial<OrchestrationV2ThreadShell>) =>
  fromPartial<OrchestrationV2ThreadShell>({
    id,
    status: "running",
    latestRunId: "run-1",
    latestRunCompletedAt: null,
    activeRunId: null,
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestUserMessageAt: at(0),
    archivedAt: null,
    deletedAt: null,
    updatedAt: at(0),
    ...overrides,
  });

const database = Layer.mergeAll(
  companionFollowRepositoryLayer,
  companionInboxRepositoryLayer,
  environmentRepositoryLayer,
).pipe(
  Layer.provideMerge(databaseLayer),
  Layer.provide(
    configLayer.pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_GATEWAY_DATABASE_PATH: ":memory:" })),
      ),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const addEnvironments = Effect.gen(function* () {
  yield* (yield* GatewayDatabase).runMigrations;
  const repository = yield* EnvironmentRepository;
  for (const [environmentId, slug] of [
    [follower.environmentId, "laptop"],
    [target.environmentId, "build-server"],
  ] as const) {
    yield* repository.createEnvironment({
      environmentId,
      slug,
      label: slug,
      enabled: true,
      mcpEnabled: true,
      endpoint: `https://${slug}.example.com`,
      descriptorJson: "{}",
      browserTokenScopesJson: "[]",
      adminTokenEncrypted: Buffer.from("token"),
      adminTokenExpiresAt: null,
      adminTokenLastCheckedAt: null,
      adminTokenFailureJson: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
  }
});

/** The follows on stubbed environments, with their loop running until `stop`. */
const start = (environments: ReturnType<typeof makeEnvironments>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const inbox = yield* makeCompanionInbox.pipe(
      Effect.provide(environments.layer),
      Scope.provide(scope),
    );
    const followsService = yield* makeCompanionFollows.pipe(
      Effect.provide(environments.layer),
      Effect.provideService(CompanionInbox, inbox),
      Scope.provide(scope),
    );
    yield* Effect.forkIn(inbox.run, scope);
    yield* Effect.forkIn(followsService.run, scope);
    // Mirror `watcher.ts`, which dispatches shell stream events to both inbox and follows.
    const follows = {
      ...followsService,
      snapshot: (environmentId: string, list: OrchestrationV2ThreadShellSnapshot) =>
        inbox
          .snapshot(environmentId, list)
          .pipe(Effect.andThen(followsService.snapshot(environmentId, list))),
      ingest: (environmentId: string, row: OrchestrationV2ThreadShell) =>
        inbox
          .ingest(environmentId, row)
          .pipe(Effect.andThen(followsService.ingest(environmentId, row))),
      forget: (environmentId: string, threadId: string) =>
        inbox
          .forget(environmentId, threadId)
          .pipe(Effect.andThen(followsService.forget(environmentId, threadId))),
      forgetEnvironment: (environmentId: string) =>
        inbox
          .forgetEnvironment(environmentId)
          .pipe(Effect.andThen(followsService.forgetEnvironment(environmentId))),
    };
    return { follows, stop: Scope.close(scope, Exit.void) };
  });

/** Started and following `target`, with the follower inside a turn. */
const setup = Effect.gen(function* () {
  yield* addEnvironments;
  const environments = makeEnvironments();
  const { follows, stop } = yield* start(environments);
  yield* follows.follow({ follower, target, access: "full-access" });
  // The follower runs a turn: it is inside its yield call.
  yield* follows.ingest(
    follower.environmentId,
    shell(follower.threadId, { activityRunStatus: "running" }),
  );
  return { follows, environments, stop };
});

/** Lets the loop run for `seconds` of test time. */
const pass = (seconds: number) =>
  Effect.forEach(
    Array.from({ length: seconds }),
    () => TestClock.adjust(Duration.seconds(1)).pipe(Effect.andThen(Effect.yieldNow)),
    { discard: true },
  );

const targetAnswers = (environments: ReturnType<typeof makeEnvironments>, text: string) =>
  environments.messages.get(target.threadId)?.push({
    id: "m1",
    role: "assistant",
    text,
    runId: "run-1",
    createdBy: "agent",
    createdAt: at(1_000),
  });

const targetEnds = shell(target.threadId, { status: "completed", latestRunCompletedAt: at(1_000) });

describe("yield", () => {
  it.effect("returns a followed thread's notice instead of queuing a message", () =>
    Effect.gen(function* () {
      const { follows, environments } = yield* setup;
      const waiting = yield* Effect.forkChild(follows.yield(follower, 600));
      yield* pass(1);
      targetAnswers(environments, "ALPHA");
      yield* follows.ingest(target.environmentId, targetEnds);
      yield* pass(12);
      const result = yield* Fiber.join(waiting);
      assert.isFalse(result.timedOut);
      assert.deepStrictEqual(
        result.notices.map((notice) => [
          notice.kind,
          notice.thread.environment,
          notice.thread.link,
          notice.message,
        ]),
        [["done", "build-server", `<t3-thread://v2/env-b/${target.threadId}>`, "ALPHA"]],
      );
      // Told once: neither now nor later as a queued message.
      yield* pass(30);
      assert.equal(environments.sent.length, 0);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("wakes a follower outside yield once, on its own environment and at its access", () =>
    Effect.gen(function* () {
      const { follows, environments } = yield* setup;
      // The follower's turn ended: it is not inside yield.
      yield* follows.ingest(
        follower.environmentId,
        shell(follower.threadId, { status: "completed", latestRunCompletedAt: at(0) }),
      );
      targetAnswers(environments, "ALPHA");
      yield* follows.ingest(target.environmentId, targetEnds);
      yield* pass(30);
      assert.deepStrictEqual(environments.sent, [
        {
          environmentId: follower.environmentId,
          threadId: follower.threadId,
          message: wakeMessage,
          access: "full-access",
        },
      ]);
      // Its yield then returns the notice, once.
      const first = yield* Effect.forkChild(follows.yield(follower, 60));
      yield* pass(5);
      assert.deepStrictEqual(
        (yield* Fiber.join(first)).notices.map((notice) => notice.message),
        ["ALPHA"],
      );
      const waiting = yield* Effect.forkChild(follows.yield(follower, 10));
      yield* pass(11);
      assert.isTrue((yield* Fiber.join(waiting)).timedOut);
      assert.equal(environments.sent.length, 1);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "does not wake a follower whose turn ended asking the user, until the user replies",
    () =>
      Effect.gen(function* () {
        const { follows, environments } = yield* setup;
        environments.messages.get(follower.threadId)?.push({
          id: "q1",
          role: "assistant",
          text: "Should I deploy now?",
          runId: "run-f",
          createdBy: "agent",
          createdAt: at(0),
        });
        yield* follows.ingest(
          follower.environmentId,
          shell(follower.threadId, { status: "completed", latestRunCompletedAt: at(0) }),
        );
        targetAnswers(environments, "ALPHA");
        yield* follows.ingest(target.environmentId, targetEnds);
        yield* pass(20);
        assert.equal(environments.sent.length, 0);
        // The user answers; that turn ends, and the wake goes out.
        environments.messages.get(follower.threadId)?.push({
          id: "u1",
          role: "user",
          text: "yes",
          runId: "run-g",
          createdBy: "user",
          createdAt: at(21_000),
        });
        yield* follows.ingest(
          follower.environmentId,
          shell(follower.threadId, {
            status: "completed",
            latestRunCompletedAt: at(22_000),
            latestUserMessageAt: at(21_000),
            updatedAt: at(22_000),
          }),
        );
        yield* pass(10);
        assert.equal(environments.sent.length, 1);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("keeps what it knows of a thread that a snapshot leaves out", () =>
    Effect.gen(function* () {
      const { follows, environments } = yield* setup;
      // The follower is mid-turn; then a snapshot arrives that lists neither thread, as one
      // does for older settled threads.
      yield* follows.snapshot(
        follower.environmentId,
        fromPartial<OrchestrationV2ThreadShellSnapshot>({ threads: [], archivedThreads: [] }),
      );
      targetAnswers(environments, "ALPHA");
      yield* follows.ingest(target.environmentId, targetEnds);
      yield* pass(20);
      // Still known to be in its turn, so no wake queues behind it.
      assert.equal(environments.sent.length, 0);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("returns a message the user sent the waiting caller", () =>
    Effect.gen(function* () {
      const { follows, environments } = yield* setup;
      yield* pass(1);
      const waiting = yield* Effect.forkChild(follows.yield(follower, 600));
      yield* pass(1);
      environments.messages.get(follower.threadId)?.push({
        id: "m2",
        role: "user",
        text: "check #12 first",
        runId: null,
        createdBy: "user",
        createdAt: at(2_500),
      });
      yield* follows.ingest(
        follower.environmentId,
        shell(follower.threadId, { activityRunStatus: "running", latestUserMessageAt: at(2_500) }),
      );
      yield* pass(3);
      const result = yield* Fiber.join(waiting);
      assert.deepStrictEqual(result.messages, [{ from: "user", text: "check #12 first" }]);
      assert.isFalse(result.timedOut);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("returns empty after its timeout", () =>
    Effect.gen(function* () {
      const { follows } = yield* setup;
      const waiting = yield* Effect.forkChild(follows.yield(follower, 60));
      yield* pass(61);
      assert.deepStrictEqual(yield* Fiber.join(waiting), {
        notices: [],
        messages: [],
        timedOut: true,
      });
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("follows", () => {
  it.effect("survive a restart and report a turn that ended meanwhile", () =>
    Effect.gen(function* () {
      const { environments, stop } = yield* setup;
      // The gateway restarts; the target's turn ended while it was down.
      yield* stop;
      const { follows: restarted } = yield* start(environments);
      targetAnswers(environments, "ALPHA");
      yield* restarted.ingest(
        follower.environmentId,
        shell(follower.threadId, { status: "completed", latestRunCompletedAt: at(0) }),
      );
      yield* restarted.ingest(target.environmentId, targetEnds);
      yield* pass(10);
      assert.deepStrictEqual(
        environments.sent.map((sent) => sent.message),
        [wakeMessage],
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("tell a turn told before a restart no second time", () =>
    Effect.gen(function* () {
      const { follows, environments, stop } = yield* setup;
      const waiting = yield* Effect.forkChild(follows.yield(follower, 600));
      targetAnswers(environments, "ALPHA");
      yield* follows.ingest(target.environmentId, targetEnds);
      yield* pass(10);
      assert.equal((yield* Fiber.join(waiting)).notices.length, 1);
      yield* stop;
      const { follows: restarted } = yield* start(environments);
      yield* restarted.ingest(
        follower.environmentId,
        shell(follower.threadId, { status: "completed", latestRunCompletedAt: at(0) }),
      );
      yield* restarted.ingest(target.environmentId, targetEnds);
      yield* pass(10);
      assert.equal(environments.sent.length, 0);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("tell nothing of a follow ended while its notice was being read", () =>
    Effect.gen(function* () {
      const { follows, environments } = yield* setup;
      yield* follows.ingest(
        follower.environmentId,
        shell(follower.threadId, { status: "completed", latestRunCompletedAt: at(0) }),
      );
      const gate = yield* Deferred.make<void>();
      environments.gate.current = gate;
      targetAnswers(environments, "ALPHA");
      yield* follows.ingest(target.environmentId, targetEnds);
      // The notice is due and its read waits on the gate.
      yield* pass(10);
      yield* follows.unfollow({ follower, target });
      yield* Deferred.succeed(gate, undefined);
      yield* pass(30);
      assert.deepStrictEqual(environments.sent, []);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("end on an environment the gateway no longer has", () =>
    Effect.gen(function* () {
      const { follows, environments } = yield* setup;
      yield* follows.forgetEnvironment(target.environmentId);
      assert.deepStrictEqual([...(yield* follows.environmentIds)], []);
      yield* follows.ingest(
        follower.environmentId,
        shell(follower.threadId, { status: "completed", latestRunCompletedAt: at(0) }),
      );
      targetAnswers(environments, "ALPHA");
      yield* follows.ingest(target.environmentId, targetEnds);
      yield* pass(10);
      assert.equal(environments.sent.length, 0);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});
