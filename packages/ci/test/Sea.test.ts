import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Digest } from "effect/crypto";

import * as Sea from "../src/Sea.ts";

describe("archiveName", () => {
  it("ships Windows as a zip and the rest as tarballs", () => {
    assert.strictEqual(Sea.archiveName("windows-x64"), "t3cli-windows-x64.zip");
    assert.strictEqual(Sea.archiveName("macos-arm64"), "t3cli-macos-arm64.tar.gz");
  });
});

describe("checksums", () => {
  it.effect("lists each file in sha256sum's format", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* Sea.checksums([{ name: "a.tar.gz", bytes: new TextEncoder().encode("abc") }]),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  a.tar.gz\n",
      );
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
