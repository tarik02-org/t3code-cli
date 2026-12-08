import * as Schema from "effect/Schema";

import type { DomainError } from "@tarik02/t3code-client/domain";
import type { OrchestrationError } from "@tarik02/t3code-client/orchestration";

export class QueuedRunError extends Schema.TaggedError<QueuedRunError>()("QueuedRunError", {
  message: Schema.String,
  threadId: Schema.String,
  runId: Schema.String,
}) {}

export class TerminalLookupError extends Schema.TaggedError<TerminalLookupError>()(
  "TerminalLookupError",
  {
    message: Schema.String,
    threadId: Schema.String,
    terminalId: Schema.String,
  },
) {}

export class ProjectActionLookupError extends Schema.TaggedError<ProjectActionLookupError>()(
  "ProjectActionLookupError",
  {
    message: Schema.String,
    projectId: Schema.String,
    selector: Schema.String,
  },
) {}

export class ProjectActionValidationError extends Schema.TaggedError<ProjectActionValidationError>()(
  "ProjectActionValidationError",
  {
    message: Schema.String,
    projectId: Schema.String,
  },
) {}

export type ApplicationError =
  | DomainError
  | OrchestrationError
  | QueuedRunError
  | TerminalLookupError
  | ProjectActionLookupError
  | ProjectActionValidationError;
