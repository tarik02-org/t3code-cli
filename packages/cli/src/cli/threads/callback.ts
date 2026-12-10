import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { Command, Flag } from "effect/cli";

import { extraArgsConfig } from "../extra-args.ts";
import { asUserFlag, threadFlag } from "../flags.ts";
import { MissingThreadError } from "../error.ts";
import { resolveThreadId } from "../scope/index.ts";
import { loadT3CliEnv } from "../../config/env/env.ts";
import { T3Application } from "../../application/service.ts";
import { T3Output } from "../output/service.ts";
import { writeWarning } from "../output/warning.ts";
import { CliPath } from "../../cli-path/service.ts";

export const callbackThreadCommand = Command.make(
  "callback",
  {
    from: Flag.String("from").pipe(Flag.withDescription("Thread ID to watch for completion")),
    thread: threadFlag,
    prompt: Flag.String("prompt").pipe(Flag.withDescription("Message to send to target thread")),
    background: Flag.Boolean("background").pipe(
      Flag.withDescription("Fork and detach as background process"),
      Flag.optional,
    ),
    asUser: asUserFlag,
    ...extraArgsConfig,
  },
  ({ from, thread, prompt, background, asUser }) =>
    Effect.gen(function* () {
      const application = yield* T3Application;
      const t3CliEnv = yield* loadT3CliEnv;
      const output = yield* T3Output;
      const cliPath = yield* CliPath;
      const spawner = yield* ChildProcessSpawner;

      const fromThreadId = from;

      const targetThreadId = resolveThreadId({
        value: Option.getOrUndefined(thread),
        scope: t3CliEnv.scope,
      });
      if (targetThreadId === undefined) {
        return yield* Effect.fail(
          new MissingThreadError({
            message: "target thread id is required: pass --thread or set T3CODE_THREAD_ID",
          }),
        );
      }

      const isBackground = Option.getOrElse(background, () => false);
      if (isBackground) {
        const args = [
          ...cliPath.args,
          "thread",
          "callback",
          "--from",
          fromThreadId,
          "--thread",
          targetThreadId,
          "--prompt",
          prompt,
          ...(asUser ? ["--as-user"] : []),
        ];

        const proc = ChildProcess.make(cliPath.executable, args, {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });

        const handle = yield* spawner.spawn(proc);
        // Without it this command waits for the detached child to exit, but the child still runs.
        yield* handle.unref.pipe(
          Effect.catchTag("PlatformError", (error) =>
            writeWarning(output, `failed to detach from process ${handle.pid}: ${error.message}`),
          ),
        );

        yield* output.printInfo(
          `background callback scheduled: ${fromThreadId} -> ${targetThreadId} (pid: ${handle.pid})`,
        );
        return undefined;
      }

      yield* output.printInfo(`watching thread ${fromThreadId} for completion...`);

      const result = yield* application.callbackThread({
        fromThreadId,
        targetThreadId,
        prompt,
        asUser,
      });

      yield* output.printInfo(
        `callback sent to ${result.targetThreadId} (dispatch: ${result.dispatch.sequence})`,
      );
      return undefined;
    }),
).pipe(Command.withDescription("watch a thread and send a message when it completes"));
