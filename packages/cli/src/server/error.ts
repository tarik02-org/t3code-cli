import * as Schema from "effect/Schema";

/** A request to the T3 Code server failed, or the server could not be reached for it. */
export class RpcError extends Schema.TaggedError<RpcError>()("RpcError", {
  message: Schema.String,
  method: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class ThreadSnapshotRequestError extends Schema.TaggedError<ThreadSnapshotRequestError>()(
  "ThreadSnapshotRequestError",
  {
    message: Schema.String,
    threadId: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type OrchestrationError = RpcError | ThreadSnapshotRequestError;
