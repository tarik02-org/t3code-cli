import { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";

export class OutputError extends Schema.TaggedError<OutputError>()("OutputError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.instanceOf(PlatformError)),
}) {}
