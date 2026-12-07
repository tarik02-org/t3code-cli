import * as Effect from "effect/Effect";
import * as Console from "effect/Console";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as GitHub from "./GitHub.ts";
import * as PrRelease from "./PrRelease.ts";
import * as Sea from "./Sea.ts";

const seaBuild = Command.make(
  "build",
  {
    cli: Flag.String("cli").pipe(
      Flag.withDescription("The CLI package's directory (default: the repository root)"),
      Flag.optional,
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription("Where the build goes (default: dist-sea in the CLI's directory)"),
      Flag.optional,
    ),
  },
  Effect.fnUntraced(function* ({ cli, out }) {
    const path = yield* Path.Path;
    // The repository root, which holds this package as packages/ci.
    const cliDir = Option.isSome(cli)
      ? path.resolve(cli.value)
      : path.resolve(import.meta.dirname, "../../..");
    const outDir = Option.isSome(out) ? path.resolve(out.value) : path.join(cliDir, "dist-sea");
    const executable = yield* Sea.buildExecutable({ cli: cliDir, out: outDir });
    yield* Console.log(`built ${executable}`);
  }),
).pipe(
  Command.withDescription(
    "Build t3cli as a single executable for this platform, in <out>/bin/<asset>/",
  ),
);

const seaPack = Command.make(
  "pack",
  {
    from: Flag.String("from").pipe(
      Flag.withDescription("A directory with one directory of executables per asset"),
    ),
    to: Flag.String("to").pipe(Flag.withDescription("Where the archives and SHA256SUMS go")),
  },
  Effect.fnUntraced(function* ({ from, to }) {
    const names = yield* Sea.packArchives(from, to);
    yield* Console.log(names.join("\n"));
  }),
).pipe(Command.withDescription("Pack built executables as release archives with a SHA256SUMS"));

const sea = Command.make("sea").pipe(
  Command.withDescription("t3cli as a single executable"),
  Command.withSubcommands([seaBuild, seaPack]),
);

const pullRequest = Flag.Int("pr").pipe(Flag.withDescription("The pull request's number"));

const prReleasePublish = Command.make(
  "publish",
  {
    pullRequest,
    sha: Flag.String("sha").pipe(Flag.withDescription("The commit the release is built from")),
    assets: Flag.String("assets").pipe(Flag.withDescription("A directory of files to attach")),
  },
  (options) => PrRelease.publish(options),
).pipe(Command.withDescription("Create or update the pull request's pre-release (pr-<number>)"));

const prReleaseRemove = Command.make("delete", { pullRequest }, (options) =>
  PrRelease.remove(options.pullRequest),
).pipe(
  Command.withDescription(
    "Delete the pull request's pre-release, its tag and its gateway images (:pr-<number>)",
  ),
);

const prRelease = Command.make("pr-release").pipe(
  Command.withDescription(
    "A pull request's pre-release; GITHUB_REPOSITORY and GH_TOKEN (contents: write, packages: write) come from the environment",
  ),
  Command.withSubcommands([prReleasePublish, prReleaseRemove]),
  // Built when a subcommand runs, so `--help` needs no token.
  Command.provide(GitHub.layer),
);

export const command = Command.make("ci").pipe(
  Command.withDescription("The tools this repository's GitHub workflows run"),
  Command.withSubcommands([sea, prRelease]),
);
