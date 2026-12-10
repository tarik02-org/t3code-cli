import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { WS_METHODS, type TerminalSummary } from "@tarik02/t3code-client/contracts";

import { ProjectLookupError, ThreadLookupError } from "../domain/index.ts";
import { findProjectById } from "../domain/index.ts";
import { resendAfterSocketLoss } from "@tarik02/t3code-client/operations";
import { currentSession, request, subscribe } from "@tarik02/t3code-client/rpc";
import { T3Environment } from "../server/environment.ts";
import { RpcError, type SubscriptionError } from "../server/error.ts";
import { T3CodeOrchestration } from "../server/orchestration.ts";
import {
  T3TerminalApplication,
  type T3TerminalApplicationService,
  type CreateTerminalInput,
  type TerminalRef,
} from "./service.ts";
import { TerminalLookupError } from "./error.ts";

export const makeTerminalApplication = Effect.fn("makeTerminalApplication")(function* () {
  const crypto = yield* SecureRandom.SecureRandom;
  const orchestration = yield* T3CodeOrchestration;
  const environment = yield* T3Environment;
  const run = <TTag extends Parameters<typeof request>[0]>(
    tag: TTag,
    input: Parameters<typeof request<TTag>>[1],
  ) => environment.run(tag, resendAfterSocketLoss(request(tag, input)));

  const attachTerminal: T3TerminalApplicationService["attachTerminal"] = (input) =>
    // Bound to one session, as before: the stream ends when the server ends the attach.
    environment.runStream(
      WS_METHODS.terminalAttach,
      Stream.unwrap(
        currentSession().pipe(
          Effect.map((session) =>
            session.client[WS_METHODS.terminalAttach]({
              threadId: input.terminal.threadId,
              terminalId: input.terminal.terminalId,
              cwd: input.terminal.cwd,
              worktreePath: input.terminal.worktreePath,
              ...(input.cols !== undefined ? { cols: input.cols } : {}),
              ...(input.rows !== undefined ? { rows: input.rows } : {}),
            }),
          ),
        ),
      ),
    );

  const watchTerminalMetadata: T3TerminalApplicationService["watchTerminalMetadata"] = () =>
    environment.runStream(
      WS_METHODS.subscribeTerminalMetadata,
      subscribe(WS_METHODS.subscribeTerminalMetadata, {}),
    );

  const getTerminalMetadataSnapshot = (): Effect.Effect<
    ReadonlyArray<TerminalSummary>,
    RpcError | SubscriptionError<typeof WS_METHODS.subscribeTerminalMetadata>
  > =>
    Effect.gen(function* () {
      const item = yield* Stream.runHead(
        environment.runStream(
          WS_METHODS.subscribeTerminalMetadata,
          subscribe(WS_METHODS.subscribeTerminalMetadata, {}),
        ),
      );
      const value = Option.getOrUndefined(item);
      if (value === undefined || value.type !== "snapshot") {
        return yield* Effect.fail(
          new RpcError({
            message: "server did not return terminal metadata snapshot",
            method: WS_METHODS.subscribeTerminalMetadata,
          }),
        );
      }
      return value.terminals;
    });

  const listTerminals = Effect.fn("T3ApplicationLive.listTerminals")(function* (threadId: string) {
    const snapshot = yield* orchestration.getShellSnapshot();
    if (snapshot.threads.find((candidate) => candidate.id === threadId) === undefined) {
      return yield* Effect.fail(
        new ThreadLookupError({
          message: `thread not found: ${threadId}`,
          threadId,
        }),
      );
    }
    const terminals = yield* getTerminalMetadataSnapshot();
    return terminals.filter((terminal) => terminal.threadId === threadId);
  });

  const getTerminal = Effect.fn("T3ApplicationLive.getTerminal")(function* (terminal: TerminalRef) {
    const snapshot = yield* orchestration.getShellSnapshot();
    if (snapshot.threads.find((candidate) => candidate.id === terminal.threadId) === undefined) {
      return yield* Effect.fail(
        new ThreadLookupError({
          message: `thread not found: ${terminal.threadId}`,
          threadId: terminal.threadId,
        }),
      );
    }
    const terminals = yield* getTerminalMetadataSnapshot();
    const match = terminals.find(
      (candidate) =>
        candidate.threadId === terminal.threadId && candidate.terminalId === terminal.terminalId,
    );
    if (match !== undefined) {
      return match;
    }
    return yield* Effect.fail(
      new TerminalLookupError({
        message: `terminal not found: ${terminal.terminalId} in thread ${terminal.threadId}`,
        threadId: terminal.threadId,
        terminalId: terminal.terminalId,
      }),
    );
  });

  const createTerminal = Effect.fn("T3ApplicationLive.createTerminal")(function* (
    input: CreateTerminalInput,
  ) {
    const snapshot = yield* orchestration.getShellSnapshot();
    const thread = snapshot.threads.find((candidate) => candidate.id === input.threadId);
    if (thread === undefined) {
      return yield* Effect.fail(
        new ThreadLookupError({
          message: `thread not found: ${input.threadId}`,
          threadId: input.threadId,
        }),
      );
    }
    const project = findProjectById(snapshot, thread.projectId);
    if (project === null) {
      return yield* Effect.fail(
        new ProjectLookupError({
          message: `project not found for thread: ${input.threadId}`,
          ref: thread.projectId,
        }),
      );
    }

    const terminalId = input.terminalId ?? `t3cli-${yield* crypto.uuidV4()}`;
    const cwd = thread.worktreePath ?? project.workspaceRoot;
    const opened = yield* run(WS_METHODS.terminalOpen, {
      threadId: thread.id,
      terminalId,
      cwd,
      worktreePath: thread.worktreePath ?? null,
      ...(input.env !== undefined ? { env: input.env } : {}),
    });

    if (input.command !== undefined) {
      yield* run(WS_METHODS.terminalWrite, {
        threadId: thread.id,
        terminalId,
        data: `${input.command}\r`,
      });
      const refreshed = yield* Stream.runHead(
        attachTerminal({
          terminal: {
            threadId: opened.threadId,
            terminalId: opened.terminalId,
            cwd: opened.cwd,
            worktreePath: opened.worktreePath,
          },
        }),
      );
      const event = Option.getOrUndefined(refreshed);
      if (event !== undefined && (event.type === "snapshot" || event.type === "restarted")) {
        return event.snapshot;
      }
    }

    return opened;
  });

  const writeTerminal = Effect.fn("T3ApplicationLive.writeTerminal")(function* (input: {
    readonly terminal: TerminalRef;
    readonly data: string;
  }) {
    yield* run(WS_METHODS.terminalWrite, {
      threadId: input.terminal.threadId,
      terminalId: input.terminal.terminalId,
      data: input.data,
    });
  });

  const resizeTerminal = Effect.fn("T3ApplicationLive.resizeTerminal")(function* (input: {
    readonly terminal: TerminalRef;
    readonly cols: number;
    readonly rows: number;
  }) {
    yield* run(WS_METHODS.terminalResize, {
      threadId: input.terminal.threadId,
      terminalId: input.terminal.terminalId,
      cols: input.cols,
      rows: input.rows,
    });
  });

  const destroyTerminal = Effect.fn("T3ApplicationLive.destroyTerminal")(function* (
    terminal: TerminalRef,
  ) {
    yield* run(WS_METHODS.terminalClose, {
      threadId: terminal.threadId,
      terminalId: terminal.terminalId,
      deleteHistory: true,
    });
  });

  return T3TerminalApplication.of({
    attachTerminal,
    createTerminal,
    destroyTerminal,
    getTerminal,
    listTerminals,
    resizeTerminal,
    watchTerminalMetadata,
    writeTerminal,
  });
});
