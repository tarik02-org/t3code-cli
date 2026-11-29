import * as Schema from "effect/Schema";

export class CompanionStoreError extends Schema.TaggedError<CompanionStoreError>()(
  "CompanionStoreError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class CompanionUnknownEnvironmentError extends Schema.TaggedError<CompanionUnknownEnvironmentError>()(
  "CompanionUnknownEnvironmentError",
  {
    message: Schema.String,
    environment: Schema.String,
  },
) {}

export class CompanionInvalidRequestError extends Schema.TaggedError<CompanionInvalidRequestError>()(
  "CompanionInvalidRequestError",
  {
    message: Schema.String,
  },
) {}

/** What MCP callers see when a tool fails; the cause is logged by the daemon. */
export class CompanionToolError extends Schema.TaggedError<CompanionToolError>()(
  "CompanionToolError",
  {
    message: Schema.String,
    tool: Schema.String,
  },
) {}

export class CompanionAgentSendError extends Schema.TaggedError<CompanionAgentSendError>()(
  "CompanionAgentSendError",
  {
    message: Schema.String,
    operation: Schema.String,
    /** T3 Code answered and said no, so the message did not arrive; otherwise it may have. */
    refused: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {}
