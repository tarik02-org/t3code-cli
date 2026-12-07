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
import { T3Rpc, type WsClient } from "./service.ts";

export type CliRpcOperationError =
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
  Schedule.setInputType<CliRpcOperationError | RpcError>(),
  Schedule.upTo({ times: 4 }),
  Schedule.while((metadata) => Predicate.isTagged(metadata.input, "RpcClientError")),
);

export type T3RpcOperationsService = {
  readonly run: <A, R>(
    method: string,
    operation: (client: WsClient) => Effect.Effect<A, CliRpcOperationError, R>,
  ) => Effect.Effect<A, RpcError, R>;
  readonly subscribe: <A>(
    method: string,
    operation: (client: WsClient) => Stream.Stream<A, CliRpcOperationError>,
  ) => Stream.Stream<A, RpcError>;
};

export class T3RpcOperations extends Context.Service<T3RpcOperations, T3RpcOperationsService>()(
  "t3cli/T3RpcOperations",
) {}

export const makeT3RpcOperations = Effect.fn("makeT3RpcOperations")(function* () {
  const rpc = yield* T3Rpc;

  const run: T3RpcOperationsService["run"] = <A, R>(
    method: string,
    operation: (client: WsClient) => Effect.Effect<A, CliRpcOperationError, R>,
  ): Effect.Effect<A, RpcError, R> =>
    rpc.getConnection.pipe(
      // The client never settles a call whose socket closed; the close fails it instead.
      Effect.flatMap((connection) =>
        operation(connection.client).pipe(Effect.raceFirst(connection.closed)),
      ),
      Effect.tapError((error) =>
        Predicate.isTagged(error, "RpcClientError") ? rpc.disconnect : Effect.void,
      ),
      Effect.retry(rpcRetrySchedule),
      Effect.mapError((error) =>
        Predicate.isTagged(error, "RpcError") ? error : toRpcError(error, method),
      ),
    );

  const subscribe: T3RpcOperationsService["subscribe"] = <A>(
    method: string,
    operation: (client: WsClient) => Stream.Stream<A, CliRpcOperationError>,
  ): Stream.Stream<A, RpcError> =>
    Stream.unwrap(
      rpc.getConnection.pipe(
        // The client neither ends nor fails an open stream when its socket closes.
        Effect.map((connection) =>
          operation(connection.client).pipe(Stream.interruptWhen(connection.closed)),
        ),
      ),
    ).pipe(
      Stream.tapError((error) =>
        Predicate.isTagged(error, "RpcClientError") ? rpc.disconnect : Effect.void,
      ),
      Stream.retry(rpcRetrySchedule),
      Stream.mapError((error) =>
        Predicate.isTagged(error, "RpcError") ? error : toRpcError(error, method),
      ),
    );

  return T3RpcOperations.of({
    run,
    subscribe,
  });
});

export const T3RpcOperationsLive = Layer.effect(T3RpcOperations, makeT3RpcOperations());

function toRpcError(error: CliRpcOperationError, method: string): RpcError {
  return new RpcError({
    message: error.message,
    method,
    cause: error,
  });
}
