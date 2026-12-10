// The DPoP proof key, as `apps/web/src/cloud/dpop.ts` makes it, on Node's WebCrypto. The web app
// keeps its key in IndexedDB; here it lives as long as the layer, so key-bound (DPoP) credentials
// do not survive a restart, and bearer credentials are unaffected.

import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { DpopPublicJwk } from "@t3tools/shared/dpopCommon";
import * as CryptoError from "effect/crypto/CryptoError";
import * as Digest from "effect/crypto/Digest";
import * as KeyFormat from "effect/crypto/KeyFormat";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class DpopKeyError extends Schema.TaggedError<DpopKeyError>()("DpopKeyError", {
  message: Schema.String,
  cause: Schema.Union([
    Schema.instanceOf(CryptoError.CryptoError),
    Schema.instanceOf(Schema.SchemaError),
  ]),
}) {}

/** The WebCrypto services client-runtime signs, hashes and draws random ids with. */
export const layerCrypto = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

const makeProofKey = Effect.gen(function* () {
  const signature = yield* Signature.Signature;
  const keyPair = yield* signature.generateKeyPair(Signature.ecdsaP256);
  const publicJwk = yield* KeyFormat.encode(KeyFormat.jwk, keyPair.publicKey).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DpopPublicJwk)),
  );
  return {
    publicJwk,
    sign: (signingInput) =>
      signature
        .sign(keyPair.privateKey, signingInput)
        .pipe(
          Effect.mapError(
            (cause) =>
              new DpopProof.DpopProofError({ message: "Could not sign DPoP proof.", cause }),
          ),
        ),
  } satisfies DpopProof.DpopProofKey;
}).pipe(
  Effect.mapError(
    (cause) => new DpopKeyError({ message: "Could not create DPoP proof key.", cause }),
  ),
);

/** Signs DPoP proofs with a P-256 key made when the layer is built. */
export const layerSigner = Layer.effect(
  ManagedRelay.ManagedRelayDpopSigner,
  Effect.gen(function* () {
    const key = yield* makeProofKey;
    const thumbprint = yield* DpopProof.thumbprint(key.publicJwk);
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    return ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed(thumbprint),
      createProof: (input) =>
        DpopProof.createProof({ ...input, key }).pipe(
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(Digest.Digest, digest),
          Effect.mapError(
            (cause) =>
              new ManagedRelay.ManagedRelayDpopProofCreationError({
                method: input.method,
                url: input.url,
                cause,
              }),
          ),
        ),
    });
  }),
);
