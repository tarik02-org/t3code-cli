import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  RunId,
} from "@tarik02/t3code-client/contracts";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { configLayer } from "../config.ts";
import { CompanionFollowStoreLive } from "../db/companion-follow-store.ts";
import { CompanionInboxStore, CompanionInboxStoreLive } from "../db/companion-inbox-store.ts";
import { GatewayDatabaseLive } from "../db/database.ts";
import { EnvironmentStore, EnvironmentStoreLive } from "../db/environment-store.ts";
import { DatabaseError } from "../db/errors.ts";
import { type CompanionEnvironment, CompanionEnvironments } from "./environments.ts";
import { CompanionSendError, CompanionUnknownEnvironmentError } from "./error.ts";
import { make as makeCompanionFollows } from "./follows.ts";
import {
  CompanionInbox,
  type InboxNoticePayload,
  isFollowNoticePayload,
  make as makeCompanionInbox,
  terminalNoticeRetentionMs,
  WEBHOOK_UNTRUSTED_WARNING,
} from "./inbox.ts";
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
  // While set, thread reads wait for it.
  const gate: { current: Deferred.Deferred<void> | null } = { current: null };

  const environment = (environmentId: string): CompanionEnvironment => ({
    environmentId,
    slug: environmentId === recipient.environmentId ? "laptop" : "build-server",
    readThread: (threadId) =>
      (gate.current === null ? Effect.void : Deferred.await(gate.current)).pipe(
        Effect.as(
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
    gate,
    setOfflineMode: (mode: typeof offlineMode) => {
      offlineMode = mode;
    },
    layer,
  };
};

const database = Layer.mergeAll(
  CompanionFollowStoreLive,
  CompanionInboxStoreLive,
  EnvironmentStoreLive,
).pipe(
  Layer.provideMerge(GatewayDatabaseLive),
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
  const repository = yield* EnvironmentStore;
  for (const [environmentId, slug] of [
    [recipient.environmentId, "laptop"],
    ["env-b", "build-server"],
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

const followMessages = (notices: ReadonlyArray<InboxNoticePayload>) =>
  notices.map((notice) => {
    assert.isTrue(isFollowNoticePayload(notice), `Expected follow notice, got ${notice.kind}`);
    return isFollowNoticePayload(notice) ? notice.message : null;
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
        assert.deepStrictEqual(followMessages(drained.notices), ["FIRST", "SECOND"]);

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

  it.effect("resets woken notices back to pending on restart so a fresh wake goes out", () =>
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
      yield* pass(2);
      // Startup resets `woken` -> `pending` so a fresh wake is sent after restart.
      assert.equal(environments.sent.length, 2);

      // The notice is still drained once by yield after restart.
      const drained = yield* restarted.inbox.yield(recipient, 10);
      assert.deepStrictEqual(followMessages(drained.notices), ["SURVIVED"]);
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
      assert.deepStrictEqual(followMessages(drained.notices), ["OFFLINE_NOTICE"]);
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
      assert.deepStrictEqual(followMessages(drained.notices), ["ONCE", "NEW_STATE"]);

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
      assert.deepStrictEqual(followMessages((yield* inbox.yield(recipient, 10)).notices), [
        "AFTER_DRAIN",
      ]);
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
      assert.deepStrictEqual(followMessages(result.notices), ["ONE", "TWO"]);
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

  it.effect(
    "supersedes undelivered follow notices per target and updates wake access on re-follow",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const target = { environmentId: "env-b", threadId: "thread-target" };
        const sent: Array<SentWake> = [];
        const targetMessages: Array<{
          readonly id: string;
          readonly role: "user" | "assistant";
          readonly text: string;
          readonly runId: string | null;
          readonly createdBy: "user" | "agent";
          readonly createdAt: DateTime.Utc;
        }> = [];
        const envLayer = Layer.succeed(
          CompanionEnvironments,
          CompanionEnvironments.of({
            resolve: (environmentId) =>
              Effect.succeed({
                environmentId,
                slug: environmentId === recipient.environmentId ? "laptop" : "build-server",
                readThread: (threadId) =>
                  Effect.succeed(
                    fromPartial<OrchestrationV2ThreadProjection>({
                      thread: fromPartial({
                        id: threadId,
                        title: "Target",
                        archivedAt: null,
                        deletedAt: null,
                      }),
                      runs: [
                        fromPartial({
                          id: "run-0",
                          ordinal: 1,
                          status: "running",
                          requestedAt: at(0),
                          startedAt: at(0),
                          completedAt: null,
                        }),
                      ],
                      runtimeRequests: [],
                      messages: threadId === target.threadId ? targetMessages : [],
                    }),
                  ),
                watchShell: Stream.empty,
                sendAgentMessage: (input) =>
                  Effect.sync(() => {
                    sent.push({
                      environmentId,
                      threadId: input.threadId,
                      message: input.message,
                      requestId: input.requestId,
                      access: input.access,
                    });
                  }),
              }),
          }),
        );

        const scope = yield* Scope.make();
        const inbox = yield* makeCompanionInbox.pipe(
          Effect.provide(envLayer),
          Scope.provide(scope),
        );
        const follows = yield* makeCompanionFollows.pipe(
          Effect.provide(envLayer),
          Effect.provideService(CompanionInbox, inbox),
          Scope.provide(scope),
        );
        yield* Effect.forkIn(inbox.run, scope);
        yield* Effect.forkIn(follows.run, scope);

        yield* follows.follow({ follower: recipient, target, access: "approval-required" });
        // Recipient stays busy mid-turn while target runs twice.
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { activityRunStatus: "running", status: "running" }),
        );

        targetMessages.push({
          id: "m1",
          role: "assistant",
          text: "RUN_1",
          runId: "run-1",
          createdBy: "agent",
          createdAt: at(1_000),
        });
        yield* follows.ingest(
          target.environmentId,
          makeShell(target.threadId, {
            status: "completed",
            latestRunId: RunId.make("run-1"),
            latestRunCompletedAt: at(1_000),
          }),
        );
        yield* pass(8);

        // Second run completes before recipient drains -> supersedes RUN_1.
        targetMessages.push({
          id: "m2",
          role: "assistant",
          text: "RUN_2",
          runId: "run-2",
          createdBy: "agent",
          createdAt: at(9_000),
        });
        yield* follows.ingest(
          target.environmentId,
          makeShell(target.threadId, {
            status: "completed",
            latestRunId: RunId.make("run-2"),
            latestRunCompletedAt: at(9_000),
          }),
        );
        yield* pass(8);

        // Re-follow at a newer access before the recipient finishes its turn.
        yield* follows.follow({ follower: recipient, target, access: "full-access" });
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { status: "completed", activityRunStatus: null }),
        );
        yield* pass(4);

        // Wake uses the follow's current access (`full-access`).
        assert.equal(sent.length, 1);
        assert.equal(sent[0]?.access, "full-access");

        // Yield sees only the latest superseded run (`RUN_2`).
        const drained = yield* inbox.yield(recipient, 10);
        assert.deepStrictEqual(followMessages(drained.notices), ["RUN_2"]);

        // Done followed by asks while follower is busy yields only asks.
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { activityRunStatus: "running", status: "running" }),
        );
        targetMessages.push({
          id: "m3",
          role: "assistant",
          text: "RUN_3",
          runId: "run-3",
          createdBy: "agent",
          createdAt: at(20_000),
        });
        yield* follows.ingest(
          target.environmentId,
          makeShell(target.threadId, {
            status: "completed",
            latestRunId: RunId.make("run-3"),
            latestRunCompletedAt: at(20_000),
          }),
        );
        yield* pass(8);
        yield* follows.ingest(
          target.environmentId,
          makeShell(target.threadId, {
            status: "running",
            activeRunId: RunId.make("run-4"),
            latestRunId: RunId.make("run-3"),
            pendingRuntimeRequest: fromPartial({ id: "req-ask-1" }),
          }),
        );
        yield* pass(8);
        const asksDrained = yield* inbox.yield(recipient, 10);
        assert.deepStrictEqual(
          asksDrained.notices.map((notice) => notice.kind),
          ["asks"],
        );
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("does not send a spurious wake when yield drains while tick awaits readThread", () =>
    Effect.gen(function* () {
      yield* addEnvironments;
      const sent: Array<SentWake> = [];
      const readEntered = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      const envLayer = Layer.succeed(
        CompanionEnvironments,
        CompanionEnvironments.of({
          resolve: (environmentId) =>
            Effect.succeed({
              environmentId,
              slug: "laptop",
              readThread: (threadId) =>
                Deferred.succeed(readEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRead)),
                  Effect.as(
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
                ),
              watchShell: Stream.empty,
              sendAgentMessage: (input) =>
                Effect.sync(() => {
                  sent.push({
                    environmentId,
                    threadId: input.threadId,
                    message: input.message,
                    requestId: input.requestId,
                    access: input.access,
                  });
                }),
            }),
        }),
      );

      const scope = yield* Scope.make();
      const inbox = yield* makeCompanionInbox.pipe(Effect.provide(envLayer), Scope.provide(scope));
      yield* inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));
      yield* inbox.enqueue({
        recipient,
        source: "follow",
        sourceId: "env-b|t1",
        kind: "done",
        payload: makePayload("RACING", "run-1"),
        access: "full-access",
        requestId: "req-1",
      });

      const tickFiber = yield* Effect.forkChild(inbox.tick);
      yield* Deferred.await(readEntered);

      // Drain via yield while tick is paused in awaitsUser(readThread).
      const drained = yield* inbox.yield(recipient, 5);
      assert.deepStrictEqual(followMessages(drained.notices), ["RACING"]);

      // Resume tick -> it must re-check under lock and send zero wakes.
      yield* Deferred.succeed(releaseRead, undefined);
      yield* Fiber.join(tickFiber);
      assert.equal(sent.length, 0);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "prunes old delivered rows and drops corrupt payload rows without losing valid ones",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        const { inbox } = yield* startInbox(environments);
        const sql = yield* SqlClient.SqlClient;
        const repo = yield* CompanionInboxStore;

        // Insert one corrupt row directly into SQLite alongside one valid notice.
        yield* sql`
          INSERT INTO companion_inbox_notices ${sql.insert({
            id: "corrupt-1",
            recipientEnvironmentId: recipient.environmentId,
            recipientThreadId: recipient.threadId,
            source: "follow",
            sourceId: "env-b|corrupt",
            sourceLabel: null,
            kind: "done",
            dedupeKey: null,
            coalesceKey: null,
            payloadJson: "{not-valid-json",
            access: "full-access",
            wakeMode: "queue",
            onSettled: "deliver",
            deliveryState: "pending",
            requestId: "req-corrupt",
            availableAt: DateTime.formatIso(at(0)),
            createdAt: DateTime.formatIso(at(0)),
            expiresAt: null,
            deliveredAt: null,
          })}
        `;

        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t1",
          kind: "done",
          payload: makePayload("VALID", "run-1"),
          access: "full-access",
          requestId: "req-valid",
        });

        const drained = yield* inbox.yield(recipient, 5);
        assert.deepStrictEqual(followMessages(drained.notices), ["VALID"]);
        // Corrupt row was deleted, valid row is delivered.
        assert.equal((yield* repo.listUndeliveredHeaders).length, 0);

        // Advance past terminal retention and trigger pruning via tick.
        yield* TestClock.adjust(Duration.millis(terminalNoticeRetentionMs + 10_000));
        yield* inbox.tick;
        const remainingRows = yield* sql`SELECT id FROM companion_inbox_notices`;
        assert.equal(remainingRows.length, 0);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "drops oldest undelivered webhook events past the per-hook cap into the expiry summary",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        const { inbox } = yield* startInbox(environments);

        for (let i = 1; i <= 5; i++) {
          yield* TestClock.adjust(Duration.millis(10));
          yield* inbox.enqueue({
            recipient,
            source: "webhook",
            sourceId: "hook-overflow",
            sourceLabel: "ci-hook",
            kind: "webhook",
            payload: {
              kind: "webhook",
              untrustedExternalData: true,
              warning: WEBHOOK_UNTRUSTED_WARNING,
              hookId: "hook-overflow",
              hookName: "ci-hook",
              receivedAt: DateTime.formatIso(at(i * 10)),
              headers: {},
              payload: { seq: i },
              truncated: false,
            },
            access: "full-access",
            requestId: `req-overflow-${i}`,
            maxUndeliveredForSource: 3,
          });
        }

        const drained = yield* inbox.yield(recipient, 5);
        assert.equal(drained.notices.length, 4);
        const events = drained.notices.filter((notice) => notice.kind === "webhook");
        const summaries = drained.notices.filter((notice) => notice.kind === "webhook_expired");
        assert.deepStrictEqual(
          events.map((notice) => notice.payload),
          [{ seq: 3 }, { seq: 4 }, { seq: 5 }],
        );
        assert.deepStrictEqual(summaries, [
          {
            kind: "webhook_expired",
            hookId: "hook-overflow",
            hookName: "ci-hook",
            expiredCount: 2,
            message: "2 events from hook ci-hook expired undelivered",
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "delivers a skip-if-settled event to a thread unsettled while the wake was checked",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        const { inbox } = yield* startInbox(environments);
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { settledOverride: null, settledAt: at(0) }),
        );
        const gate = yield* Deferred.make<void>();
        environments.gate.current = gate;
        const nowMs = yield* Clock.currentTimeMillis;
        yield* inbox.enqueue({
          recipient,
          source: "webhook",
          sourceId: "hook-settled",
          sourceLabel: "ci-hook",
          kind: "webhook",
          payload: {
            kind: "webhook",
            untrustedExternalData: true,
            warning: WEBHOOK_UNTRUSTED_WARNING,
            hookId: "hook-settled",
            hookName: "ci-hook",
            receivedAt: DateTime.formatIso(at(nowMs)),
            headers: {},
            payload: { ok: true },
            truncated: false,
          },
          access: "full-access",
          requestId: "req-settled",
          onSettled: "skip",
        });
        // The tick saw a settled thread and now waits reading it; meanwhile the user unsettles it.
        yield* pass(2);
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { settledOverride: null, settledAt: null }),
        );
        environments.gate.current = null;
        yield* Deferred.succeed(gate, undefined);
        yield* pass(5);
        assert.equal(environments.sent.length, 1);
        const drained = yield* inbox.yield(recipient, 5);
        assert.deepStrictEqual(
          drained.notices.map((notice) => notice.kind),
          ["webhook"],
        );
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("wakes for each expiry summary under a request id of its own", () =>
    Effect.gen(function* () {
      yield* addEnvironments;
      const environments = makeEnvironments();
      const { inbox } = yield* startInbox(environments);
      yield* inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));

      // Each round: one event expires while the recipient's environment refuses sends, so the
      // summary "1 event expired" alone wakes it once the environment is back.
      for (const round of [1, 2]) {
        environments.setOfflineMode("send-failed");
        const nowMs = yield* Clock.currentTimeMillis;
        yield* inbox.enqueue({
          recipient,
          source: "webhook",
          sourceId: "hook-expiring",
          sourceLabel: "ci-hook",
          kind: "webhook",
          payload: {
            kind: "webhook",
            untrustedExternalData: true,
            warning: WEBHOOK_UNTRUSTED_WARNING,
            hookId: "hook-expiring",
            hookName: "ci-hook",
            receivedAt: DateTime.formatIso(at(nowMs)),
            headers: {},
            payload: { round },
            truncated: false,
          },
          access: "full-access",
          requestId: `req-expiring-${round}`,
          expiresAtMs: nowMs + 5_000,
        });
        yield* pass(10);
        environments.setOfflineMode("online");
        yield* pass(35);
        const drained = yield* inbox.yield(recipient, 5);
        assert.deepStrictEqual(
          drained.notices.map((notice) => notice.kind),
          ["webhook_expired"],
        );
      }

      assert.equal(environments.sent.length, 2);
      assert.notEqual(environments.sent[0]?.requestId, environments.sent[1]?.requestId);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("does not double-count expired webhook notices when expiry persistence fails", () =>
    Effect.gen(function* () {
      yield* addEnvironments;
      const realRepo = yield* CompanionInboxStore;
      let failOnce = true;
      const flakyRepoLayer = Layer.succeed(
        CompanionInboxStore,
        CompanionInboxStore.of({
          ...realRepo,
          expireNoticesWithSummaries: (ids, nowIso, buildSummary) => {
            if (failOnce) {
              failOnce = false;
              return Effect.fail(
                new DatabaseError({ operation: "companionInbox", reason: "query" }),
              );
            }
            return realRepo.expireNoticesWithSummaries(ids, nowIso, buildSummary);
          },
        }),
      );

      const environments = makeEnvironments();
      const scope = yield* Scope.make();
      const inbox = yield* makeCompanionInbox.pipe(
        Effect.provide(Layer.merge(environments.layer, flakyRepoLayer)),
        Scope.provide(scope),
      );
      environments.setOfflineMode("unavailable");

      for (let i = 1; i <= 2; i++) {
        yield* inbox.enqueue({
          recipient,
          source: "webhook",
          sourceId: "hook-tx",
          sourceLabel: "tx-hook",
          kind: "webhook",
          payload: {
            kind: "webhook",
            untrustedExternalData: true,
            warning: WEBHOOK_UNTRUSTED_WARNING,
            hookId: "hook-tx",
            hookName: "tx-hook",
            receivedAt: DateTime.formatIso(at(0)),
            headers: {},
            payload: { seq: i },
            truncated: false,
          },
          access: "full-access",
          requestId: `req-tx-${i}`,
          expiresAtMs: 5_000,
        });
      }

      yield* TestClock.adjust(Duration.seconds(10));
      // First tick fails inside expireNoticesWithSummaries -> no summary written, no rows expired.
      yield* inbox.tick;
      const afterFailure = yield* realRepo.listUndeliveredHeaders;
      assert.equal(afterFailure.filter((row) => row.kind === "webhook_expired").length, 0);
      assert.equal(afterFailure.filter((row) => row.kind === "webhook").length, 2);

      // Next tick succeeds -> exact count (2, never 4) is recorded in ONE summary notice.
      yield* inbox.tick;
      const drained = yield* inbox.yield(recipient, 5);
      assert.deepStrictEqual(drained.notices, [
        {
          kind: "webhook_expired",
          hookId: "hook-tx",
          hookName: "tx-hook",
          expiredCount: 2,
          message: "2 events from hook tx-hook expired undelivered",
        },
      ]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "wakes again for a new notice when the previous woken turn completed without draining yield",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        const { inbox } = yield* startInbox(environments);
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, {
            status: "completed",
            latestRunId: RunId.make("run-324"),
            latestRunCompletedAt: at(0),
          }),
        );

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

        // Recipient starts and completes its woken turn without draining gateway_yield (e.g. transient 503).
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, {
            status: "running",
            activityRunStatus: "running",
            latestRunId: RunId.make("run-324"),
            latestRunCompletedAt: at(0),
          }),
        );
        yield* pass(2);
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, {
            status: "completed",
            activityRunStatus: null,
            latestRunId: RunId.make("run-325"),
            latestRunCompletedAt: at(4_000),
          }),
        );

        // Stale woken row alone must NOT trigger an infinite re-wake loop.
        yield* pass(6);
        assert.equal(environments.sent.length, 1);

        // A brand-new notice (e.g. a followed thread asking a question) must wake the recipient again.
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t2",
          kind: "asks",
          payload: { ...makePayload("QUESTION", "run-2"), kind: "asks", runId: null },
          access: "full-access",
          requestId: "req-2",
        });
        yield* pass(2);
        assert.equal(environments.sent.length, 2);
        assert.notEqual(environments.sent[0]?.requestId, environments.sent[1]?.requestId);

        const drained = yield* inbox.yield(recipient, 5);
        assert.deepStrictEqual(followMessages(drained.notices), ["FIRST", "QUESTION"]);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "wakes again when a new notice coalesces onto a stale woken row after the woken turn ended",
    () =>
      Effect.gen(function* () {
        yield* addEnvironments;
        const environments = makeEnvironments();
        const { inbox } = yield* startInbox(environments);
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, {
            status: "completed",
            latestRunId: RunId.make("run-10"),
            latestRunCompletedAt: at(0),
          }),
        );

        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t1",
          kind: "done",
          coalesceKey: "follow",
          payload: makePayload("RUN_1", "run-1"),
          access: "full-access",
          requestId: "req-1",
        });
        yield* pass(2);
        assert.equal(environments.sent.length, 1);

        // Woken turn finishes without draining yield.
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, {
            status: "completed",
            activityRunStatus: null,
            latestRunId: RunId.make("run-11"),
            latestRunCompletedAt: at(3_000),
          }),
        );

        // Same target thread now asks a question, coalescing onto the existing undelivered row.
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t1",
          kind: "asks",
          coalesceKey: "follow",
          payload: { ...makePayload("NEED_ANSWER", "run-2"), kind: "asks", runId: null },
          access: "full-access",
          requestId: "req-2",
        });
        yield* pass(2);
        assert.equal(environments.sent.length, 2);
        assert.notEqual(environments.sent[0]?.requestId, environments.sent[1]?.requestId);

        const drained = yield* inbox.yield(recipient, 5);
        assert.deepStrictEqual(followMessages(drained.notices), ["NEED_ANSWER"]);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "wakes again for a new notice after the in-flight wake grace window expires without shell updates",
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

        // Advance past the 2-minute in-flight wake grace window with no shell update and no new notice.
        yield* TestClock.adjust(Duration.minutes(3));
        yield* pass(2);
        assert.equal(environments.sent.length, 1);

        // A new notice after the grace window wakes the thread instead of staying wedged forever.
        yield* inbox.enqueue({
          recipient,
          source: "follow",
          sourceId: "env-b|t2",
          kind: "asks",
          payload: { ...makePayload("LATER_ASK", "run-2"), kind: "asks", runId: null },
          access: "full-access",
          requestId: "req-2",
        });
        yield* pass(2);
        assert.equal(environments.sent.length, 2);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );
});
