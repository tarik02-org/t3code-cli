import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ORCHESTRATION_V2_WS_METHODS } from "@tarik02/t3code-client/contracts";

import { T3CodeOrchestration } from "@tarik02/t3code-client/orchestration";
import { RpcError } from "@tarik02/t3code-client/rpc";

export function waitForShellSequence(input: { readonly sequence: number }) {
  return Effect.gen(function* () {
    const orchestration = yield* T3CodeOrchestration;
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
