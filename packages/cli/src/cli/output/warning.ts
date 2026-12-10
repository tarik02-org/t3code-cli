import * as Effect from "effect/Effect";

import type { T3Output } from "./service.ts";

/**
 * Writes `warning: <message>` to stderr. A warning that cannot be written has nowhere else to go,
 * and the command it accompanies goes on, so a failed write is dropped.
 */
export const writeWarning = (output: T3Output["Service"], message: string) =>
  output
    .writeStderr(`warning: ${message}\n`)
    .pipe(Effect.catchTag("OutputError", () => Effect.void));
