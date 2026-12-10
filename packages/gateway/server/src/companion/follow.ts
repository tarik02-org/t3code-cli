import type { McpAccess } from "@t3code-gateway/contracts/schemas";

import type { InboxWakeMode } from "../db/schema.ts";

/** A thread on one of the gateway's environments, by the environment's id. */
export interface ThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
}

/** One thread following another: the follower is told when the target's turn ends. */
export interface Follow {
  readonly follower: ThreadRef;
  readonly target: ThreadRef;
  /** The relay access the follow was made with; the follower is woken at it. */
  readonly access: McpAccess;
  /** Whether wakes queue after an active turn or steer into it. */
  readonly wakeMode: InboxWakeMode;
  readonly followedAt: string;
  readonly lastRunId: string | null;
  readonly lastRequestId: string | null;
}

export const threadRefKey = (ref: ThreadRef) => `${ref.environmentId}|${ref.threadId}`;

export const followKey = (follow: Pick<Follow, "follower" | "target">) =>
  `${threadRefKey(follow.follower)}>${threadRefKey(follow.target)}`;
