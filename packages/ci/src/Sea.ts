// The release side of t3cli's single executables: building one with the CLI's own
// vite.sea.config.ts and checking that it runs, then packing every platform's into the archives a
// release carries.

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Digest } from "effect/crypto";
import { ChildProcess } from "effect/process";
import type { UserConfig } from "vite-plus";
import { build as pack } from "vite-plus/pack";

import * as Process from "./Process.ts";

/** The CLI's single executable config cannot be loaded, or holds other than one pack config. */
export class SeaConfigError extends Schema.TaggedError<SeaConfigError>()("SeaConfigError", {
  path: Schema.String,
  reason: Schema.Literals(["load-failed", "not-one-pack-config"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason === "load-failed"
      ? `cannot load ${this.path}`
      : `${this.path} must hold exactly one pack config`;
  }
}

/** Pack failed to bundle the CLI or to build the executable. */
export class SeaPackError extends Schema.TaggedError<SeaPackError>()("SeaPackError", {
  cli: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `building the single executable of ${this.cli} failed`;
  }
}

/** The executable built, but does not report the CLI's version: it does not run as t3cli. */
export class SeaVersionMismatch extends Schema.TaggedError<SeaVersionMismatch>()(
  "SeaVersionMismatch",
  { executable: Schema.String, expected: Schema.String, reported: Schema.String },
) {
  override get message(): string {
    return `${this.executable} --version does not report ${this.expected}`;
  }
}

/** A directory to pack holds no `exe-<asset>` directories. */
export class NoExecutables extends Schema.TaggedError<NoExecutables>()("NoExecutables", {
  path: Schema.String,
}) {
  override get message(): string {
    return `no exe-<asset> directories in ${this.path}`;
  }
}

export const executableName = (asset: string): string =>
  asset.startsWith("windows-") ? "t3cli.exe" : "t3cli";

/** The archive an asset ships as: a tarball keeps the executable bit, Windows gets a zip. */
export const archiveName = (asset: string): string =>
  asset.startsWith("windows-") ? `t3cli-${asset}.zip` : `t3cli-${asset}.tar.gz`;

/** A `sha256sum`-format listing, which mise reads to check what it downloads. */
export const checksums = Effect.fn("Sea.checksums")(function* (
  files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>,
) {
  const digest = yield* Digest.Digest;
  const lines: Array<string> = [];
  for (const { name, bytes } of files) {
    lines.push(`${yield* digest.digestHex(Digest.sha256, bytes)}  ${name}\n`);
  }
  return lines.join("");
});

const CliPackage = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/**
 * Builds t3cli for this platform with the CLI's `vite.sea.config.ts`, which puts it in the CLI's
 * dist-sea, and checks that it runs; returns the executable's path.
 */
export const buildExecutable = Effect.fn("Sea.buildExecutable")(function* (cli: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { version } = yield* fs
    .readFileString(path.join(cli, "package.json"))
    .pipe(Effect.flatMap(Schema.decodeEffect(CliPackage)));

  const configFile = path.join(cli, "vite.sea.config.ts");
  const configUrl = yield* path.toFileUrl(configFile);
  const config: UserConfig = yield* Effect.tryPromise({
    try: async () => (await import(configUrl.href)).default,
    catch: (cause) => new SeaConfigError({ path: configFile, reason: "load-failed", cause }),
  });
  const packConfig = config.pack;
  if (packConfig === undefined || Array.isArray(packConfig)) {
    return yield* new SeaConfigError({ path: configFile, reason: "not-one-pack-config" });
  }
  yield* fs.remove(path.join(cli, "dist-sea"), { recursive: true, force: true });
  yield* Effect.tryPromise({
    // `config: false`: the options come from here, not from vite.config.ts, the npm build.
    try: () => pack({ ...packConfig, config: false, cwd: cli }),
    catch: (cause) => new SeaPackError({ cli, cause }),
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
    return yield* new SeaVersionMismatch({ executable, expected: version, reported });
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
  yield* fs.makeDirectory(to, { recursive: true });
  const assets = (yield* fs.readDirectory(from)).filter((dir) => dir.startsWith("exe-"));
  if (assets.length === 0) {
    return yield* new NoExecutables({ path: from });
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
      yield* fs.chmod(path.join(dir, executable), 0o755);
      yield* ChildProcess.make("tar", ["-czf", archive, "-C", dir, executable]).pipe(
        Process.output,
      );
    }
    archives.push({ name: archiveName(asset), bytes: yield* fs.readFile(archive) });
  }
  yield* fs.writeFileString(path.join(to, "SHA256SUMS"), yield* checksums(archives));
  return archives.map((archive) => archive.name);
});
