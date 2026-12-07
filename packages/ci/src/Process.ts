import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, CommandLine } from "effect/process";

/** A command exited with a code other than 0. */
export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  command: Schema.String,
  exitCode: Schema.Finite,
  stderr: Schema.String,
}) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}`;
  }
}

const describe = (command: ChildProcess.Command): string =>
  ChildProcess.isStandardCommand(command)
    ? CommandLine.display([command.command, ...command.args])
    : `${describe(command.left)} | ${describe(command.right)}`;

/**
 * Spawns the command and waits for it to end: its standard output, or `CommandFailed` when it
 * exits other than 0, its standard error then printed to this process's and kept in `stderr`.
 * Streams the command passes through (`inherit`) read as empty.
 */
export const output = Effect.fn("Process.output")(function* (command: ChildProcess.Command) {
  const handle = yield* command;
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.mkString(Stream.decodeText(handle.stderr)),
      handle.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    if (stderr.trim() !== "") {
      yield* Console.error(stderr.trimEnd());
    }
    return yield* new CommandFailed({ command: describe(command), exitCode, stderr });
  }
  return stdout;
}, Effect.scoped);
