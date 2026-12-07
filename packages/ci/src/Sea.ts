// t3cli as a single executable, with Node's SEA feature: one CommonJS bundle of the CLI and every
// dependency, injected into a copy of the Node binary that runs this. The keyring addon rides
// along as an SEA asset (see the CLI's src/sea/keyring.ts). An SEA blob runs only on the Node
// build that made it, so each platform builds its own executable.

import { createHash } from "node:crypto";
import { createRequire } from "node:module";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { inject } from "postject";
import { build } from "rolldown";

import * as Process from "./Process.ts";

export class SeaError extends Schema.TaggedError<SeaError>()("SeaError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const seaError = (message: string) => (cause: unknown) => new SeaError({ message, cause });

/**
 * The release asset name of a platform, in the words mise matches (`linux`, `macos`, `windows`,
 * `x64`, `arm64`), or none for a platform without a keyring addon.
 */
export const assetName = (platform: NodeJS.Platform, arch: string): string | undefined => {
  const os: string | undefined = (
    { linux: "linux", darwin: "macos", win32: "windows" } as Readonly<Record<string, string>>
  )[platform];
  return os === undefined || (arch !== "x64" && arch !== "arm64") ? undefined : `${os}-${arch}`;
};

/** The `@napi-rs/keyring-<target>` package that holds a platform's addon. */
const keyringTargets: Readonly<Record<string, string>> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-arm64": "linux-arm64-gnu",
  "linux-x64": "linux-x64-gnu",
  "win32-arm64": "win32-arm64-msvc",
  "win32-x64": "win32-x64-msvc",
};
const keyringTarget = (platform: NodeJS.Platform, arch: string): string | undefined =>
  keyringTargets[`${platform}-${arch}`];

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

export interface BuildOptions {
  /** The CLI package: its `package.json`, `src/bin.ts` and `src/sea/keyring.ts`. */
  readonly cli: string;
  /** Where the bundle and blob go; the executable goes to `<out>/bin/<asset>/`. */
  readonly out: string;
}

/** Builds t3cli for this platform and checks that it runs; returns the executable's path. */
export const buildExecutable = Effect.fn("Sea.buildExecutable")(function* (options: BuildOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const asset = assetName(process.platform, process.arch);
  const target = keyringTarget(process.platform, process.arch);
  if (asset === undefined || target === undefined) {
    return yield* new SeaError({ message: `no build for ${process.platform}-${process.arch}` });
  }

  const cliPackage = path.join(options.cli, "package.json");
  const { version } = yield* fs
    .readFileString(cliPackage)
    .pipe(
      Effect.flatMap(Schema.decodeEffect(CliPackage)),
      Effect.mapError(seaError(`cannot read the version from ${cliPackage}`)),
    );
  const keyringAddon = yield* Effect.try({
    try: () => {
      const keyring = createRequire(
        createRequire(cliPackage).resolve("@napi-rs/keyring/package.json"),
      );
      return path.dirname(keyring.resolve(`@napi-rs/keyring-${target}/package.json`));
    },
    catch: seaError(`@napi-rs/keyring-${target} is not installed`),
  }).pipe(
    Effect.flatMap((dir) =>
      fs.readDirectory(dir).pipe(
        Effect.mapError(seaError(`cannot list ${dir}`)),
        Effect.flatMap((names) => {
          const addon = names.find((name) => name.endsWith(".node"));
          return addon === undefined
            ? Effect.fail(new SeaError({ message: `no .node file in ${dir}` }))
            : Effect.succeed(path.join(dir, addon));
        }),
      ),
    ),
  );

  yield* fs.remove(options.out, { recursive: true, force: true }).pipe(Effect.ignore);
  const binDir = path.join(options.out, "bin", asset);
  yield* fs
    .makeDirectory(binDir, { recursive: true })
    .pipe(Effect.mapError(seaError(`cannot create ${binDir}`)));

  const bundle = path.join(options.out, "t3cli.cjs");
  yield* Effect.tryPromise({
    try: () =>
      build({
        cwd: options.cli,
        input: path.join(options.cli, "src/bin.ts"),
        platform: "node",
        logLevel: "warn",
        resolve: {
          alias: { "@napi-rs/keyring": path.join(options.cli, "src/sea/keyring.ts") },
        },
        transform: {
          define: { T3CLI_VERSION: JSON.stringify(version) },
        },
        // Some dependencies read import.meta, which a CommonJS bundle has none of; they cope with it empty.
        checks: { emptyImportMeta: false },
        output: { file: bundle, format: "cjs", codeSplitting: false },
      }),
    catch: seaError("bundling the CLI failed"),
  });

  const blob = path.join(options.out, "sea-prep.blob");
  const config = path.join(options.out, "sea-config.json");
  yield* fs
    .writeFileString(
      config,
      JSON.stringify({
        main: bundle,
        output: blob,
        disableExperimentalSEAWarning: true,
        // Dependencies load node:sqlite, which still warns on Node 24; the npm build shows no such noise.
        execArgv: ["--disable-warning=ExperimentalWarning"],
        // Code caches and snapshots load only on the machine that made them; keep the blob portable.
        useCodeCache: false,
        useSnapshot: false,
        assets: { "keyring.node": keyringAddon },
      }),
    )
    .pipe(Effect.mapError(seaError(`cannot write ${config}`)));
  yield* Process.run(process.execPath, ["--experimental-sea-config", config]);

  const executable = path.join(binDir, executableName(asset));
  yield* fs
    .copyFile(process.execPath, executable)
    .pipe(Effect.mapError(seaError(`cannot copy Node to ${executable}`)));
  const macos = process.platform === "darwin";
  if (macos) {
    yield* Process.run("codesign", ["--remove-signature", executable]);
  }
  const blobBytes = yield* fs.readFile(blob).pipe(Effect.mapError(seaError(`cannot read ${blob}`)));
  yield* Effect.tryPromise({
    try: () =>
      inject(executable, "NODE_SEA_BLOB", blobBytes, {
        sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
        ...(macos ? { machoSegmentName: "NODE_SEA" } : {}),
      }),
    catch: seaError(`injecting the blob into ${executable} failed`),
  });
  if (macos) {
    yield* Process.run("codesign", ["--sign", "-", executable]);
  }

  const reported = (yield* Process.run(executable, ["--version"], { capture: true })).trim();
  if (!reported.includes(version)) {
    return yield* new SeaError({
      message: `${executable} --version printed "${reported}", expected ${version}`,
    });
  }
  return executable;
});

/**
 * Packs the executables under `from` (one directory per asset, as `buildExecutable` lays them
 * out) into one archive each in `to`, with a `SHA256SUMS` of the archives.
 */
export const packArchives = Effect.fn("Sea.packArchives")(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs
    .makeDirectory(to, { recursive: true })
    .pipe(Effect.mapError(seaError(`cannot create ${to}`)));
  const assets = yield* fs
    .readDirectory(from)
    .pipe(Effect.mapError(seaError(`cannot list ${from}`)));
  if (assets.length === 0) {
    return yield* new SeaError({ message: `no executables in ${from}` });
  }
  const archives: Array<{ name: string; bytes: Uint8Array }> = [];
  for (const asset of assets.toSorted()) {
    const dir = path.join(from, asset);
    const executable = executableName(asset);
    const archive = path.join(to, archiveName(asset));
    if (asset.startsWith("windows-")) {
      yield* Process.run("zip", ["-9", "-q", archive, executable], { cwd: dir });
    } else {
      // Artifact downloads drop the executable bit; the tarball carries it again.
      yield* fs
        .chmod(path.join(dir, executable), 0o755)
        .pipe(Effect.mapError(seaError(`cannot chmod ${executable} in ${dir}`)));
      yield* Process.run("tar", ["-czf", archive, "-C", dir, executable]);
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
