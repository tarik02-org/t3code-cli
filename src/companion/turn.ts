import { createHash } from "node:crypto";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/**
 * How long a run must have ended before it counts. The server starts the run for a queued
 * message, or for a finished awaited subagent, moments after the previous one ends.
 */
export const settleMs = 5_000;
/** The most of a thread's message a notice carries. */
export const noticeTextLength = 4_000;

// Mirrors the server's grace for a sent message that no run has adopted yet.
const queuedTurnStartGraceMs = 2 * 60_000;

const activeStatuses: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const millis = (value: DateTime.Utc | null | undefined) =>
  value === null || value === undefined ? null : DateTime.toEpochMillis(value);

/** A sent message no run has picked up yet. */
function hasQueuedTurnStart(shell: OrchestrationV2ThreadShell, nowMs: number): boolean {
  const messageAtMs = millis(shell.latestUserMessageAt);
  if (messageAtMs === null || Math.abs(nowMs - messageAtMs) > queuedTurnStartGraceMs) {
    return false;
  }
  if (shell.latestRunId === null) {
    return true;
  }
  return [shell.latestRunRequestedAt, shell.latestRunStartedAt, shell.latestRunCompletedAt]
    .map(millis)
    .every((value) => value === null || value < messageAtMs);
}

/**
 * Work the thread resumes on by itself: a subagent, whose result starts its next run, or a task
 * the agent marked as awaited. PR watches are listed as tasks too but wait on people, not on it.
 */
const awaitsOwnWork = (shell: OrchestrationV2ThreadShell) =>
  (shell.pendingBackgroundTasks ?? []).some(
    (task) =>
      !task.taskId.startsWith("pull-request-watch:") &&
      (task.awaited === true || task.kind === "subagent"),
  );

const isBusy = (shell: OrchestrationV2ThreadShell, nowMs: number) =>
  (shell.activityRunStatus !== null && shell.activityRunStatus !== undefined) ||
  activeStatuses.has(shell.status) ||
  shell.blockedOnThreadWait === true ||
  hasQueuedTurnStart(shell, nowMs) ||
  awaitsOwnWork(shell);

export type ThreadObservation =
  | { readonly kind: "gone" }
  /** Working, about to work, or resuming by itself. */
  | { readonly kind: "busy" }
  /** Never ran. */
  | { readonly kind: "idle" }
  | { readonly kind: "asks"; readonly requestId: string }
  | {
      readonly kind: "ended";
      readonly runId: string;
      readonly status: string;
      /** Ended at least {@link settleMs} ago. */
      readonly settled: boolean;
    };

export function observeThread(shell: OrchestrationV2ThreadShell, nowMs: number): ThreadObservation {
  if (shell.archivedAt !== null || shell.deletedAt !== null) {
    return { kind: "gone" };
  }
  if (shell.pendingRuntimeRequest !== null) {
    return { kind: "asks", requestId: shell.pendingRuntimeRequest.id };
  }
  if (isBusy(shell, nowMs)) {
    return { kind: "busy" };
  }
  if (shell.latestRunId === null) {
    return { kind: "idle" };
  }
  const endedMs = millis(shell.latestRunCompletedAt) ?? DateTime.toEpochMillis(shell.updatedAt);
  return {
    kind: "ended",
    runId: shell.latestRunId,
    status: shell.status,
    settled: nowMs - endedMs >= settleMs,
  };
}

/**
 * For a thread the shell snapshot leaves out: the server lists only its newest settled threads,
 * and a settled thread has long been at rest, so its last run counts as settled.
 */
export function observeProjection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
): ThreadObservation {
  if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
    return { kind: "gone" };
  }
  const request = projection.runtimeRequests.findLast(
    (candidate) => candidate.status === "pending",
  );
  if (request !== undefined) {
    return { kind: "asks", requestId: request.id };
  }
  if (projection.runs.some((run) => activeStatuses.has(run.status))) {
    return { kind: "busy" };
  }
  // A queued run that was cancelled before it started is not the turn that ran.
  const run = projection.runs.findLast((candidate) => candidate.startedAt !== null);
  return run === undefined
    ? { kind: "idle" }
    : { kind: "ended", runId: run.id, status: run.status, settled: true };
}

/** What a follow already told its follower about, so each turn end is told once. */
export interface FollowMemory {
  readonly lastRunId: string | null;
  readonly lastRequestId: string | null;
}

export type NoticeTag = "DONE" | "FAILED" | "ASKS";

export interface Notice {
  readonly tag: NoticeTag;
  /** The run or request it reports. */
  readonly key:
    | { readonly field: "run"; readonly id: string; readonly status: string }
    | {
        readonly field: "request";
        readonly id: string;
      };
}

/** The notice a follow owes for what its thread shows now, if any. */
export function dueNotice(memory: FollowMemory, observation: ThreadObservation): Notice | null {
  if (observation.kind === "asks") {
    return memory.lastRequestId === observation.requestId
      ? null
      : { tag: "ASKS", key: { field: "request", id: observation.requestId } };
  }
  if (observation.kind !== "ended" || !observation.settled) {
    return null;
  }
  if (memory.lastRunId === observation.runId) {
    return null;
  }
  return {
    tag: observation.status === "failed" ? "FAILED" : "DONE",
    key: { field: "run", id: observation.runId, status: observation.status },
  };
}

/** The memory after `notice` is delivered. */
export const rememberNotice = (memory: FollowMemory, notice: Notice): FollowMemory =>
  notice.key.field === "run"
    ? { ...memory, lastRunId: notice.key.id }
    : { ...memory, lastRequestId: notice.key.id };

/**
 * What a new follow treats as already known: the turn that ended or the question that is open
 * when it starts. The follow call reports those itself.
 */
export function initialMemory(observation: ThreadObservation): FollowMemory {
  return {
    lastRunId: observation.kind === "ended" ? observation.runId : null,
    lastRequestId: observation.kind === "asks" ? observation.requestId : null,
  };
}

const trimText = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length <= noticeTextLength
    ? trimmed
    : `${trimmed.slice(0, noticeTextLength).trimEnd()}… [cut; read the thread for the rest]`;
};

/**
 * What a notice says. A turn's own answer only: a turn that ends without one, such as a wake
 * the agent answered with silence, would otherwise repeat the previous turn's message, so a
 * completed one is not delivered at all. `status` mode, for a follow's first reply, falls back
 * to the thread's latest message to say where it stands.
 */
export function noticeBody(
  notice: Notice,
  thread: {
    readonly answer: string | undefined;
    readonly lastMessage: string | undefined;
    readonly question: string | null;
    readonly error: string | null;
  },
  mode: "delivery" | "status",
): string | null {
  if (notice.key.field === "request") {
    return thread.question ?? thread.lastMessage ?? "";
  }
  const answer = thread.answer ?? (mode === "status" ? thread.lastMessage : undefined);
  if (notice.tag === "FAILED") {
    return [thread.error, answer]
      .filter((part) => part !== null && part !== undefined)
      .join("\n\n");
  }
  if (answer === undefined) {
    return notice.key.status === "completed" || notice.key.status === "idle" ? null : "";
  }
  return answer;
}

/** Run outcomes other than completed and failed, which a DONE names. */
const statusNote = (notice: Notice) =>
  notice.key.field === "run" &&
  notice.key.status !== "completed" &&
  notice.key.status !== "failed" &&
  notice.key.status !== "idle"
    ? ` (${notice.key.status})`
    : "";

export function formatNotice(notice: Notice, link: string, body: string): string {
  const text = trimText(body);
  return `${notice.tag} ${link}${statusNote(notice)}:${text.length === 0 ? " (no message)" : ` ${text}`}`;
}

/**
 * Names a delivery for the server, which adds one message per name however often it is sent:
 * per MCP session for an agent send, and for good for a dispatched command id.
 */
export const noticeRequestId = (
  follower: { readonly threadId: string },
  target: { readonly threadId: string },
  notice: Notice,
) => {
  // Hashed: request ids run long, and the server takes at most 256 characters.
  const digest = createHash("sha256")
    .update([follower.threadId, target.threadId, notice.key.field, notice.key.id].join("\n"))
    .digest("hex");
  return `t3cli-companion:${digest}`;
};

/** The notice for what the thread shows now, settled or not: what a new follow reports itself. */
export const currentNotice = (observation: ThreadObservation): Notice | null =>
  dueNotice(
    { lastRunId: null, lastRequestId: null },
    observation.kind === "ended" ? { ...observation, settled: true } : observation,
  );

/**
 * How long a follower's first due notice waits for others, so turns that end close together
 * arrive as one message.
 */
export const batchWindowMs = 3_000;

/**
 * Whether a follower is in a turn or about to start one, so a notice sent now would queue as a
 * separate turn behind it; it is held and joins the next batch instead. Awaited subagents do not
 * count: a coordinator with delegates out is between turns and must still be told.
 */
export const inTurn = (shell: OrchestrationV2ThreadShell, nowMs: number) =>
  (shell.activityRunStatus !== null && shell.activityRunStatus !== undefined) ||
  activeStatuses.has(shell.status) ||
  shell.pendingRuntimeRequest !== null ||
  hasQueuedTurnStart(shell, nowMs);

/** One message for every notice a follower is owed, a block per thread. */
export const combineNotices = (blocks: ReadonlyArray<string>) => blocks.join("\n\n");

/** The follower's messages that carry a notice's block, alone or in a batch. */
export const copiesOf = (
  block: string,
  messages: ReadonlyArray<{ readonly id: string; readonly text: string }>,
) => messages.filter((message) => message.text.includes(block)).map((message) => message.id);

/**
 * Whether an attempt cut short still delivered a notice: a message carries its block that the
 * follower lacked when the attempt began. Two turns can end with the same text, and a copy from
 * before the attempt is the earlier turn's.
 */
export const deliveredBefore = (copies: ReadonlyArray<string>, earlier: ReadonlyArray<string>) =>
  copies.some((id) => !earlier.includes(id));

/** Names a batch for the server; a batch of one keeps its notice's name. */
export const batchRequestId = (requestIds: ReadonlyArray<string>) => {
  if (requestIds.length === 1 && requestIds[0] !== undefined) {
    return requestIds[0];
  }
  const digest = createHash("sha256").update(requestIds.toSorted().join("\n")).digest("hex");
  return `t3cli-companion:${digest}`;
};
