import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import packageJson from "./package.json" with { type: "json" };
import clientRuntimePackageJson from "./upstream-t3code/packages/client-runtime/package.json" with { type: "json" };
import sharedPackageJson from "./upstream-t3code/packages/shared/package.json" with { type: "json" };

/** An export's file: a bare string, or its entry under `condition`. */
function exportPath(
  conditions: string | Readonly<Record<string, string>>,
  condition: string,
): string {
  if (typeof conditions === "string") {
    return conditions;
  }
  const path = conditions[condition];
  if (path === undefined) {
    throw new Error(`export has no "${condition}" condition`);
  }
  return path;
}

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
    include: ["src/**/*.test.ts", "packages/ci/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "upstream-t3code/**"],
  },
  pack: {
    define: {
      T3CLI_VERSION: JSON.stringify(packageJson.version),
    },
    entry: {
      bin: "src/bin.ts",
      index: "src/index.ts",
      application: "src/application/index.ts",
      auth: "src/auth/index.ts",
      config: "src/config/index.ts",
      cli: "src/cli/index.ts",
      connection: "src/connection/index.ts",
      contracts: "src/contracts/index.ts",
      node: "src/node/index.ts",
      orchestration: "src/orchestration/index.ts",
      rpc: "src/rpc/index.ts",
      runtime: "src/runtime/index.ts",
      t3tools: "src/t3tools/index.ts",
      ...Object.fromEntries(
        Object.entries(clientRuntimePackageJson.exports).map(([subpath, conditions]) => [
          `client-runtime/${subpath.slice(2)}`,
          `upstream-t3code/packages/client-runtime/${exportPath(conditions, "default").slice(2)}`,
        ]),
      ),
      ...Object.fromEntries(
        Object.entries(sharedPackageJson.exports).map(([subpath, conditions]) => [
          `shared/${subpath.slice(2)}`,
          `upstream-t3code/packages/shared/${exportPath(conditions, "import").slice(2)}`,
        ]),
      ),
    },
    deps: {
      alwaysBundle: shouldBundlePackDependency,
      dts: {
        alwaysBundle: /^@t3tools\//,
        neverBundle: true,
      },
      onlyBundle: false,
    },
    dts: {
      eager: true,
      tsconfig: "tsconfig.dts.json",
    },
    fixedExtension: false,
    format: "esm",
    hash: false,
    nodeProtocol: true,
    outputOptions: {
      codeSplitting: {
        groups: [
          {
            name: (id) => (id.endsWith(".d.ts") ? "shared.d" : "shared"),
            minShareCount: 2,
          },
        ],
      },
    },
    sourcemap: false,
  },
  fmt: {
    ignorePatterns: ["node_modules/**", "dist/**", "upstream-t3code/**", "packages/gateway/**"],
    semi: true,
    singleQuote: false,
    sortPackageJson: true,
    trailingComma: "all",
  },
  lint: {
    categories: {
      correctness: "error",
      perf: "error",
      suspicious: "error",
    },
    ignorePatterns: ["node_modules/**", "dist/**", "upstream-t3code/**", "packages/gateway/**"],
    options: {
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      curly: "error",
      "no-console": ["error", { allow: ["error"] }],
      "typescript/prefer-nullish-coalescing": "error",
      "typescript/strict-boolean-expressions": [
        "error",
        {
          allowAny: false,
          allowNullableBoolean: false,
          allowNullableEnum: false,
          allowNullableNumber: false,
          allowNullableObject: false,
          allowNullableString: false,
          allowNumber: false,
          allowString: false,
        },
      ],
    },
  },
});
