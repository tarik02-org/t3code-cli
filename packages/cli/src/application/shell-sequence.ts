import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";

import { T3Orchestration } from "@t3code-tools/client/orchestration/service.ts";
import { RpcError } from "@t3code-tools/client/rpc/error.ts";

export function waitForShellSequence(input: { readonly sequence: number }) {
  return Effect.gen(function* () {
    const orchestration = yield* T3Orchestration;
    const sequence = yield* orchestration.watchShellSequence().pipe(
      Stream.filter((snapshotSequence) => snapshotSequence >= input.sequence),
      Stream.runHead,
      Effect.scoped,
    );
    if (Option.isNone(sequence)) {
      return yield* Effect.fail(
        new RpcError({
          message: `shell stream ended before sequence ${input.sequence}`,
          method: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        }),
      );
    }
    return yield* Effect.void;
  });
}
