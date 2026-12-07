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
    const stderr = this.stderr.trim();
    return `${this.command} exited with code ${this.exitCode}${stderr === "" ? "" : `:\n${stderr}`}`;
  }
}

const describe = (command: ChildProcess.Command): string =>
  ChildProcess.isStandardCommand(command)
    ? CommandLine.display([command.command, ...command.args])
    : `${describe(command.left)} | ${describe(command.right)}`;

/**
 * Spawns the command and waits for it to end: its standard output, or `CommandFailed` with its
 * standard error when it exits other than 0. Streams the command passes through (`inherit`) read
 * as empty.
 */
export const output = (command: ChildProcess.Command) =>
  Effect.gen(function* () {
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
      return yield* new CommandFailed({ command: describe(command), exitCode, stderr });
    }
    return stdout;
  }).pipe(Effect.scoped);
