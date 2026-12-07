import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type { ModelSelection } from "@t3tools/contracts";

import { ThreadEventError, ThreadWorktreeError } from "@t3code-tools/client/domain/error.ts";
import { liveRun } from "@t3code-tools/client/domain/thread-lifecycle.ts";
import { T3Orchestration } from "@t3code-tools/client/orchestration/service.ts";
import { mergeModelOptions, resolveUpdateModelSelection } from "./model-selection.ts";
import type { DispatchResult, UpdateThreadInput } from "./service.ts";
import {
  makeThreadMetadataUpdateCommand,
  makeThreadModelSelectionCommand,
} from "./thread-commands.ts";

export function makeUpdateThread() {
  return Effect.fn("T3ApplicationLive.updateThread")(function* (input: UpdateThreadInput) {
    const orchestration = yield* T3Orchestration;
    const crypto = yield* SecureRandom.SecureRandom;
    const hasProvider = input.provider !== undefined && input.provider.length > 0;
    const hasModel = input.model !== undefined && input.model.length > 0;
    const options = input.options;
    const hasOptions = options !== undefined && options.length > 0;
    let modelSelection: ModelSelection | undefined;
    if (hasProvider || hasModel || hasOptions) {
      const thread = (yield* orchestration.getThreadProjection(input.threadId)).thread;
      if (hasProvider || hasModel) {
        const snapshot = yield* orchestration.getShellSnapshot();
        const project = snapshot.projects.find((entry) => entry.id === thread.projectId);
        if (project === undefined) {
          return yield* Effect.fail(
            new ThreadEventError({
              message: `project not found for thread: ${input.threadId}`,
            }),
          );
        }
        // A provider change on a thread with history becomes a server-side context handoff.
        modelSelection = yield* resolveUpdateModelSelection({
          current: thread.modelSelection,
          ...(hasProvider ? { provider: input.provider } : {}),
          ...(hasModel ? { model: input.model } : {}),
          ...(hasOptions ? { options } : {}),
          project,
          serverConfig: yield* orchestration.getServerConfig(),
        });
      } else if (hasOptions) {
        modelSelection = mergeModelOptions(thread.modelSelection, options);
      }
    }

    if (input.worktreePath !== undefined) {
      const projection = yield* orchestration.getThreadProjection(input.threadId);
      // The server detaches the provider session when the workspace changes. Under a live run
      // that ends the run as a provider error and holds the queue, so the switch has to wait
      // for the run to stop; `thread handoff` does that.
      if (
        input.worktreePath !== projection.thread.worktreePath &&
        liveRun(projection) !== undefined
      ) {
        return yield* new ThreadWorktreeError({
          message: `thread ${input.threadId} has an active run; use \`t3cli thread handoff\` to stop it and switch the worktree`,
          threadId: input.threadId,
        });
      }
    }

    let result: DispatchResult | undefined;
    if (
      input.title !== undefined ||
      input.branch !== undefined ||
      input.worktreePath !== undefined
    ) {
      const command = yield* makeThreadMetadataUpdateCommand(input.threadId, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
      result = yield* orchestration.dispatch(command);
    }
    if (modelSelection !== undefined) {
      const command = yield* makeThreadModelSelectionCommand(input.threadId, modelSelection).pipe(
        Effect.provideService(SecureRandom.SecureRandom, crypto),
      );
      result = yield* orchestration.dispatch(command);
    }
    return result ?? { sequence: 0 };
  });
}
