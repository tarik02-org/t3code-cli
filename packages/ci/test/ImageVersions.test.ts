import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import type { PackageVersion } from "../src/GitHub.ts";
import * as ImageVersions from "../src/ImageVersions.ts";

/** A version pushed `id` hours into 2026-12-08: a higher id is newer. */
const version = (id: number, tags: ReadonlyArray<string>): PackageVersion => ({
  id,
  name: `sha256:${id}`,
  created_at: DateTime.makeUnsafe(Date.UTC(2026, 11, 8, id)),
  metadata: { container: { tags } },
});

describe("previews", () => {
  it("picks the images tagged only as previews of that pull request", () => {
    const versions = [
      version(1, ["pr-5"]),
      version(2, ["pr-5-abc123"]),
      version(3, ["pr-5", "latest"]),
      version(4, ["pr-50"]),
      version(5, ["pr-6"]),
      version(6, []),
      version(7, ["0.8.1"]),
    ];
    assert.deepStrictEqual(
      ImageVersions.previews(versions, 5).map((picked) => picked.id),
      [1, 2],
    );
  });
});

describe("staleNightlies", () => {
  it("picks the nightly-only images but the newest", () => {
    const versions = [
      version(4, ["nightly", "nightly-ddd"]),
      version(3, ["nightly-ccc"]),
      version(2, ["nightly-bbb"]),
      version(5, ["0.8.1"]),
      version(1, ["nightly-aaa", "0.9.0"]),
      version(6, []),
    ];
    assert.deepStrictEqual(
      ImageVersions.staleNightlies(versions, 1).map((picked) => picked.id),
      [3, 2],
    );
  });
});

describe("childrenOf", () => {
  it("picks the untagged versions an index lists", () => {
    const versions = [version(1, []), version(2, []), version(3, ["nightly-ccc"])];
    assert.deepStrictEqual(
      ImageVersions.childrenOf(versions, ["sha256:1", "sha256:3"]).map((picked) => picked.id),
      [1],
    );
  });
});
