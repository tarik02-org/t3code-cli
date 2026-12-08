import * as Schema from "effect/Schema";

import { UrlError } from "../url/error.ts";

/**
 * Connecting failed: the server URL does not resolve to its endpoints, or the host's
 * `T3CodeConnectionProvider` could not supply a connection, its own error the cause.
 */
export class T3CodeConnectionError extends Schema.TaggedError<T3CodeConnectionError>()(
  "T3CodeConnectionError",
  {
    message: Schema.String,
    cause: Schema.Union([UrlError, Schema.Defect()]),
  },
) {}
