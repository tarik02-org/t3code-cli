#!/usr/bin/env node

// Builds t3cli as a single executable for the platform it runs on, with Node's SEA feature: one
// CommonJS bundle of the CLI and every dependency, injected into a copy of this Node binary.
// The keyring addon rides along as an SEA asset (see src/sea/keyring.ts). SEA blobs only run on
// the Node build that made them, so each platform builds its own binary.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { inject } from "postject";
import { build } from "rolldown";

const root = resolve(import.meta.dirname, "..");
const outDir = join(root, "dist-sea");
const require = createRequire(import.meta.url);

const version: string = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

/** The `@napi-rs/keyring-<target>` package that holds this platform's addon. */
const keyringTargets: Record<string, string> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-arm64": "linux-arm64-gnu",
  "linux-x64": "linux-x64-gnu",
  "win32-arm64": "win32-arm64-msvc",
  "win32-x64": "win32-x64-msvc",
};
const platform = `${process.platform}-${process.arch}`;
const keyringTarget = keyringTargets[platform];
if (keyringTarget === undefined) {
  throw new Error(`no keyring addon for ${platform}`);
}
const keyringRequire = createRequire(require.resolve("@napi-rs/keyring/package.json"));
const keyringPackageDir = dirname(
  keyringRequire.resolve(`@napi-rs/keyring-${keyringTarget}/package.json`),
);
const keyringAddon = readdirSync(keyringPackageDir).find((name) => name.endsWith(".node"));
if (keyringAddon === undefined) {
  throw new Error(`no .node file in ${keyringPackageDir}`);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const bundle = join(outDir, "t3cli.cjs");
await build({
  cwd: root,
  input: join(root, "src/bin.ts"),
  platform: "node",
  resolve: {
    alias: { "@napi-rs/keyring": join(root, "src/sea/keyring.ts") },
  },
  transform: {
    define: { T3CLI_VERSION: JSON.stringify(version) },
  },
  output: {
    file: bundle,
    format: "cjs",
    codeSplitting: false,
  },
});

const blob = join(outDir, "sea-prep.blob");
const config = join(outDir, "sea-config.json");
writeFileSync(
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
    assets: { "keyring.node": join(keyringPackageDir, keyringAddon) },
  }),
);
execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });

const executable = join(outDir, process.platform === "win32" ? "t3cli.exe" : "t3cli");
copyFileSync(process.execPath, executable);
if (process.platform === "darwin") {
  execFileSync("codesign", ["--remove-signature", executable], { stdio: "inherit" });
}
await inject(executable, "NODE_SEA_BLOB", readFileSync(blob), {
  sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
  ...(process.platform === "darwin" ? { machoSegmentName: "NODE_SEA" } : {}),
});
if (process.platform === "darwin") {
  execFileSync("codesign", ["--sign", "-", executable], { stdio: "inherit" });
}

const reported = execFileSync(executable, ["--version"], { encoding: "utf8" }).trim();
if (!reported.includes(version)) {
  throw new Error(`${executable} --version printed "${reported}", expected ${version}`);
}
process.stdout.write(`built ${executable} (${reported}) for ${platform}\n`);
