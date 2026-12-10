#!/usr/bin/env node

// Upstream T3 Code never emits declarations, so a few of its exports infer types too large for
// declaration emit (TS7056). The ast-grep rules in `upstream-declarations/rules` annotate them;
// this applies them for the duration of `vp pack` and restores the upstream sources afterwards.
// Every rule must match exactly once, so an upstream change that moves one fails the build
// instead of shipping without types.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class PackError extends Schema.TaggedError<PackError>()("PackError", {
  message: Schema.String,
  cause: Schema.optional(
    Schema.Union([
      Schema.instanceOf(Config.ConfigError),
      Schema.instanceOf(PlatformError.PlatformError),
      Schema.instanceOf(PlatformError.BadArgument),
      Schema.instanceOf(Schema.SchemaError),
    ]),
  ),
}) {}

const packError = (message: string) => (cause: NonNullable<PackError["cause"]>) =>
  new PackError({ message, cause });

const ScanMatches = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ ruleId: Schema.String, file: Schema.String })),
);

const run = Effect.fn("run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly capture?: boolean },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd: options.cwd,
      stdin: "inherit",
      stdout: options.capture === true ? "pipe" : "inherit",
      stderr: "inherit",
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new PackError({ message: `${command} ${args[0]} exited with code ${exitCode}` });
  }
  return stdout;
}, Effect.scoped);

const annotateUpstream = Effect.fn("annotateUpstream")(function* (packageDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // ast-grep runs from the repository root, where the rules' `files` globs and upstream-t3code are.
  const root = path.resolve(packageDir, "../..");
  // Lets packagers substitute a binary that runs where the npm one cannot, such as Nix builds.
  const astGrepBin = yield* Config.String("AST_GREP_BIN").pipe(
    Config.withDefault("ast-grep"),
    Effect.mapError(packError("invalid AST_GREP_BIN")),
  );
  const rulesDir = path.join(packageDir, "scripts/upstream-declarations/rules");
  const astGrep = [
    "scan",
    "--config",
    path.join(packageDir, "scripts/upstream-declarations/sgconfig.yml"),
    "upstream-t3code/packages",
  ];

  const ruleIds = (yield* fs
    .readDirectory(rulesDir)
    .pipe(Effect.mapError(packError(`failed to read ${rulesDir}`))))
    .filter((file) => file.endsWith(".yml"))
    .map((file) => file.slice(0, -".yml".length));
  const matches = yield* run(astGrepBin, [...astGrep, "--json=compact"], {
    cwd: root,
    capture: true,
  }).pipe(
    Effect.flatMap(Schema.decodeEffect(ScanMatches)),
    Effect.catchTag(["PlatformError", "SchemaError"], (cause) =>
      Effect.fail(packError("failed to scan upstream declarations")(cause)),
    ),
  );
  for (const ruleId of ruleIds) {
    const count = matches.filter((match) => match.ruleId === ruleId).length;
    if (count !== 1) {
      return yield* new PackError({ message: `rule ${ruleId} matched ${count} times, expected 1` });
    }
  }

  const originals = new Map<string, string>();
  for (const file of new Set(matches.map((match) => path.join(root, match.file)))) {
    originals.set(
      file,
      yield* fs.readFileString(file).pipe(Effect.mapError(packError(`failed to read ${file}`))),
    );
  }
  yield* run(astGrepBin, [...astGrep, "--update-all"], { cwd: root }).pipe(
    // The failed update is what fails the build; a restore that fails too is logged with it.
    Effect.onError(() =>
      restoreUpstream(originals).pipe(
        Effect.catchTag("PackError", (error) =>
          Effect.logError("failed to restore upstream sources", error),
        ),
      ),
    ),
  );
  return originals;
});

const restoreUpstream = Effect.fn("restoreUpstream")(function* (
  originals: ReadonlyMap<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const [file, source] of originals) {
    yield* fs
      .writeFileString(file, source)
      .pipe(Effect.mapError(packError(`failed to restore ${file}`)));
  }
});

const pack = Effect.gen(function* () {
  const path = yield* Path.Path;
  const packageDir = yield* path
    .fromFileUrl(new URL("..", import.meta.url))
    .pipe(Effect.mapError(packError("failed to resolve the client package's directory")));
  yield* Effect.acquireUseRelease(
    annotateUpstream(packageDir),
    // Declaration emit does not fail on type errors, so an annotation that no longer matches
    // upstream would ship broken declarations; the patched sources are typechecked first.
    // The bins are `.cmd` shims on Windows that spawn cannot launch, so their scripts run.
    () =>
      run(
        process.execPath,
        [
          path.join(packageDir, "node_modules/typescript/bin/tsc"),
          "-p",
          "tsconfig.dts.json",
          "--noEmit",
          "--emitDeclarationOnly",
          "false",
        ],
        { cwd: packageDir },
      ).pipe(
        Effect.andThen(
          run(process.execPath, [path.join(packageDir, "node_modules/vite-plus/bin/vp"), "pack"], {
            cwd: packageDir,
          }),
        ),
      ),
    // A release cannot fail; sources left patched must stop the build loudly, as a defect.
    (originals) => restoreUpstream(originals).pipe(Effect.orDie),
  );
});

pack.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
