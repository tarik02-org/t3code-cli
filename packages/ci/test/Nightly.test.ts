import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as GitHub from "../src/GitHub.ts";
import type { PackageVersion, Release } from "../src/GitHub.ts";
import * as Registry from "../src/Registry.ts";
import * as Nightly from "../src/Nightly.ts";

const now = DateTime.makeUnsafe("2026-12-08T09:05:07.123Z");

describe("stamp", () => {
  it("writes UTC as YYYYMMDDHHmmss", () => {
    assert.strictEqual(Nightly.stamp(now), "20261208090507");
  });
});

describe("nightlyVersion", () => {
  it.effect("takes the next patch of a released version", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* Nightly.nightlyVersion("0.19.0", now),
        "0.19.1-nightly.20261208090507",
      );
    }),
  );

  it.effect("keeps a snapshot version changesets made", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* Nightly.nightlyVersion("0.20.0-nightly.20261208090000", now),
        "0.20.0-nightly.20261208090000",
      );
    }),
  );

  it.effect("fails on a version that is not semver", () =>
    Effect.gen(function* () {
      const exit = yield* Nightly.nightlyVersion("1.2", now).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
    }),
  );
});

const release = (id: number, tag: string): Release => ({
  id,
  tag_name: tag,
  html_url: "",
  prerelease: tag.includes("-nightly."),
  created_at: DateTime.makeUnsafe(Date.UTC(2026, 11, 8, id)),
  upload_url: "",
  assets: [],
});

describe("staleReleases", () => {
  it("picks the nightly releases but the newest", () => {
    const releases = [
      release(3, "t3code-cli@0.19.1-nightly.20261208030000"),
      release(1, "t3code-cli@0.19.1-nightly.20261208010000"),
      release(2, "t3code-cli@0.19.1-nightly.20261208020000"),
      release(0, "t3code-cli@0.19.0"),
      release(4, "gateway-v0.8.1"),
      release(5, "@tarik02/t3code-client@0.1.0"),
    ];
    assert.deepStrictEqual(
      Nightly.staleReleases(releases, 2).map((picked) => picked.id),
      [1],
    );
  });
});

const image = (id: number, tags: ReadonlyArray<string>): PackageVersion => ({
  id,
  name: `sha256:${id}`,
  created_at: DateTime.makeUnsafe(Date.UTC(2026, 11, 8, id)),
  metadata: { container: { tags } },
});

const unused = () => Effect.die("not used by pruneImages");

describe("pruneImages", () => {
  it.effect("deletes stale indexes and the children no kept index lists", () =>
    Effect.gen(function* () {
      const deleted: Array<number> = [];
      const github = GitHub.GitHub.of({
        repository: { owner: "acme", name: "tools" },
        packageVersions: () =>
          Effect.succeed([
            image(20, ["nightly", "nightly-new"]),
            image(10, ["nightly-old"]),
            image(1, []),
            image(2, []),
          ]),
        deletePackageVersion: (_name, id) => Effect.sync(() => void deleted.push(id)),
        releaseByTag: unused,
        releases: unused(),
        createRelease: unused,
        updateRelease: unused,
        deleteRelease: unused,
        uploadAsset: unused,
        deleteAsset: unused,
        setTag: unused,
        deleteTag: unused,
      });
      // The old nightly lists sha256:1 and sha256:2; the new one, unchanged, shares sha256:2.
      const registry = Registry.Registry.of({
        childDigests: (_image, digest) =>
          Effect.succeed(
            digest === "sha256:10"
              ? ["sha256:1", "sha256:2"]
              : digest === "sha256:20"
                ? ["sha256:2"]
                : [],
          ),
      });
      yield* Nightly.pruneImages(1).pipe(
        Effect.provideService(GitHub.GitHub, github),
        Effect.provideService(Registry.Registry, registry),
      );
      assert.deepStrictEqual(deleted, [10, 1]);
    }),
  );
});
