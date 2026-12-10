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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { configLayer } from "../config.ts";
import { layer as companionInboxRepositoryLayer } from "../db/companion-inbox-repository.ts";
import { GatewayDatabase, layer as databaseLayer } from "../db/database.ts";
import {
  EnvironmentRepository,
  layer as environmentRepositoryLayer,
} from "../db/environment-repository.ts";
import { type CompanionEnvironment, CompanionEnvironments } from "./environments.ts";
import { CompanionSendError, CompanionUnknownEnvironmentError } from "./error.ts";
import { make as makeCompanionInbox } from "./inbox.ts";
import { batchWindowMs, nextStep, type NoticePayload } from "./turn.ts";
import { wakeMessage } from "./yield.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);
const recipient = { environmentId: "env-a", threadId: "thread-recipient" };

interface SentWake {
  readonly environmentId: string;
  readonly threadId: string;
  readonly message: string;
  readonly requestId: string;
  readonly access: McpAccess;
}

const makePayload = (message: string, runId = "run-1"): NoticePayload => ({
  kind: "done",
  thread: {
    threadId: "thread-target",
    environment: "build-server",
    environmentId: "env-b",
    link: "<t3-thread://v2/env-b/thread-target>",
    title: "Target",
  },
  runId,
  message,
  error: null,
  request: null,
  next: nextStep("done", null),
});

const makeShell = (id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  fromPartial<OrchestrationV2ThreadShell>({
    id,
    status: "completed",
    latestRunId: "run-1",
    latestRunCompletedAt: at(0),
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

const makeEnvironments = () => {
  const sent: Array<SentWake> = [];
  let offlineMode: "online" | "unavailable" | "send-failed" = "online";

  const environment = (environmentId: string): CompanionEnvironment => ({
    environmentId,
    slug: environmentId === recipient.environmentId ? "laptop" : "build-server",
    readThread: (threadId) =>
      Effect.succeed(
        fromPartial<OrchestrationV2ThreadProjection>({
          thread: fromPartial({
            id: threadId,
            title: "Recipient",
            archivedAt: null,
            deletedAt: null,
          }),
          runs: [],
          runtimeRequests: [],
          messages: [],
        }),
      ),
    watchShell: Stream.empty,
    sendAgentMessage: (input) =>
      offlineMode === "send-failed"
        ? Effect.fail(new CompanionSendError({ message: "connection lost", refused: false }))
        : Effect.sync(() => {
            sent.push({
              environmentId,
              threadId: input.threadId,
              message: input.message,
              requestId: input.requestId,
              access: input.access,
            });
          }),
  });

  const layer = Layer.succeed(
    CompanionEnvironments,
    CompanionEnvironments.of({
      resolve: (environmentId) =>
        offlineMode === "unavailable"
          ? Effect.fail(
              new CompanionUnknownEnvironmentError({
                message: "Environment offline",
                environmentId,
                removed: false,
              }),
            )
          : Effect.succeed(environment(environmentId)),
    }),
  );

  return {
    sent,
    setOfflineMode: (mode: typeof offlineMode) => {
      offlineMode = mode;
    },
    layer,
  };
};

const database = Layer.mergeAll(companionInboxRepositoryLayer, environmentRepositoryLayer).pipe(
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
  yield* repository.createEnvironment({
    environmentId: recipient.environmentId,
    slug: "laptop",
    label: "laptop",
    enabled: true,
    mcpEnabled: true,
    endpoint: "https://laptop.example.com",
    descriptorJson: "{}",
    browserTokenScopesJson: "[]",
    adminTokenEncrypted: Buffer.from("token"),
    adminTokenExpiresAt: null,
    adminTokenLastCheckedAt: null,
    adminTokenFailureJson: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
});

const startInbox = (environments: ReturnType<typeof makeEnvironments>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const inbox = yield* makeCompanionInbox.pipe(
      Effect.provide(environments.layer),
      Scope.provide(scope),
    );
    yield* Effect.forkIn(inbox.run, scope);
    return { inbox, stop: Scope.close(scope, Exit.void) };
  });

const pass = (seconds: number) =>
  Effect.forEach(
    Array.from({ length: seconds }),
    () => TestClock.adjust(Duration.seconds(1)).pipe(Effect.andThen(Effect.yieldNow)),
    { discard: true },
  );

describe("CompanionInbox", () => {
  it.effect(
    "wakes once when going from empty to non-empty, and wakes again after yield drains",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        const { inbox } = yield* startInbox(environments);
        yield* inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));

        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t1",
          kind: "done",
          payload: makePayload("FIRST", "run-1"),
          access: "full-access",
          requestId: "req-1",
        });
        yield* pass(2);
        assert.equal(environments.sent.length, 1);
        assert.equal(environments.sent[0]?.message, wakeMessage);

        // A second notice while a wake is already outstanding does not send another wake.
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t2",
          kind: "done",
          payload: makePayload("SECOND", "run-2"),
          access: "full-access",
          requestId: "req-2",
        });
        yield* pass(6);
        assert.equal(environments.sent.length, 1);

        // Draining returns both notices in order.
        const drained = yield* inbox.yield(recipient, 10);
        assert.deepStrictEqual(
          drained.notices.map((notice) => notice.message),
          ["FIRST", "SECOND"],
        );

        // A new notice after draining earns a fresh wake.
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t3",
          kind: "done",
          payload: makePayload("THIRD", "run-3"),
          access: "full-access",
          requestId: "req-3",
        });
        yield* pass(2);
        assert.equal(environments.sent.length, 2);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("persists notices and outstanding wake state across restarts", () =>
    Effect.gen(function* () {
      yield* addEnvironments;
      const environments = makeEnvironments();
      const first = yield* startInbox(environments);
      yield* first.inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));

      yield* first.inbox.enqueue({
        recipient,
        source: "follow",
        sourceId: "env-b|t1",
        kind: "done",
        payload: makePayload("SURVIVED", "run-1"),
        access: "full-access",
        requestId: "req-1",
      });
      yield* pass(2);
      assert.equal(environments.sent.length, 1);

      // Restart before the recipient calls gateway_yield.
      yield* first.stop;
      const restarted = yield* startInbox(environments);
      yield* restarted.inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));
      yield* pass(6);
      // Wake state was persisted, so no duplicate wake is sent after restart.
      assert.equal(environments.sent.length, 1);

      // The notice is still drained by yield after restart.
      const drained = yield* restarted.inbox.yield(recipient, 10);
      assert.deepStrictEqual(
        drained.notices.map((notice) => notice.message),
        ["SURVIVED"],
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("keeps notices queued while an environment is offline and wakes upon reconnect", () =>
    Effect.gen(function* () {
      yield* addEnvironments;
      const environments = makeEnvironments();
      environments.setOfflineMode("send-failed");
      const { inbox } = yield* startInbox(environments);

      yield* inbox.enqueue({
        recipient,
        source: "follow",
        sourceId: "env-b|t1",
        kind: "done",
        payload: makePayload("OFFLINE_NOTICE", "run-1"),
        access: "full-access",
        requestId: "req-1",
      });
      // Watcher knows this environment needs a stream even without follows.
      assert.deepStrictEqual([...(yield* inbox.environmentIds)], [recipient.environmentId]);

      // First wake attempt fails transiently and enters 30s retry backoff.
      yield* pass(2);
      assert.equal(environments.sent.length, 0);

      // Environment reconnects after only 4s (well inside the 30s retry delay) and sends a snapshot.
      yield* pass(4);
      environments.setOfflineMode("online");
      yield* inbox.snapshot(
        recipient.environmentId,
        fromPartial<OrchestrationV2ThreadShellSnapshot>({
          threads: [makeShell(recipient.threadId)],
          archivedThreads: [],
        }),
      );
      yield* pass(2);
      assert.equal(environments.sent.length, 1);

      const drained = yield* inbox.yield(recipient, 10);
      assert.deepStrictEqual(
        drained.notices.map((notice) => notice.message),
        ["OFFLINE_NOTICE"],
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("deduplicates by dedupeKey and replaces undelivered notices sharing coalesceKey", () =>
    Effect.gen(function* () {
      yield* addEnvironments;
      const environments = makeEnvironments();
      const { inbox } = yield* startInbox(environments);

      const first = yield* inbox.enqueue({
        recipient,
        source: "follow",
        sourceId: "env-b|t1",
        kind: "done",
        dedupeKey: "follow:env-b|t1:run:run-1",
        payload: makePayload("ONCE", "run-1"),
        access: "full-access",
        requestId: "req-1",
      });
      const dup = yield* inbox.enqueue({
        recipient,
        source: "follow",
        sourceId: "env-b|t1",
        kind: "done",
        dedupeKey: "follow:env-b|t1:run:run-1",
        payload: makePayload("ONCE_AGAIN", "run-1"),
        access: "full-access",
        requestId: "req-1",
      });
      assert.isTrue(first.enqueued);
      assert.isFalse(dup.enqueued);

      yield* inbox.enqueue({
        recipient,
        source: "webhook",
        sourceId: "hook-1",
        kind: "done",
        coalesceKey: "workflow-42",
        payload: makePayload("OLD_STATE", "run-2"),
        access: "full-access",
        requestId: "req-2",
      });
      const replaced = yield* inbox.enqueue({
        recipient,
        source: "webhook",
        sourceId: "hook-1",
        kind: "done",
        coalesceKey: "workflow-42",
        payload: makePayload("NEW_STATE", "run-3"),
        access: "full-access",
        requestId: "req-3",
      });
      assert.isTrue(replaced.replaced);

      const drained = yield* inbox.yield(recipient, 10);
      assert.deepStrictEqual(
        drained.notices.map((notice) => notice.message),
        ["ONCE", "NEW_STATE"],
      );

      // Once delivered, a subsequent notice with the same coalesceKey is enqueued fresh.
      const afterDrain = yield* inbox.enqueue({
        recipient,
        source: "webhook",
        sourceId: "hook-1",
        kind: "done",
        coalesceKey: "workflow-42",
        payload: makePayload("AFTER_DRAIN", "run-4"),
        access: "full-access",
        requestId: "req-4",
      });
      assert.isFalse(afterDrain.replaced);
      assert.deepStrictEqual(
        (yield* inbox.yield(recipient, 10)).notices.map((notice) => notice.message),
        ["AFTER_DRAIN"],
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("batches follow notices anchored at the first notice's batch window", () =>
    Effect.gen(function* () {
      yield* addEnvironments;
      const environments = makeEnvironments();
      const { inbox } = yield* startInbox(environments);

      const waiting = yield* Effect.forkChild(inbox.yield(recipient, 60));
      yield* pass(1);
      yield* inbox.enqueue({
        recipient,
        source: "follow",
        sourceId: "env-b|t1",
        kind: "done",
        payload: makePayload("ONE", "run-1"),
        access: "full-access",
        requestId: "req-1",
        availableAtMs: 1_000 + batchWindowMs,
      });
      yield* pass(1);
      yield* inbox.enqueue({
        recipient,
        source: "follow",
        sourceId: "env-b|t2",
        kind: "done",
        payload: makePayload("TWO", "run-2"),
        access: "full-access",
        requestId: "req-2",
        availableAtMs: 2_000 + batchWindowMs,
      });
      // At t=4s, the first notice's 3s batch window (1s + 3s) elapses and delivers both together.
      yield* pass(3);
      const result = yield* Fiber.join(waiting);
      assert.deepStrictEqual(
        result.notices.map((notice) => notice.message),
        ["ONE", "TWO"],
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "expires undelivered notices past expiresAt and drops notices for archived threads",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        environments.setOfflineMode("unavailable");
        const { inbox } = yield* startInbox(environments);

        yield* inbox.enqueue({
          recipient,
          source: "webhook",
          sourceId: "hook-1",
          kind: "done",
          payload: makePayload("EXPIRES_SOON", "run-1"),
          access: "full-access",
          requestId: "req-1",
          expiresAtMs: 5_000,
        });
        yield* pass(6);

        environments.setOfflineMode("online");
        yield* inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));
        yield* pass(4);
        assert.equal(environments.sent.length, 0);

        // Enqueue a fresh notice, then archive the thread before delivery.
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t1",
          kind: "done",
          payload: makePayload("DROPPED_ON_ARCHIVE", "run-2"),
          access: "full-access",
          requestId: "req-2",
          availableAtMs: 20_000,
        });
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { archivedAt: at(10_000) }),
        );
        yield* pass(15);
        assert.equal(environments.sent.length, 0);
        assert.deepStrictEqual([...(yield* inbox.environmentIds)], []);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "drops undelivered notices by source or kind when a follow ends or a request resolves",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        const { inbox } = yield* startInbox(environments);

        // Enqueue an `asks` notice and a `done` notice from two sources.
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t1",
          kind: "asks",
          dedupeKey: "follow:env-b|t1:request:req-old",
          payload: { ...makePayload("QUESTION", "run-1"), kind: "asks", runId: null },
          access: "full-access",
          requestId: "req-1",
        });
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t2",
          kind: "done",
          dedupeKey: "follow:env-b|t2:run:run-2",
          payload: makePayload("FROM_T2", "run-2"),
          access: "full-access",
          requestId: "req-2",
        });

        // Resolve the question on t1 and unfollow t2 before delivery.
        yield* inbox.dropSourceKind(recipient, "env-b|t1", "asks", null);
        yield* inbox.dropSource(recipient, "env-b|t2");

        const waiting = yield* Effect.forkChild(inbox.yield(recipient, 1));
        yield* pass(2);
        const drained = yield* Fiber.join(waiting);
        assert.isTrue(drained.timedOut);
        assert.deepStrictEqual(drained.notices, []);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );
});
