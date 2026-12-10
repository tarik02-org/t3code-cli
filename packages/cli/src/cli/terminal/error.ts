import * as Schema from "effect/Schema";

export class TerminalIoError extends Schema.TaggedError<TerminalIoError>()("TerminalIoError", {
  message: Schema.String,
}) {}

export class TerminalCliError extends Schema.TaggedError<TerminalCliError>()("TerminalCliError", {
  message: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  terminalId: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(TerminalIoError),
}) {}
