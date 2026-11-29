import "vite-plus/test/config";

import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import { type OrchestrationV2ThreadShell, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  batchRequestId,
  combineNotices,
  copiesOf,
  deliveredBefore,
  dueNotice,
  inTurn,
  type FollowMemory,
  formatNotice,
  initialMemory,
  noticeBody,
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
  it("maps a completed run to DONE and a failed one to FAILED", () => {
    assert.deepStrictEqual(dueNotice(fresh, observeThread(shell(), later)), {
      tag: "DONE",
      key: { field: "run", id: "run-1", status: "completed" },
    });
    assert.equal(
      dueNotice(fresh, observeThread(shell({ status: "failed" }), later))?.tag,
      "FAILED",
    );
  });

  it("maps an interrupted run to DONE that names the interruption", () => {
    const notice = dueNotice(fresh, observeThread(shell({ status: "interrupted" }), later));
    assert.isNotNull(notice);
    assert.equal(formatNotice(notice, "<link>", "stopped"), "DONE <link> (interrupted): stopped");
  });

  it("maps a pending request to ASKS", () => {
    assert.deepStrictEqual(
      dueNotice(fresh, observeThread(shell({ pendingRuntimeRequest: request("req-1") }), later)),
      { tag: "ASKS", key: { field: "request", id: "req-1" } },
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

describe("formatNotice", () => {
  const done = { tag: "DONE", key: { field: "run", id: "run-1", status: "completed" } } as const;

  it("puts the tag, the link and the trimmed message on one line", () => {
    assert.equal(formatNotice(done, "<link>", "  all green\n"), "DONE <link>: all green");
    assert.equal(formatNotice(done, "<link>", ""), "DONE <link>: (no message)");
  });

  it("cuts a long message", () => {
    const text = formatNotice(done, "<link>", "x".repeat(noticeTextLength + 100));
    assert.isTrue(text.endsWith("[cut; read the thread for the rest]"));
    assert.isBelow(text.length, noticeTextLength + 100);
  });
});

describe("noticeRequestId", () => {
  it("is the same for the same delivery and differs between turns and followers", () => {
    const notice = {
      tag: "DONE",
      key: { field: "run", id: "run-1", status: "completed" },
    } as const;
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

const runNotice = (status: string, tag: "DONE" | "FAILED" = "DONE") =>
  ({ tag, key: { field: "run", id: "run-2", status } }) as const;

describe("noticeBody", () => {
  const thread = {
    answer: undefined,
    lastMessage: "the previous turn's answer",
    question: null,
    error: null,
  };

  it("uses the turn's own answer", () => {
    assert.equal(
      noticeBody(runNotice("completed"), { ...thread, answer: "new" }, "delivery"),
      "new",
    );
  });

  it("skips a completed turn without its own answer instead of repeating the previous one", () => {
    assert.isNull(noticeBody(runNotice("completed"), thread, "delivery"));
    assert.equal(noticeBody(runNotice("interrupted"), thread, "delivery"), "");
    assert.equal(
      noticeBody(runNotice("completed"), thread, "status"),
      "the previous turn's answer",
    );
  });

  it("leads a failure with its error", () => {
    assert.equal(
      noticeBody(
        runNotice("failed", "FAILED"),
        { ...thread, error: "boom", answer: "partial" },
        "delivery",
      ),
      "boom\n\npartial",
    );
    assert.equal(
      noticeBody(runNotice("failed", "FAILED"), { ...thread, error: "boom" }, "delivery"),
      "boom",
    );
  });

  it("asks with the question, else the last message", () => {
    const ask = { tag: "ASKS", key: { field: "request", id: "req-1" } } as const;
    assert.equal(
      noticeBody(ask, { ...thread, question: "Red or Blue?" }, "delivery"),
      "Red or Blue?",
    );
    assert.equal(noticeBody(ask, thread, "delivery"), "the previous turn's answer");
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

  it("puts each thread's notice in its own block of one message", () => {
    assert.equal(
      combineNotices(["DONE <a>: one", "ASKS <b>: Red or Blue?"]),
      "DONE <a>: one\n\nASKS <b>: Red or Blue?",
    );
  });

  it("finds a notice delivered alone or in a batch only in messages newer than the attempt", () => {
    const block = "DONE <a>: same text";
    const messages = [
      { id: "m1", text: block },
      { id: "m2", text: "unrelated" },
      { id: "m3", text: `ASKS <b>: q\n\n${block}` },
    ];
    const copies = copiesOf(block, messages);
    assert.deepStrictEqual(copies, ["m1", "m3"]);
    // m1 was there when the attempt began: an earlier turn with the same text.
    assert.isTrue(deliveredBefore(copies, ["m1"]));
    assert.isFalse(deliveredBefore(["m1"], ["m1"]));
  });

  it("names a batch by its notices, in any order, and a batch of one by its notice", () => {
    assert.equal(batchRequestId(["x"]), "x");
    assert.equal(batchRequestId(["x", "y"]), batchRequestId(["y", "x"]));
    assert.notEqual(batchRequestId(["x", "y"]), batchRequestId(["x", "z"]));
    assert.isAtMost(batchRequestId(["x", "y"]).length, 256);
  });
});
