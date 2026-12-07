import * as Schema from "effect/Schema";

/** A T3 Code server API call failed: unreachable, an unexpected status, or an answer it cannot read. */
export class T3CodeServerError extends Schema.TaggedError<T3CodeServerError>()(
  "T3CodeServerError",
  {
    message: Schema.String,
    status: Schema.optional(Schema.Number),
  },
) {}

/** What a T3 Code MCP client may do, least to most: only read, or act on threads up to the given runtime mode. */
export const McpAccess = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

export type McpAccess = typeof McpAccess.Type;
