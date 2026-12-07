import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import packageJson from "./package.json" with { type: "json" };

function shouldBundlePackDependency(id: string): boolean {
  if (id === "@napi-rs/keyring" || id.startsWith("@napi-rs/keyring-")) {
    return false;
  }
  // CommonJS; a bundled `export * from "undici"` loses its named exports such as `Agent`.
  if (id === "undici" || id.startsWith("undici/")) {
    return false;
  }
  return true;
}

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
  },
  // t3cli is a command, not a library: one bundled entry, no declarations.
  pack: {
    define: {
      T3CLI_VERSION: JSON.stringify(packageJson.version),
    },
    entry: { bin: "src/bin.ts" },
    deps: {
      alwaysBundle: shouldBundlePackDependency,
      onlyBundle: false,
    },
    dts: false,
    fixedExtension: false,
    format: "esm",
    hash: false,
    nodeProtocol: true,
    outputOptions: { codeSplitting: false },
    sourcemap: false,
  },
});
