import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
} from "@tarik02/t3code-client/contracts";
import type {
  OrchestrationSearchThreadsInput,
  OrchestrationSearchThreadsResult,
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2Command,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2DomainEvent,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2ThreadLaunchResult,
  OrchestrationV2ThreadProjection,
  Project,
  ProjectMutation,
  ServerConfig,
} from "@tarik02/t3code-client/contracts";
import { resendAfterSocketLoss } from "@tarik02/t3code-client/operations";
import { request, subscribe, subscribeDynamicWithInput } from "@tarik02/t3code-client/rpc";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "@tarik02/t3code-client/state/environmentHttpAuth";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
  type ThreadStreamState,
} from "@tarik02/t3code-client/state/thread-stream";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { type InEnvironment, T3Environment } from "./environment.ts";
import { type OrchestrationError, RpcError, ThreadSnapshotRequestError } from "./error.ts";

const THREAD_SNAPSHOT_TIMEOUT_MS = 30_000;

/** A thread projection as of `sequence`; `event` is the change that produced it. */
export interface ThreadState {
  readonly sequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly event: OrchestrationV2DomainEvent | null;
}

export type Orchestration = {
  readonly dispatch: (
    command: OrchestrationV2Command,
  ) => Effect.Effect<OrchestrationV2DispatchCommandResult, OrchestrationError>;
  readonly mutateProject: (mutation: ProjectMutation) => Effect.Effect<Project, OrchestrationError>;
  readonly launchThread: (
    input: OrchestrationV2ThreadLaunchInput,
  ) => Effect.Effect<OrchestrationV2ThreadLaunchResult, OrchestrationError>;
  readonly getServerConfig: () => Effect.Effect<ServerConfig, OrchestrationError>;
  readonly getShellSnapshot: () => Effect.Effect<OrchestrationV2ShellSnapshot, OrchestrationError>;
  readonly getArchivedShellSnapshot: () => Effect.Effect<
    OrchestrationV2ArchivedShellSnapshot,
    OrchestrationError
  >;
  readonly searchThreads: (
    input: OrchestrationSearchThreadsInput,
  ) => Effect.Effect<OrchestrationSearchThreadsResult, OrchestrationError>;
  readonly getThreadProjection: (
    threadId: string,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestrationError>;
  readonly getThreadDetailSnapshot: (
    threadId: string,
  ) => Effect.Effect<OrchestrationV2ThreadDetailSnapshot, OrchestrationError>;
  readonly getThreadBoundedSnapshot: (
    threadId: string,
  ) => Effect.Effect<OrchestrationV2ThreadBoundedSnapshot, OrchestrationError>;
  readonly getThreadHistoryPage: (input: {
    readonly threadId: string;
    readonly cursor: string;
  }) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestrationError>;
  readonly watchShellSequence: () => Stream.Stream<number, OrchestrationError, Scope.Scope>;
  readonly watchThread: (
    threadId: string,
  ) => Stream.Stream<ThreadState, OrchestrationError, Scope.Scope>;
};

/** The CLI's reads and writes of projects and threads on the configured server. */
export class T3CodeOrchestration extends Context.Service<T3CodeOrchestration, Orchestration>()(
  "t3cli/T3CodeOrchestration",
) {}

const requestThreadSnapshot = <A>(input: {
  readonly threadId: string;
  readonly description: string;
  readonly load: Effect.Effect<A, ThreadSnapshotRequestError["cause"]>;
}) =>
  input.load.pipe(
    Effect.mapError(
      (cause) =>
        new ThreadSnapshotRequestError({
          message: `failed to load the ${input.description}`,
          threadId: input.threadId,
          cause,
        }),
    ),
  );

export const makeT3CodeOrchestration = Effect.fn("makeT3CodeOrchestration")(function* () {
  const environment = yield* T3Environment;

  // Lost sockets are resent once the supervisor reconnects; the server replays a command it
  // already accepted by its id.
  const requestResending = <A, E>(method: string, effect: Effect.Effect<A, E, InEnvironment>) =>
    environment.run(method, resendAfterSocketLoss(effect));

  const shell = () =>
    environment.runStream(
      ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}),
    );

  const watchShellSequence: Orchestration["watchShellSequence"] = () =>
    shell().pipe(
      // `snapshot-required` answers only a resume with `httpSnapshotFallback`, which this client never asks for.
      Stream.filter(
        (
          item,
        ): item is Exclude<
          OrchestrationV2ShellStreamItem,
          { readonly kind: "synchronized" | "snapshot-required" }
        > => item.kind !== "synchronized" && item.kind !== "snapshot-required",
      ),
      Stream.map((item) =>
        item.kind === "snapshot" ? item.snapshot.snapshotSequence : item.sequence,
      ),
    );

  const watchThread: Orchestration["watchThread"] = (threadId) =>
    Stream.suspend(() => {
      // A resubscribe resumes after the last applied sequence instead of starting over.
      let sequence = 0;
      return environment
        .runStream(
          ORCHESTRATION_V2_WS_METHODS.subscribeThread,
          subscribeDynamicWithInput(ORCHESTRATION_V2_WS_METHODS.subscribeThread, () =>
            Effect.sync(() => ({
              threadId: ThreadId.make(threadId),
              ...(sequence > 0 ? { afterSequence: sequence } : {}),
            })),
          ),
        )
        .pipe(
          Stream.mapAccum(
            () => initialThreadStreamState,
            (state, [, item]): readonly [ThreadStreamState, ReadonlyArray<ThreadState>] => {
              const next = applyThreadStreamItem(state, item);
              sequence = next.sequence;
              if (next === state || next.projection === null) {
                return [next, []];
              }
              // Text deltas and event types this build does not know move the cursor only.
              if (item.kind === "snapshot") {
                return [
                  next,
                  [{ sequence: next.sequence, projection: next.projection, event: null }],
                ];
              }
              if (item.kind === "event") {
                return [
                  next,
                  [{ sequence: next.sequence, projection: next.projection, event: item.event }],
                ];
              }
              return [next, []];
            },
          ),
        );
    });

  const getShellSnapshot = Effect.fn("T3CodeOrchestration.getShellSnapshot")(function* () {
    const item = yield* Stream.runHead(
      shell().pipe(Stream.filter((next) => next.kind !== "synchronized")),
    );
    const value = Option.getOrUndefined(item);
    if (value === undefined || value.kind !== "snapshot") {
      return yield* new RpcError({
        message: "server did not return shell snapshot",
        method: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      });
    }
    return value.snapshot;
  });

  const getThreadDetailSnapshot: Orchestration["getThreadDetailSnapshot"] = (threadId) => {
    const endpoint = { params: { threadId: ThreadId.make(threadId) } };
    return requestThreadSnapshot({
      threadId,
      description: "thread snapshot",
      load: environment.run(
        "orchestration.threadSnapshot",
        executeConnectedEnvironmentHttpRequest({
          group: "orchestration",
          method: "GET",
          url: (urls) => urls.threadSnapshot(endpoint),
          timeoutMs: THREAD_SNAPSHOT_TIMEOUT_MS,
          request: ({ client, headers }) =>
            client.threadSnapshot({
              ...endpoint,
              headers: withOrchestrationProtocolHeader(headers),
            }),
        }),
      ),
    });
  };

  const getThreadBoundedSnapshot: Orchestration["getThreadBoundedSnapshot"] = (threadId) => {
    const endpoint = { params: { threadId: ThreadId.make(threadId) }, query: {} };
    return requestThreadSnapshot({
      threadId,
      description: "thread snapshot",
      load: environment.run(
        "orchestration.threadBoundedSnapshot",
        executeConnectedEnvironmentHttpRequest({
          group: "orchestration",
          method: "GET",
          url: (urls) => urls.threadBoundedSnapshot(endpoint),
          timeoutMs: THREAD_SNAPSHOT_TIMEOUT_MS,
          request: ({ client, headers }) =>
            client.threadBoundedSnapshot({
              ...endpoint,
              headers: withOrchestrationProtocolHeader(headers),
            }),
        }),
      ),
    });
  };

  const getThreadHistoryPage: Orchestration["getThreadHistoryPage"] = (input) => {
    const endpoint = {
      params: { threadId: ThreadId.make(input.threadId) },
      query: { cursor: input.cursor },
    };
    return requestThreadSnapshot({
      threadId: input.threadId,
      description: "thread history page",
      load: environment.run(
        "orchestration.threadHistoryPage",
        executeConnectedEnvironmentHttpRequest({
          group: "orchestration",
          method: "GET",
          url: (urls) => urls.threadHistoryPage(endpoint),
          timeoutMs: THREAD_SNAPSHOT_TIMEOUT_MS,
          request: ({ client, headers }) =>
            client.threadHistoryPage({
              ...endpoint,
              headers: withOrchestrationProtocolHeader(headers),
            }),
        }),
      ),
    });
  };

  return T3CodeOrchestration.of({
    dispatch: (command) =>
      requestResending(
        ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
        request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command),
      ),
    mutateProject: (mutation) =>
      requestResending(WS_METHODS.projectsMutate, request(WS_METHODS.projectsMutate, mutation)),
    launchThread: (input) =>
      requestResending(
        ORCHESTRATION_V2_WS_METHODS.launchThread,
        request(ORCHESTRATION_V2_WS_METHODS.launchThread, input),
      ),
    // Not the session's opening config: that one leaves out each provider's workspace snapshots.
    getServerConfig: () =>
      requestResending(WS_METHODS.serverGetConfig, request(WS_METHODS.serverGetConfig, {})),
    getShellSnapshot,
    getArchivedShellSnapshot: () =>
      requestResending(
        ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
        request(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {}),
      ),
    searchThreads: (input) =>
      requestResending(
        ORCHESTRATION_V2_WS_METHODS.searchThreads,
        request(ORCHESTRATION_V2_WS_METHODS.searchThreads, input),
      ),
    getThreadProjection: (threadId) =>
      requestResending(
        ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
        request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
          threadId: ThreadId.make(threadId),
        }),
      ),
    getThreadDetailSnapshot,
    getThreadBoundedSnapshot,
    getThreadHistoryPage,
    watchShellSequence,
    watchThread,
  });
});

export const T3CodeOrchestrationLive = Layer.effect(T3CodeOrchestration, makeT3CodeOrchestration());
