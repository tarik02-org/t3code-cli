// t3cli as a single executable for the platform this runs on, with Node's SEA feature: pack's
// `exe` bundles the CLI and every dependency into one CommonJS file and builds it into a copy of
// the running Node with `node --build-sea`, as dist-sea/t3cli (t3cli.exe on Windows). The keyring
// addon rides along as an SEA asset (see src/sea/keyring.ts), so each platform builds its own.
// Not a `vp pack` config: vite.config.ts is the npm build; packages/ci runs this one.

import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig } from "vite-plus";

import packageJson from "./package.json" with { type: "json" };

/** The `@napi-rs/keyring-<target>` package that holds each platform's addon. */
const keyringTargets: Readonly<Record<string, string>> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-arm64": "linux-arm64-gnu",
  "linux-x64": "linux-x64-gnu",
  "win32-arm64": "win32-arm64-msvc",
  "win32-x64": "win32-x64-msvc",
};

function keyringAddon(): string {
  const target = keyringTargets[`${process.platform}-${process.arch}`];
  if (target === undefined) {
    throw new Error(`no keyring addon for ${process.platform}-${process.arch}`);
  }
  const keyring = createRequire(
    createRequire(import.meta.url).resolve("@napi-rs/keyring/package.json"),
  );
  const dir = dirname(keyring.resolve(`@napi-rs/keyring-${target}/package.json`));
  const addon = readdirSync(dir).find((name) => name.endsWith(".node"));
  if (addon === undefined) {
    throw new Error(`no .node file in ${dir}`);
  }
  return join(dir, addon);
}

export default defineConfig({
  pack: {
    entry: { t3cli: "src/bin.ts" },
    outDir: "dist-sea/bundle",
    format: "cjs",
    platform: "node",
    hash: false,
    dts: false,
    logLevel: "warn",
    // Everything goes in, the keyring addon as the stand-in that reads it from the SEA.
    deps: { alwaysBundle: () => true, onlyBundle: false },
    alias: { "@napi-rs/keyring": join(import.meta.dirname, "src/sea/keyring.ts") },
    define: { T3CLI_VERSION: JSON.stringify(packageJson.version) },
    // Some dependencies read import.meta, which a CommonJS bundle has none of; they cope with it empty.
    checks: { emptyImportMeta: false },
    outputOptions: { codeSplitting: false },
    exe: {
      fileName: "t3cli",
      outDir: "dist-sea",
      seaConfig: {
        // Dependencies load node:sqlite, which still warns; the npm build shows no such noise.
        execArgv: ["--disable-warning=ExperimentalWarning"],
        // Code caches and snapshots load only on the machine that made them; keep it portable.
        useCodeCache: false,
        useSnapshot: false,
        assets: { "keyring.node": keyringAddon() },
      },
    },
  },
});
