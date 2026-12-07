import { assert, describe, it } from "@effect/vitest";

import * as Sea from "../src/Sea.ts";

describe("archiveName", () => {
  it("ships Windows as a zip and the rest as tarballs", () => {
    assert.strictEqual(Sea.archiveName("windows-x64"), "t3cli-windows-x64.zip");
    assert.strictEqual(Sea.archiveName("macos-arm64"), "t3cli-macos-arm64.tar.gz");
  });
});

describe("checksums", () => {
  it("lists each file in sha256sum's format", () => {
    assert.strictEqual(
      Sea.checksums([{ name: "a.tar.gz", bytes: new TextEncoder().encode("abc") }]),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  a.tar.gz\n",
    );
  });
});
