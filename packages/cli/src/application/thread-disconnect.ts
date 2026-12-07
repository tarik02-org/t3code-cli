import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { canDetachThreadProviderSession } from "@t3tools/client-runtime/state/thread-workflows";

import { liveRun } from "@t3code-tools/client/domain/thread-lifecycle.ts";

/** The message T3 Code's Resume sends to continue an interrupted run. */
export const continueMessage = "Continue where you left off.";

export type DisconnectPlan =
  /** No live agent session to drop; the next turn already starts a fresh one. */
  | { readonly kind: "nothing" }
  | {
      readonly kind: "detach";
      /** Every provider session of the thread, as the web app's action detaches them. */
      readonly providerSessionIds: ReadonlyArray<string>;
      /**
       * How `--continue` resumes the thread. A run in flight dies with its session, so the
       * follow-up is queued behind it before the detach: the caller may be that run, and its
       * process may not outlive the detach. Without a run, it starts after the detach and
       * continues the last run when that was interrupted, as Resume does.
       */
      readonly follow:
        | { readonly kind: "queue" }
        | { readonly kind: "start"; readonly continuationOfRunId: string | undefined };
    };

export function planDisconnect(projection: OrchestrationV2ThreadProjection): DisconnectPlan {
  if (!canDetachThreadProviderSession(projection)) {
    return { kind: "nothing" };
  }
  const providerSessionIds = projection.providerSessions.map((session) => session.id as string);
  if (liveRun(projection) !== undefined) {
    return { kind: "detach", providerSessionIds, follow: { kind: "queue" } };
  }
  const lastRun = projection.runs.findLast((run) => run.startedAt !== null);
  return {
    kind: "detach",
    providerSessionIds,
    follow: {
      kind: "start",
      continuationOfRunId: lastRun?.status === "interrupted" ? lastRun.id : undefined,
    },
  };
}
