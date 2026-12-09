import * as Schema from "effect/Schema";

/** The gateway could not reach an environment, or the environment failed the call. */
export class CompanionEnvironmentError extends Schema.TaggedError<CompanionEnvironmentError>()(
  "CompanionEnvironmentError",
  {
    message: Schema.String,
    environmentId: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** An environment the gateway no longer reaches: `removed` from it, or turned off. */
export class CompanionUnknownEnvironmentError extends Schema.TaggedError<CompanionUnknownEnvironmentError>()(
  "CompanionUnknownEnvironmentError",
  {
    message: Schema.String,
    environmentId: Schema.String,
    removed: Schema.Boolean,
  },
) {}

export class CompanionInvalidRequestError extends Schema.TaggedError<CompanionInvalidRequestError>()(
  "CompanionInvalidRequestError",
  { message: Schema.String },
) {}

export class CompanionSendError extends Schema.TaggedError<CompanionSendError>()(
  "CompanionSendError",
  {
    message: Schema.String,
    /** T3 Code answered and said no, so the message did not arrive; otherwise it may have. */
    refused: Schema.Boolean,
  },
) {}
