import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import packageJson from "./package.json" with { type: "json" };

/** The package's entry points, one per module: `./connection` builds `src/connection.ts`. */
const entry = Object.fromEntries(
  Object.entries(packageJson.exports)
    .filter(([subpath]) => subpath !== "./package.json")
    .map(([subpath, source]) => [subpath.slice(2), source]),
);

export default defineConfig({
  test: { environment: "node", include: ["src/**/*.test.ts"] },
  pack: {
    entry,
    deps: {
      // Effect is the host's: bundling it would give the host's and this package's values
      // different identities. Everything else, upstream T3 Code included, goes in the bundle.
      neverBundle: [/^effect(\/|$)/, /^@effect\//],
      alwaysBundle: [/./],
      onlyBundle: false,
      dts: {
        // Upstream ships no declarations of its own, and its types use those of gt-i18n (General
        // Translation), whose code is bundled too: none of them is left for a host to install.
        alwaysBundle: /^(@t3tools\/|gt-i18n$|generaltranslation(\/|$)|@generaltranslation\/)/,
        neverBundle: true,
      },
    },
    dts: {
      eager: true,
      tsconfig: "tsconfig.dts.json",
    },
    // An external import whose bindings tree-shaking removed stays as a bare `import "x"`, which
    // would make hosts install it (General Translation's valibot); none of them is needed for its
    // side effects.
    treeshake: { moduleSideEffects: "no-external" },
    fixedExtension: false,
    format: "esm",
    hash: false,
    nodeProtocol: true,
    outputOptions: {
      codeSplitting: {
        groups: [
          {
            // Declarations bundled from dependencies end in `.d.mts` or `.d.cts`, as gt-i18n's do.
            name: (id) => (/\.d\.[cm]?ts$/.test(id) ? "shared.d" : "shared"),
            minShareCount: 2,
          },
        ],
      },
    },
    sourcemap: false,
  },
});
