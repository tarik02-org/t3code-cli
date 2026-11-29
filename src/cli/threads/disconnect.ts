import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";

import { extraArgsConfig } from "../extra-args.ts";
import { formatFlag, selfActionForceFlag, threadFlag } from "../flags.ts";
import { MissingThreadError } from "../error.ts";
import { requireSelfActionConfirmation } from "../interaction/self-action.ts";
import { resolveThreadId } from "../scope/index.ts";
import { T3Application } from "../../application/service.ts";
import { CliRuntime } from "../../cli/runtime/service.ts";
import { loadT3CliEnv } from "../../config/env/env.ts";
import { resolveOutputFormat } from "../format/output.ts";
import { T3Output } from "../output/service.ts";

export const disconnectThreadCommand = Command.make(
  "disconnect",
  {
    thread: threadFlag,
    continue: Flag.Boolean("continue").pipe(
      Flag.withDescription(
        "Then send T3 Code's Resume message, so the thread goes on by itself on a fresh session",
      ),
      Flag.withDefault(false),
    ),
    force: selfActionForceFlag,
    format: formatFlag,
    ...extraArgsConfig,
  },
  (flags) =>
    Effect.gen(function* () {
      const application = yield* T3Application;
      const cliRuntime = yield* CliRuntime;
      const t3CliEnv = yield* loadT3CliEnv;
      const output = yield* T3Output;
      const threadId = resolveThreadId({
        value: Option.getOrUndefined(flags.thread),
        scope: t3CliEnv.scope,
      });
      if (threadId === undefined) {
        return yield* Effect.fail(
          new MissingThreadError({
            message: "thread id is required: pass --thread or set T3CODE_THREAD_ID",
          }),
        );
      }
      // A thread that drops its own session without --continue stops with nothing to resume it.
      yield* requireSelfActionConfirmation({
        threadId,
        force: flags.force || flags.continue,
        cliRuntime,
        t3CliEnv,
        action: "disconnect the agent session of",
      });
      const resolvedFormat = resolveOutputFormat(flags.format, cliRuntime, t3CliEnv, "json");
      const result = yield* application.disconnectThread({
        threadId,
        continue: flags.continue,
      });
      if (resolvedFormat === "json") {
        return yield* output.printJson(result);
      }
      if (result.detachedProviderSessionIds.length === 0) {
        return yield* output.printInfo(`thread has no live agent session: ${threadId}`);
      }
      const resumed =
        result.continued === "queued"
          ? "; it resumes after its current run"
          : result.continued === "started"
            ? "; it resumes now"
            : "";
      return yield* output.printInfo(`agent session disconnected: ${threadId}${resumed}`);
    }),
).pipe(
  Command.withDescription(
    "disconnect the thread's agent session, so its next turn starts a fresh agent process (reloading MCP servers and tools)",
  ),
);
