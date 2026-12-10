import { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";

export class InputError extends Schema.TaggedError<InputError>()("InputError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.instanceOf(PlatformError)),
}) {}
