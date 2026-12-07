import * as Context from "effect/Context";

/** How to start this CLI again as a child process: `executable` followed by `args`, then a command. */
export type CliPathShape = {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
};

export class CliPath extends Context.Service<CliPath, CliPathShape>()("t3cli/CliPath") {}
