import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/main.ts"],
    // `packaging/container/s6/gateway/run` launches `packages/server/dist/src/main.js`.
    outDir: "dist/src",
    platform: "node",
    target: "node26",
    fixedExtension: false,
    dts: false,
    deps: {
      // The runtime image ships no node_modules.
      alwaysBundle: [/./],
      onlyBundle: false,
    },
  },
});
