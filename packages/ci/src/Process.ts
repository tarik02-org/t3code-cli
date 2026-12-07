import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** A command could not start, or exited with a code other than 0. */
export class ProcessError extends Schema.TaggedError<ProcessError>()("ProcessError", {
  command: Schema.String,
  exitCode: Schema.optional(Schema.Finite),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.exitCode === undefined
      ? `${this.command} could not start`
      : `${this.command} exited with code ${this.exitCode}`;
  }
}

export interface RunOptions {
  readonly cwd?: string;
  /** Return its standard output instead of passing it through. */
  readonly capture?: boolean;
}

/** Runs a command to its end, its output passed through (or captured), and fails unless it exits 0. */
export const run = Effect.fn("Process.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
) {
  const describe = [command, ...args].join(" ");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(command, args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        stdin: "inherit",
        stdout: options.capture === true ? "pipe" : "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError((cause) => new ProcessError({ command: describe, cause })));
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  ).pipe(Effect.mapError((cause) => new ProcessError({ command: describe, cause })));
  if (exitCode !== 0) {
    return yield* new ProcessError({ command: describe, exitCode });
  }
  return stdout;
}, Effect.scoped);
