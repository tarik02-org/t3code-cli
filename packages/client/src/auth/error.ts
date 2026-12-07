import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

import { RemoteEnvironmentAuthErrorSchema } from "./remote-error.ts";

export class AuthPairingUrlError extends Schema.TaggedError<AuthPairingUrlError>()(
  "AuthPairingUrlError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.instanceOf(Cause.IllegalArgumentError)),
  },
) {}

export class AuthTransportError extends Schema.TaggedError<AuthTransportError>()(
  "AuthTransportError",
  {
    message: Schema.String,
    cause: RemoteEnvironmentAuthErrorSchema,
  },
) {}
