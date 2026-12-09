import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
} from "@tarik02/t3code-client/contracts";
import { deriveThreadRuntime } from "@tarik02/t3code-client/state/thread-execution";
import { derivePendingThreadRequests } from "@tarik02/t3code-client/state/thread-requests";

import type { NoticeRequest } from "./turn.ts";

export function threadLastError(projection: OrchestrationV2ThreadProjection) {
  return deriveThreadRuntime(projection)?.lastError ?? null;
}

export function latestAssistantMessage(
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
): OrchestrationV2ConversationMessage | undefined {
  return projection.messages.findLast((message) => message.role === "assistant");
}

/** The final answer of a run: its newest complete, non-empty assistant message. */
export function runAnswer(projection: OrchestrationV2ThreadProjection, runId: string) {
  return projection.messages.findLast(
    (message) =>
      message.runId === runId &&
      message.role === "assistant" &&
      !message.streaming &&
      message.text.trim().length > 0,
  );
}

/** The open request a notice reports, as the web app reads it. */
export function noticeRequest(
  projection: Parameters<typeof derivePendingThreadRequests>[0],
  requestId: string,
): NoticeRequest | null {
  const requests = derivePendingThreadRequests(projection);
  const input = requests.userInputs.find((candidate) => candidate.requestId === requestId);
  if (input !== undefined) {
    return {
      kind: "question",
      requestId,
      questions: input.questions.map((question) => ({
        id: question.id,
        header: question.header,
        question: question.question,
        multiSelect: question.multiSelect,
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
        })),
      })),
    };
  }
  const approval = requests.approvals.find((candidate) => candidate.requestId === requestId);
  return approval === undefined
    ? null
    : {
        kind: "approval",
        requestId,
        approvalKind: approval.requestKind,
        detail: approval.detail ?? null,
      };
}
