// The release side of t3cli's single executables: building one with the CLI's own
// vite.sea.config.ts and checking that it runs, then packing every platform's into the archives a
// release carries.

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess } from "effect/process";
import type { UserConfig } from "vite-plus";
import { build as pack } from "vite-plus/pack";

import * as Process from "./Process.ts";

export class SeaError extends Schema.TaggedError<SeaError>()("SeaError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const seaError = (message: string) => (cause: unknown) => new SeaError({ message, cause });

export const executableName = (asset: string): string =>
  asset.startsWith("windows-") ? "t3cli.exe" : "t3cli";

/** The archive an asset ships as: a tarball keeps the executable bit, Windows gets a zip. */
export const archiveName = (asset: string): string =>
  asset.startsWith("windows-") ? `t3cli-${asset}.zip` : `t3cli-${asset}.tar.gz`;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A `sha256sum`-format listing, which mise reads to check what it downloads. */
export const checksums = (
  files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>,
) => files.map(({ name, bytes }) => `${sha256(bytes)}  ${name}\n`).join("");

const CliPackage = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/**
 * Builds t3cli for this platform with the CLI's `vite.sea.config.ts`, which puts it in the CLI's
 * dist-sea, and checks that it runs; returns the executable's path.
 */
export const buildExecutable = Effect.fn("Sea.buildExecutable")(function* (cli: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cliPackage = path.join(cli, "package.json");
  const { version } = yield* fs
    .readFileString(cliPackage)
    .pipe(
      Effect.flatMap(Schema.decodeEffect(CliPackage)),
      Effect.mapError(seaError(`cannot read the version from ${cliPackage}`)),
    );

  const configFile = path.join(cli, "vite.sea.config.ts");
  const config: UserConfig = yield* Effect.tryPromise({
    try: async () => (await import(pathToFileURL(configFile).href)).default,
    catch: seaError(`cannot load ${configFile}`),
  });
  if (config.pack === undefined || Array.isArray(config.pack)) {
    return yield* new SeaError({ message: `${configFile} must hold one pack config` });
  }
  const packConfig = config.pack;
  yield* fs
    .remove(path.join(cli, "dist-sea"), { recursive: true, force: true })
    .pipe(Effect.ignore);
  yield* Effect.tryPromise({
    // `config: false`: the options come from here, not from vite.config.ts, the npm build.
    try: () => pack({ ...packConfig, config: false, cwd: cli }),
    catch: seaError("building the executable failed"),
  });

  const executable = path.join(
    cli,
    "dist-sea",
    process.platform === "win32" ? "t3cli.exe" : "t3cli",
  );
  const reported = (yield* ChildProcess.make(executable, ["--version"]).pipe(
    Process.output,
  )).trim();
  if (!reported.includes(version)) {
    return yield* new SeaError({
      message: `${executable} --version printed "${reported}", expected ${version}`,
    });
  }
  return executable;
});

/**
 * Packs the executables under `from`, one directory `exe-<asset>` each (the workflow's artifacts),
 * into one archive per asset in `to`, with a `SHA256SUMS` of the archives.
 */
export const packArchives = Effect.fn("Sea.packArchives")(function* (
  fromDir: string,
  toDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // zip runs in each asset's directory, so the archive paths must not be relative.
  const from = path.resolve(fromDir);
  const to = path.resolve(toDir);
  yield* fs
    .makeDirectory(to, { recursive: true })
    .pipe(Effect.mapError(seaError(`cannot create ${to}`)));
  const dirs = yield* fs.readDirectory(from).pipe(Effect.mapError(seaError(`cannot list ${from}`)));
  const assets = dirs.filter((dir) => dir.startsWith("exe-"));
  if (assets.length === 0) {
    return yield* new SeaError({ message: `no executables in ${from}` });
  }
  const archives: Array<{ name: string; bytes: Uint8Array }> = [];
  for (const dirName of assets.toSorted()) {
    const asset = dirName.slice("exe-".length);
    const dir = path.join(from, dirName);
    const executable = executableName(asset);
    const archive = path.join(to, archiveName(asset));
    if (asset.startsWith("windows-")) {
      yield* ChildProcess.make("zip", ["-9", "-q", archive, executable], { cwd: dir }).pipe(
        Process.output,
      );
    } else {
      // Artifact downloads drop the executable bit; the tarball carries it again.
      yield* fs
        .chmod(path.join(dir, executable), 0o755)
        .pipe(Effect.mapError(seaError(`cannot chmod ${executable} in ${dir}`)));
      yield* ChildProcess.make("tar", ["-czf", archive, "-C", dir, executable]).pipe(
        Process.output,
      );
    }
    archives.push({
      name: archiveName(asset),
      bytes: yield* fs.readFile(archive).pipe(Effect.mapError(seaError(`cannot read ${archive}`))),
    });
  }
  const sums = path.join(to, "SHA256SUMS");
  yield* fs
    .writeFileString(sums, checksums(archives))
    .pipe(Effect.mapError(seaError(`cannot write ${sums}`)));
  return archives.map((archive) => archive.name);
});
