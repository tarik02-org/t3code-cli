import { EnvironmentFailure } from "@t3code-gateway/contracts/schemas";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  EnvironmentRegistry,
} from "@tarik02/t3code-client/connection";
import {
  EnvironmentAuthorizationError,
  EnvironmentHttpCommonError,
  OrchestrationV2GetShellSnapshotError,
} from "@tarik02/t3code-client/contracts";
import { NodeHostDpop } from "@tarik02/t3code-client/node";
import { ConnectionPersistenceError } from "@tarik02/t3code-client/platform";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
  type RemoteEnvironmentRequestError,
} from "@tarik02/t3code-client/rpc";
import * as Predicate from "effect/Predicate";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";

import { SecretEncryptionError } from "../crypto/secret-encryption.ts";
import { DatabaseError } from "../db/errors.ts";
import { McpRelayError, RelayRpcError } from "../mcp/upstream-clients.ts";

type RemoteEnvironmentAuthInvalidJsonError = Extract<
  RemoteEnvironmentRequestError,
  { readonly _tag: "RemoteEnvironmentAuthInvalidJsonError" }
>;

// Upstream keeps this error class private, so it is matched by tag.
const RemoteEnvironmentAuthInvalidJsonErrorSchema = Schema.declare(
  (input: unknown): input is RemoteEnvironmentAuthInvalidJsonError =>
    Predicate.isTagged(input, "RemoteEnvironmentAuthInvalidJsonError"),
);

/** What fails when the gateway reaches an environment: its admin token, T3 Code's client runtime, or the call. */
const CompanionEnvironmentCause = Schema.Union([
  EnvironmentFailure,
  DatabaseError,
  SecretEncryptionError,
  ConnectionPersistenceError,
  ConnectionTransientError,
  ConnectionBlockedError,
  NodeHostDpop.DpopKeyError,
  EnvironmentRegistry.EnvironmentNotRegisteredError,
  EnvironmentHttpCommonError,
  Schema.instanceOf(RemoteEnvironmentAuthFetchError),
  RemoteEnvironmentAuthInvalidJsonErrorSchema,
  Schema.instanceOf(RemoteEnvironmentAuthTimeoutError),
  Schema.instanceOf(RemoteEnvironmentAuthUndeclaredStatusError),
  EnvironmentAuthorizationError,
  OrchestrationV2GetShellSnapshotError,
  RpcClientError.RpcClientError,
]);
export type CompanionEnvironmentCause = typeof CompanionEnvironmentCause.Type;

/** The gateway could not reach an environment, or the environment failed the call. */
export class CompanionEnvironmentError extends Schema.TaggedError<CompanionEnvironmentError>()(
  "CompanionEnvironmentError",
  {
    message: Schema.String,
    environmentId: Schema.String,
    cause: Schema.optionalKey(CompanionEnvironmentCause),
  },
) {}

/** An environment the gateway no longer reaches: `removed` from it, or turned off. */
export class CompanionUnknownEnvironmentError extends Schema.TaggedError<CompanionUnknownEnvironmentError>()(
  "CompanionUnknownEnvironmentError",
  {
    message: Schema.String,
    environmentId: Schema.String,
    removed: Schema.Boolean,
    /** Why the gateway could not look the environment up, when it could not. */
    cause: Schema.optionalKey(DatabaseError),
  },
) {}

export class CompanionInvalidRequestError extends Schema.TaggedError<CompanionInvalidRequestError>()(
  "CompanionInvalidRequestError",
  { message: Schema.String, cause: Schema.optionalKey(CompanionEnvironmentError) },
) {}

export class CompanionSendError extends Schema.TaggedError<CompanionSendError>()(
  "CompanionSendError",
  {
    message: Schema.String,
    /** T3 Code answered and said no, so the message did not arrive; otherwise it may have. */
    refused: Schema.Boolean,
    cause: Schema.optionalKey(Schema.Union([McpRelayError, Schema.instanceOf(RelayRpcError)])),
  },
) {}

export class InboxPayloadCodecError extends Schema.TaggedError<InboxPayloadCodecError>()(
  "InboxPayloadCodecError",
  {
    operation: Schema.Literals(["encode", "decode"]),
    noticeId: Schema.optionalKey(Schema.String),
    cause: Schema.instanceOf(Schema.SchemaError),
  },
) {
  override get message() {
    return this.noticeId === undefined
      ? `Companion inbox payload ${this.operation} failed`
      : `Companion inbox payload ${this.operation} failed for notice ${this.noticeId}`;
  }
}
