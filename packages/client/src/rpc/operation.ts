import type {
  EnvironmentAuthorizationError,
  KeybindingsConfigError,
  OrchestrationSearchThreadsError,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadLaunchError,
  PreviewAutomationError,
  ProjectMutationError,
  ServerSettingsError,
  TerminalError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { RpcClientError } from "effect/rpc";

import { RpcError } from "./error.ts";
import { T3CodeRpc, type WsClient } from "./service.ts";

export type RpcOperationError =
  | EnvironmentAuthorizationError
  | KeybindingsConfigError
  | OrchestrationSearchThreadsError
  | OrchestrationV2DispatchCommandError
  | OrchestrationV2GetShellSnapshotError
  | OrchestrationV2GetThreadProjectionError
  | OrchestrationV2ThreadLaunchError
  | PreviewAutomationError
  | ProjectMutationError
  | RpcClientError.RpcClientError
  | ServerSettingsError
  | TerminalError;

export const rpcRetrySchedule = Schedule.exponential("100 millis").pipe(
  Schedule.setInputType<RpcOperationError | RpcError>(),
  Schedule.upTo({ times: 4 }),
  Schedule.while((metadata) => Predicate.isTagged(metadata.input, "RpcClientError")),
);

export type T3CodeRpcOperationsService = {
  readonly run: <A, R>(
    method: string,
    operation: (client: WsClient) => Effect.Effect<A, RpcOperationError, R>,
  ) => Effect.Effect<A, RpcError, R>;
  readonly subscribe: <A>(
    method: string,
    operation: (client: WsClient) => Stream.Stream<A, RpcOperationError>,
  ) => Stream.Stream<A, RpcError>;
};

export class T3CodeRpcOperations extends Context.Service<
  T3CodeRpcOperations,
  T3CodeRpcOperationsService
>()("@tarik02/t3code-client/T3CodeRpcOperations") {}

export const makeT3CodeRpcOperations = Effect.fn("makeT3CodeRpcOperations")(function* () {
  const rpc = yield* T3CodeRpc;

  const run: T3CodeRpcOperationsService["run"] = <A, R>(
    method: string,
    operation: (client: WsClient) => Effect.Effect<A, RpcOperationError, R>,
  ): Effect.Effect<A, RpcError, R> =>
    rpc.getClient.pipe(
      Effect.flatMap((client) => operation(client)),
      Effect.tapError((error) =>
        Predicate.isTagged(error, "RpcClientError") ? rpc.disconnect : Effect.void,
      ),
      Effect.retry(rpcRetrySchedule),
      Effect.mapError((error) =>
        Predicate.isTagged(error, "RpcError") ? error : toRpcError(error, method),
      ),
    );

  const subscribe: T3CodeRpcOperationsService["subscribe"] = <A>(
    method: string,
    operation: (client: WsClient) => Stream.Stream<A, RpcOperationError>,
  ): Stream.Stream<A, RpcError> =>
    Stream.unwrap(rpc.getClient.pipe(Effect.map((client) => operation(client)))).pipe(
      Stream.tapError((error) =>
        Predicate.isTagged(error, "RpcClientError") ? rpc.disconnect : Effect.void,
      ),
      Stream.retry(rpcRetrySchedule),
      Stream.mapError((error) =>
        Predicate.isTagged(error, "RpcError") ? error : toRpcError(error, method),
      ),
    );

  return T3CodeRpcOperations.of({
    run,
    subscribe,
  });
});

export const T3CodeRpcOperationsLive = Layer.effect(T3CodeRpcOperations, makeT3CodeRpcOperations());

function toRpcError(error: RpcOperationError, method: string): RpcError {
  return new RpcError({
    message: error.message,
    method,
    cause: error,
  });
}
