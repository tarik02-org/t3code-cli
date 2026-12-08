import * as Schema from "effect/Schema";

export class ProjectLookupError extends Schema.TaggedError<ProjectLookupError>()(
  "ProjectLookupError",
  {
    message: Schema.String,
    ref: Schema.String,
  },
) {}

export class ModelSelectionError extends Schema.TaggedError<ModelSelectionError>()(
  "ModelSelectionError",
  {
    message: Schema.String,
  },
) {}

export class ThreadEventError extends Schema.TaggedError<ThreadEventError>()("ThreadEventError", {
  message: Schema.String,
}) {}

export class ThreadSessionError extends Schema.TaggedError<ThreadSessionError>()(
  "ThreadSessionError",
  {
    message: Schema.String,
    threadId: Schema.String,
  },
) {}

export class ThreadLookupError extends Schema.TaggedError<ThreadLookupError>()(
  "ThreadLookupError",
  {
    message: Schema.String,
    threadId: Schema.String,
  },
) {}

export class ThreadWorktreeError extends Schema.TaggedError<ThreadWorktreeError>()(
  "ThreadWorktreeError",
  {
    message: Schema.String,
    threadId: Schema.String,
  },
) {}

export type DomainError =
  | ProjectLookupError
  | ModelSelectionError
  | ThreadEventError
  | ThreadSessionError
  | ThreadLookupError
  | ThreadWorktreeError;
