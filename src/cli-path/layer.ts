import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { isSea } from "node:sea";

import { CliPath } from "./service.ts";

const makeCliPath = Effect.sync(() =>
  isSea()
    ? // A single executable is the CLI itself; Node adds the entry point to its argv on its own.
      CliPath.of({ executable: process.execPath, args: [] })
    : CliPath.of({ executable: process.execPath, args: [process.argv[1] ?? "dist/bin.js"] }),
);

export const NodeCliPathLayer = Layer.effect(CliPath, makeCliPath);
