import { assert, describe, it } from "@effect/vitest";

import * as Sea from "../src/Sea.ts";

describe("assetName", () => {
  it("names each supported platform in mise's words", () => {
    assert.strictEqual(Sea.assetName("linux", "x64"), "linux-x64");
    assert.strictEqual(Sea.assetName("linux", "arm64"), "linux-arm64");
    assert.strictEqual(Sea.assetName("darwin", "arm64"), "macos-arm64");
    assert.strictEqual(Sea.assetName("win32", "x64"), "windows-x64");
  });

  it("has no name for a platform it does not build", () => {
    assert.strictEqual(Sea.assetName("freebsd", "x64"), undefined);
    assert.strictEqual(Sea.assetName("linux", "ia32"), undefined);
  });
});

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
