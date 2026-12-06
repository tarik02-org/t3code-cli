import "vite-plus/test/config";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { T3Orchestration } from "../orchestration/service.ts";
import { type CompanionEnvironment, CompanionEnvironments } from "./environments.ts";
import { makeCompanionFollows } from "./follows.ts";
import { wakeMessage } from "./yield.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);
const follower = "thread-follower";
const target = "thread-target";

interface Message {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly runId: string | null;
  readonly createdBy: "user" | "agent";
  readonly createdAt: DateTime.Utc;
}

/** A server with two threads whose messages a test appends to; it records every dispatch. */
const makeServer = () => {
  const messages = new Map<string, Array<Message>>([
    [follower, []],
    [target, []],
  ]);
  const dispatched: Array<OrchestrationV2Command> = [];
  const projection = (threadId: string) =>
    fromPartial<
      ReturnType<T3Orchestration["Service"]["getThreadProjection"]> extends Effect.Effect<
        infer A,
        infer _E,
        infer _R
      >
        ? A
        : never
    >({
      thread: fromPartial({ id: threadId, archivedAt: null, deletedAt: null }),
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
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      plans: [],
      turnItems: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
      messages: messages.get(threadId) ?? [],
    });
  const orchestration = fromPartial<T3Orchestration["Service"]>({
    getServerConfig: () => Effect.succeed(fromPartial({ environment: { environmentId: "env-1" } })),
    getThreadProjection: (threadId: string) => Effect.succeed(projection(threadId)),
    getThreadBoundedSnapshot: (threadId: string) =>
      Effect.succeed(fromPartial({ projection: projection(threadId) })),
    dispatch: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        dispatched.push(command);
        return fromPartial({ sequence: 1 });
      }),
  });
  const environment: CompanionEnvironment = {
    ...fromPartial<CompanionEnvironment>({ name: "local", aliases: [], url: "http://127.0.0.1:1" }),
    orchestration,
    agentSender: Option.none(),
  };
  const environments = Layer.succeed(
    CompanionEnvironments,
    CompanionEnvironments.of({
      changes: Stream.empty,
      resolve: () => Effect.succeed(environment),
    }),
  );
  return { messages, dispatched, environments };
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

/** The follows service on a stubbed server, with its loop running, following `target`. */
const setup = Effect.fn("setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3cli-companion-" });
  const server = makeServer();
  const follows = yield* makeCompanionFollows().pipe(
    Effect.provide(
      Layer.mergeAll(
        server.environments,
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ T3CLI_COMPANION_STATE_DIR: stateDir })),
      ),
    ),
  );
  yield* Effect.forkScoped(follows.run);
  yield* follows.follow({ follower: { threadId: follower }, target: { threadId: target } });
  // The follower runs a turn: it is inside its yield call.
  yield* follows.ingest("local", shell(follower, { activityRunStatus: "running" }));
  return { follows, server };
});

/**
 * Lets the companion's loop run for `seconds` of test time. Each step also waits a moment of real
 * time: the loop saves to disk, and a sleep it starts after the clock stopped would never end.
 */
const pass = (seconds: number) =>
  Effect.forEach(
    Array.from({ length: seconds }),
    () =>
      TestClock.adjust(Duration.seconds(1)).pipe(
        Effect.andThen(Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))),
      ),
    { discard: true },
  );

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("yield", () => {
  it.effect("returns a followed thread's notice instead of queuing a message", () =>
    Effect.gen(function* () {
      const { follows, server } = yield* setup();
      const waiting = yield* Effect.forkChild(follows.yield({ threadId: follower }, 600));
      yield* pass(1);
      server.messages.get(target)?.push({
        id: "m1",
        role: "assistant",
        text: "ALPHA",
        runId: "run-1",
        createdBy: "agent",
        createdAt: at(1_000),
      });
      yield* follows.ingest(
        "local",
        shell(target, { status: "completed", latestRunCompletedAt: at(1_000) }),
      );
      yield* pass(12);
      const result = yield* Fiber.join(waiting);
      assert.isFalse(result.timedOut);
      assert.deepStrictEqual(
        result.notices.map((notice) => [notice.kind, notice.thread.link, notice.message]),
        [["done", `<t3-thread://v2/env-1/${target}>`, "ALPHA"]],
      );
      // Told once: neither now nor later as a queued message.
      yield* pass(30);
      assert.equal(server.dispatched.length, 0);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("wakes a follower outside yield once, with a message that carries no notice", () =>
    Effect.gen(function* () {
      const { follows, server } = yield* setup();
      // The follower's turn ended: it is not inside yield.
      yield* follows.ingest(
        "local",
        shell(follower, { status: "completed", latestRunCompletedAt: at(0) }),
      );
      server.messages.get(target)?.push({
        id: "m1",
        role: "assistant",
        text: "ALPHA",
        runId: "run-1",
        createdBy: "agent",
        createdAt: at(1_000),
      });
      yield* follows.ingest(
        "local",
        shell(target, { status: "completed", latestRunCompletedAt: at(1_000) }),
      );
      yield* pass(30);
      assert.deepStrictEqual(
        server.dispatched.map((command) =>
          command.type === "message.dispatch" ? command.text : command.type,
        ),
        [wakeMessage],
      );
      // Its yield then returns the notice, once.
      const first = yield* Effect.forkChild(follows.yield({ threadId: follower }, 60));
      yield* pass(5);
      const result = yield* Fiber.join(first);
      assert.deepStrictEqual(
        result.notices.map((notice) => notice.message),
        ["ALPHA"],
      );
      const waiting = yield* Effect.forkChild(follows.yield({ threadId: follower }, 10));
      yield* pass(11);
      assert.isTrue((yield* Fiber.join(waiting)).timedOut);
      assert.equal(server.dispatched.length, 1);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect(
    "does not wake a follower whose turn ended asking the user, until the user replies",
    () =>
      Effect.gen(function* () {
        const { follows, server } = yield* setup();
        server.messages.get(follower)?.push({
          id: "q1",
          role: "assistant",
          text: "Should I deploy now?",
          runId: "run-f",
          createdBy: "agent",
          createdAt: at(0),
        });
        yield* follows.ingest(
          "local",
          shell(follower, { status: "completed", latestRunCompletedAt: at(0) }),
        );
        server.messages.get(target)?.push({
          id: "m1",
          role: "assistant",
          text: "ALPHA",
          runId: "run-1",
          createdBy: "agent",
          createdAt: at(1_000),
        });
        yield* follows.ingest(
          "local",
          shell(target, { status: "completed", latestRunCompletedAt: at(1_000) }),
        );
        yield* pass(20);
        assert.equal(server.dispatched.length, 0);
        // The user answers; that turn ends, and the wake goes out.
        server.messages.get(follower)?.push({
          id: "u1",
          role: "user",
          text: "yes",
          runId: "run-g",
          createdBy: "user",
          createdAt: at(21_000),
        });
        yield* follows.ingest(
          "local",
          shell(follower, {
            status: "completed",
            latestRunCompletedAt: at(22_000),
            latestUserMessageAt: at(21_000),
            updatedAt: at(22_000),
          }),
        );
        yield* pass(10);
        assert.equal(server.dispatched.length, 1);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("keeps what it knows of a thread that a snapshot leaves out", () =>
    Effect.gen(function* () {
      const { follows, server } = yield* setup();
      // The follower is mid-turn; then a snapshot arrives that lists neither thread, as one
      // does for older settled threads.
      yield* follows.snapshot(
        "local",
        fromPartial<OrchestrationV2ThreadShellSnapshot>({ threads: [], archivedThreads: [] }),
      );
      server.messages.get(target)?.push({
        id: "m1",
        role: "assistant",
        text: "ALPHA",
        runId: "run-1",
        createdBy: "agent",
        createdAt: at(1_000),
      });
      yield* follows.ingest(
        "local",
        shell(target, { status: "completed", latestRunCompletedAt: at(1_000) }),
      );
      yield* pass(20);
      // Still known to be in its turn, so no wake queues behind it.
      assert.equal(server.dispatched.length, 0);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("returns a message the user sent the waiting caller", () =>
    Effect.gen(function* () {
      const { follows, server } = yield* setup();
      yield* pass(1);
      const waiting = yield* Effect.forkChild(follows.yield({ threadId: follower }, 600));
      yield* pass(1);
      server.messages.get(follower)?.push({
        id: "m2",
        role: "user",
        text: "check #12 first",
        runId: null,
        createdBy: "user",
        createdAt: at(2_500),
      });
      yield* follows.ingest(
        "local",
        shell(follower, { activityRunStatus: "running", latestUserMessageAt: at(2_500) }),
      );
      yield* pass(3);
      const result = yield* Fiber.join(waiting);
      assert.deepStrictEqual(result.messages, [{ from: "user", text: "check #12 first" }]);
      assert.isFalse(result.timedOut);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("returns empty after its timeout", () =>
    Effect.gen(function* () {
      const { follows } = yield* setup();
      const waiting = yield* Effect.forkChild(follows.yield({ threadId: follower }, 60));
      yield* pass(61);
      assert.deepStrictEqual(yield* Fiber.join(waiting), {
        notices: [],
        messages: [],
        timedOut: true,
      });
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
