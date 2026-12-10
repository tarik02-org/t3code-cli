import * as DateTime from "effect/DateTime";

import type { NoticePayload } from "./turn.ts";

/** How long a `yield` waits when the caller names no timeout. */
export const defaultYieldSeconds = 240;
/**
 * The longest a `yield` waits. Clients give up on a tool call that stays silent for five
 * minutes; past this the caller ends its turn and is woken by a queued message instead.
 */
export const maxYieldSeconds = 270;

/** A message that reached the caller's thread while it waited, from the user or another agent. */
export interface CallerMessage {
  readonly from: string;
  readonly text: string;
}

export interface YieldResult {
  /** The notices of followed threads, one per thread. */
  readonly notices: ReadonlyArray<NoticePayload>;
  readonly messages: ReadonlyArray<CallerMessage>;
  /** Nothing arrived in time: end the turn, and a queued message wakes the caller later. */
  readonly timedOut: boolean;
}

export const emptyYield = (timedOut: boolean): YieldResult => ({
  notices: [],
  messages: [],
  timedOut,
});

/** How long a `yield` waits: what the caller asked, kept below what its client tolerates. */
export const yieldSeconds = (asked: number | undefined) =>
  asked === undefined || !(asked > 0) ? defaultYieldSeconds : Math.min(asked, maxYieldSeconds);

/**
 * The only message the companion queues: it says notices wait, and carries none of them, so a
 * notice is told once, by the `yield` that returns it.
 */
export const wakeMessage =
  "T3 Code Gateway: something arrived; call `gateway_yield` with this thread as `followerThreadId` to receive it.";

const companionText = (text: string) => text === wakeMessage;

/**
 * Messages that reached the caller's thread since it began to wait: what was queued or steered
 * into it while its tool call blocked. The companion's own notices are not news.
 */
export function callerMessages(
  messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly createdBy?: string | undefined;
    readonly createdAt: DateTime.Utc;
  }>,
  sinceMs: number,
): Array<CallerMessage> {
  return messages
    .filter(
      (message) =>
        message.role === "user" &&
        DateTime.toEpochMillis(message.createdAt) > sinceMs &&
        !companionText(message.text),
    )
    .map((message) => ({ from: message.createdBy ?? "user", text: message.text }));
}

/**
 * Where a follower's batch goes: into its waiting `yield`; else a queued wake message, once the
 * follower is between turns and no earlier wake is still unanswered.
 */
export function deliveryRoute(follower: {
  readonly yielding: boolean;
  readonly inTurn: boolean;
  readonly coolingDown: boolean;
}): "yield" | "send" | "hold" {
  if (follower.yielding) {
    // Inside `yield` the follower's turn runs on; that is the point.
    return "yield";
  }
  return follower.inTurn || follower.coolingDown ? "hold" : "send";
}
