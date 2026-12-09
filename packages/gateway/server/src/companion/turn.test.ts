import "vite-plus/test/config";

import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import { type OrchestrationV2ThreadShell, RunId } from "@tarik02/t3code-client/contracts";
import * as DateTime from "effect/DateTime";

import {
  batchRequestId,
  dueNotice,
  inTurn,
  type FollowMemory,
  initialMemory,
  awaitsUserReply,
  buildNotice,
  nextStep,
  noticeRequestId,
  noticeTextLength,
  observeProjection,
  observeThread,
  rememberNotice,
  settleMs,
} from "./turn.ts";

type Shell = OrchestrationV2ThreadShell;

const at = (ms: number) => DateTime.makeUnsafe(ms);
const endedAt = 1_000_000;
const later = endedAt + settleMs;

/** A thread whose run `run-1` completed at `endedAt` and left nothing pending. */
const shell = (overrides: Partial<Shell> = {}): Shell =>
  fromPartial<Shell>({
    id: "thread-a",
    status: "completed",
    latestRunId: "run-1",
    latestRunRequestedAt: at(endedAt - 10),
    latestRunStartedAt: at(endedAt - 5),
    latestRunCompletedAt: at(endedAt),
    activeRunId: null,
    activityRunStatus: null,
    blockedOnThreadWait: false,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestUserMessageAt: at(endedAt - 10),
    archivedAt: null,
    deletedAt: null,
    updatedAt: at(endedAt),
    ...overrides,
  });

const fresh: FollowMemory = { lastRunId: null, lastRequestId: null };

const request = (id: string) =>
  fromPartial<NonNullable<Shell["pendingRuntimeRequest"]>>({
    id,
    kind: "user_input",
    createdAt: at(endedAt),
  });

describe("observeThread", () => {
  it("sees a completed run as ended once it settles", () => {
    assert.deepStrictEqual(observeThread(shell(), endedAt + 1), {
      kind: "ended",
      runId: "run-1",
      status: "completed",
      settled: false,
    });
    assert.deepStrictEqual(observeThread(shell(), later), {
      kind: "ended",
      runId: "run-1",
      status: "completed",
      settled: true,
    });
  });

  it("sees a pending question or approval as asking, even mid-run", () => {
    assert.deepStrictEqual(
      observeThread(shell({ status: "running", pendingRuntimeRequest: request("req-1") }), later),
      { kind: "asks", requestId: "req-1" },
    );
  });

  it("sees an active run, a queued message and an awaited subagent as busy", () => {
    assert.equal(observeThread(shell({ status: "running" }), later).kind, "busy");
    assert.equal(observeThread(shell({ activityRunStatus: "starting" }), later).kind, "busy");
    assert.equal(
      observeThread(shell({ latestUserMessageAt: at(endedAt + 1) }), later).kind,
      "busy",
    );
    assert.equal(
      observeThread(
        shell({
          pendingBackgroundTasks: [
            fromPartial({ taskId: "task-1", kind: "subagent", childThreadId: "child" }),
          ],
        }),
        later,
      ).kind,
      "busy",
    );
  });

  it("does not wait on PR watches or work left running unawaited", () => {
    const pendingBackgroundTasks = [
      fromPartial<NonNullable<Shell["pendingBackgroundTasks"]>[number]>({
        taskId: "pull-request-watch:1",
        kind: "monitor",
        awaited: true,
      }),
      fromPartial<NonNullable<Shell["pendingBackgroundTasks"]>[number]>({
        taskId: "dev-server",
        kind: "command",
      }),
    ];
    assert.equal(observeThread(shell({ pendingBackgroundTasks }), later).kind, "ended");
  });

  it("sees an archived thread as gone and one that never ran as idle", () => {
    assert.equal(observeThread(shell({ archivedAt: at(later) }), later).kind, "gone");
    assert.equal(
      observeThread(
        shell({
          status: "idle",
          latestRunId: null,
          latestRunCompletedAt: null,
          latestUserMessageAt: null,
        }),
        later,
      ).kind,
      "idle",
    );
  });
});

describe("dueNotice", () => {
  it("owes a notice for a turn that ended, with its outcome", () => {
    assert.deepStrictEqual(dueNotice(fresh, observeThread(shell(), later)), {
      key: { field: "run", id: "run-1", status: "completed" },
    });
    assert.deepStrictEqual(
      dueNotice(fresh, observeThread(shell({ status: "failed" }), later))?.key,
      { field: "run", id: "run-1", status: "failed" },
    );
  });

  it("owes a notice for a pending request", () => {
    assert.deepStrictEqual(
      dueNotice(fresh, observeThread(shell({ pendingRuntimeRequest: request("req-1") }), later)),
      { key: { field: "request", id: "req-1" } },
    );
  });

  it("owes nothing for an unsettled, busy or idle thread", () => {
    assert.isNull(dueNotice(fresh, observeThread(shell(), endedAt + 1)));
    assert.isNull(dueNotice(fresh, observeThread(shell({ status: "running" }), later)));
    assert.isNull(dueNotice(fresh, { kind: "idle" }));
    assert.isNull(dueNotice(fresh, { kind: "gone" }));
  });

  it("tells each turn end and each request once", () => {
    const ended = observeThread(shell(), later);
    const notice = dueNotice(fresh, ended)!;
    const told = rememberNotice(fresh, notice);
    assert.isNull(dueNotice(told, ended));

    const asks = observeThread(shell({ pendingRuntimeRequest: request("req-1") }), later);
    const afterAsk = rememberNotice(told, dueNotice(told, asks)!);
    assert.isNull(dueNotice(afterAsk, asks));

    // The next turn is news again.
    const next = observeThread(shell({ latestRunId: RunId.make("run-2") }), later);
    assert.equal(dueNotice(afterAsk, next)?.key.id, "run-2");
  });

  it("does not report what was already true when the follow began", () => {
    const ended = observeThread(shell(), later);
    assert.isNull(dueNotice(initialMemory(ended), ended));
    const asks = observeThread(shell({ pendingRuntimeRequest: request("req-1") }), later);
    assert.isNull(dueNotice(initialMemory(asks), asks));
    assert.deepStrictEqual(initialMemory({ kind: "busy" }), fresh);
  });
});

describe("noticeRequestId", () => {
  it("is the same for the same delivery and differs between turns and followers", () => {
    const notice = { key: { field: "run", id: "run-1", status: "completed" } } as const;
    const id = noticeRequestId({ threadId: "f" }, { threadId: "t" }, notice);
    assert.isAtMost(
      noticeRequestId({ threadId: "f".repeat(200) }, { threadId: "t".repeat(200) }, notice).length,
      256,
    );
    assert.equal(id, noticeRequestId({ threadId: "f" }, { threadId: "t" }, notice));
    assert.notEqual(id, noticeRequestId({ threadId: "g" }, { threadId: "t" }, notice));
    assert.notEqual(
      id,
      noticeRequestId(
        { threadId: "f" },
        { threadId: "t" },
        {
          ...notice,
          key: { ...notice.key, id: "run-2" },
        },
      ),
    );
  });
});

describe("observeProjection", () => {
  type Projection = Parameters<typeof observeProjection>[0];
  const projection = (overrides: Partial<Projection> = {}): Projection =>
    fromPartial<Projection>({
      thread: fromPartial({ archivedAt: null, deletedAt: null }),
      runs: [
        fromPartial({ id: RunId.make("run-1"), status: "completed", startedAt: at(endedAt) }),
        // Queued, then cancelled before it started.
        fromPartial({ id: RunId.make("run-2"), status: "cancelled", startedAt: null }),
      ],
      runtimeRequests: [],
      ...overrides,
    });

  it("reports the last run that ran as a settled turn end", () => {
    assert.deepStrictEqual(observeProjection(projection()), {
      kind: "ended",
      runId: "run-1",
      status: "completed",
      settled: true,
    });
  });

  it("reports a pending request, an active run and an archived thread", () => {
    assert.deepStrictEqual(
      observeProjection(
        projection({
          runtimeRequests: [fromPartial({ id: "req-1", status: "pending" })],
        }),
      ),
      { kind: "asks", requestId: "req-1" },
    );
    assert.equal(
      observeProjection(projection({ runs: [fromPartial({ status: "running" })] })).kind,
      "busy",
    );
    assert.equal(
      observeProjection(projection({ thread: fromPartial({ archivedAt: at(1), deletedAt: null }) }))
        .kind,
      "gone",
    );
  });
});

const runNotice = (status: string) => ({ key: { field: "run", id: "run-2", status } }) as const;
const askNotice = { key: { field: "request", id: "req-1" } } as const;

const target = {
  threadId: "thread-a",
  environment: "local",
  environmentId: "env-1",
  link: "<t3-thread://v2/env-1/thread-a>",
  title: "Thread A",
  answer: undefined,
  lastMessage: "the previous turn's answer",
  error: null,
  request: null,
};

const question = {
  kind: "question",
  requestId: "req-1",
  questions: [
    {
      id: "color",
      header: "Color",
      question: "Red or Blue?",
      multiSelect: false,
      options: [
        { label: "Red", description: "warm" },
        { label: "Blue", description: "cool" },
      ],
    },
  ],
} as const;

describe("buildNotice", () => {
  it("reports a turn's own answer with the thread and run", () => {
    assert.deepStrictEqual(
      buildNotice(runNotice("completed"), { ...target, answer: "  all green\n" }, "delivery"),
      {
        kind: "done",
        thread: {
          threadId: "thread-a",
          environment: "local",
          environmentId: "env-1",
          link: "<t3-thread://v2/env-1/thread-a>",
          title: "Thread A",
        },
        runId: "run-2",
        message: "all green",
        error: null,
        request: null,
        next: nextStep("done", null),
      },
    );
  });

  it("skips a completed turn without its own answer instead of repeating the previous one", () => {
    assert.isNull(buildNotice(runNotice("completed"), target, "delivery"));
    assert.equal(
      buildNotice(runNotice("completed"), target, "status")?.message,
      "the previous turn's answer",
    );
    const interrupted = buildNotice(runNotice("interrupted"), target, "delivery");
    assert.equal(interrupted?.kind, "interrupted");
    assert.isNull(interrupted?.message);
  });

  it("carries a failure's error", () => {
    const failed = buildNotice(runNotice("failed"), { ...target, error: "boom" }, "delivery");
    assert.equal(failed?.kind, "failed");
    assert.equal(failed?.error, "boom");
  });

  it("carries the open question and says to answer it through its request", () => {
    const asks = buildNotice(askNotice, { ...target, request: question }, "delivery");
    assert.equal(asks?.kind, "asks");
    assert.isNull(asks?.runId);
    assert.deepStrictEqual(asks?.request, question);
    assert.include(asks?.next, "t3_pending_request");
    assert.include(asks?.next, "Do not answer with t3_thread_send");
  });

  it("says an approval needs the user", () => {
    const approval = {
      kind: "approval",
      requestId: "req-2",
      approvalKind: "command",
      detail: "rm -rf build",
    } as const;
    assert.include(
      buildNotice(askNotice, { ...target, request: approval }, "delivery")?.next,
      "only the user can grant",
    );
  });

  it("cuts a long message", () => {
    const message = buildNotice(
      runNotice("completed"),
      { ...target, answer: "x".repeat(noticeTextLength + 100) },
      "delivery",
    )?.message;
    assert.isTrue(message?.endsWith("[cut; read the thread for the rest]"));
  });
});

describe("batching", () => {
  it("holds notices while the follower is in a turn, not while it only awaits a subagent", () => {
    assert.isTrue(inTurn(shell({ status: "running" }), later));
    assert.isTrue(inTurn(shell({ activityRunStatus: "starting" }), later));
    assert.isTrue(inTurn(shell({ pendingRuntimeRequest: request("req-1") }), later));
    // Its own queued message, or ours, that no run has picked up yet.
    assert.isTrue(inTurn(shell({ latestUserMessageAt: at(endedAt + 1) }), later));
    assert.isFalse(inTurn(shell(), later));
    assert.isFalse(
      inTurn(
        shell({
          pendingBackgroundTasks: [
            fromPartial({ taskId: "task-1", kind: "subagent", childThreadId: "child" }),
          ],
        }),
        later,
      ),
    );
  });

  it("names a batch by its notices, in any order, and a batch of one by its notice", () => {
    assert.equal(batchRequestId(["x"]), "x");
    assert.equal(batchRequestId(["x", "y"]), batchRequestId(["y", "x"]));
    assert.notEqual(batchRequestId(["x", "y"]), batchRequestId(["x", "z"]));
    assert.isAtMost(batchRequestId(["x", "y"]).length, 256);
  });
});

describe("awaitsUserReply", () => {
  it("sees a thread that ended its turn asking the user", () => {
    assert.isTrue(
      awaitsUserReply([
        { role: "user", text: "check the logs" },
        { role: "assistant", text: "Found two causes.\n\nShould I fix both, or only the crash?" },
      ]),
    );
  });

  it("does not wait once the user answered, or on a statement, or on a URL's query", () => {
    assert.isFalse(
      awaitsUserReply([
        { role: "assistant", text: "Fix both?" },
        { role: "user", text: "yes" },
      ]),
    );
    assert.isFalse(awaitsUserReply([{ role: "assistant", text: "Is it slow?\n\nIt was. Fixed." }]));
    assert.isFalse(
      awaitsUserReply([{ role: "assistant", text: "Done: https://example.com/pr?tab=checks" }]),
    );
    assert.isFalse(awaitsUserReply([]));
  });
});
