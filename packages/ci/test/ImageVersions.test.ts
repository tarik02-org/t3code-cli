import { assert, describe, it } from "@effect/vitest";

import type { PackageVersion } from "../src/GitHub.ts";
import * as ImageVersions from "../src/ImageVersions.ts";

const version = (id: number, tags: ReadonlyArray<string>): PackageVersion => ({
  id,
  name: `sha256:${id}`,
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
