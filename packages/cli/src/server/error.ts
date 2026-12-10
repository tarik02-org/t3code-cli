import {
  ConnectionBlockedError,
  ConnectionTransientError,
  EnvironmentNotRegisteredError,
} from "@tarik02/t3code-client/connection";
import type { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@tarik02/t3code-client/contracts";
import { NodeHostDpop } from "@tarik02/t3code-client/node";
import { ConnectionPersistenceError } from "@tarik02/t3code-client/platform";
import type { request, subscribe } from "@tarik02/t3code-client/rpc";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import { RemoteEnvironmentAuthErrorSchema } from "../auth/remote/remote-error.ts";
import { ConfigError } from "../config/error.ts";

/**
 * The configured T3 Code server could not be reached, or the CLI could not connect to it. A
 * request that reached the server fails with its own error instead.
 */
export class RpcError extends Schema.TaggedError<RpcError>()("RpcError", {
  message: Schema.String,
  method: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(
    Schema.Union([
      ConfigError,
      ConnectionBlockedError,
      ConnectionTransientError,
      ConnectionPersistenceError,
      NodeHostDpop.DpopKeyError,
      EnvironmentNotRegisteredError,
    ]),
  ),
}) {}

type RequestTag = Parameters<typeof request>[0];
type SubscriptionTag = Parameters<typeof subscribe>[0];

/** What a unary request fails with once the server is connected: the session's and its own errors. */
export type RequestError<TTag extends RequestTag> = TTag extends RequestTag
  ? Effect.Error<ReturnType<typeof request<TTag>>>
  : never;

/** What a subscription fails with once the server is connected. */
export type SubscriptionError<TTag extends SubscriptionTag> = TTag extends SubscriptionTag
  ? Stream.Error<ReturnType<typeof subscribe<TTag>>>
  : never;

export class ThreadSnapshotRequestError extends Schema.TaggedError<ThreadSnapshotRequestError>()(
  "ThreadSnapshotRequestError",
  {
    message: Schema.String,
    threadId: Schema.String,
    cause: Schema.Union([RpcError, RemoteEnvironmentAuthErrorSchema]),
  },
) {}

type CliRequestTag =
  | typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
  | typeof ORCHESTRATION_V2_WS_METHODS.launchThread
  | typeof ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot
  | typeof ORCHESTRATION_V2_WS_METHODS.searchThreads
  | typeof ORCHESTRATION_V2_WS_METHODS.getThreadProjection
  | typeof WS_METHODS.projectsMutate
  | typeof WS_METHODS.serverGetConfig
  | typeof WS_METHODS.terminalOpen
  | typeof WS_METHODS.terminalWrite
  | typeof WS_METHODS.terminalResize
  | typeof WS_METHODS.terminalClose;

type CliSubscriptionTag =
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeShell
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeThread
  | typeof WS_METHODS.subscribeTerminalMetadata;

/** Every error the CLI's requests and subscriptions fail with once they reach the server. */
export type ServerRequestError =
  | RequestError<CliRequestTag>
  | SubscriptionError<CliSubscriptionTag>;

export type OrchestrationError = RpcError | ThreadSnapshotRequestError | ServerRequestError;
