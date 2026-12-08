import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { CommandId } from "@tarik02/t3code-client/contracts";

/** Prefixed so commands from the CLI are recognizable in server logs. */
export const makeCommandId = Effect.fn("makeCommandId")(function* (kind: string) {
  const crypto = yield* SecureRandom.SecureRandom;
  return CommandId.make(`t3cli:${kind}:${yield* crypto.uuidV4()}`);
});
