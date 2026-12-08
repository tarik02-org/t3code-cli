import * as DateTime from "effect/DateTime";

import type { PackageVersion } from "./GitHub.ts";

const previewTag = /^pr-(\d+)(?:-|$)/;

/** The pull request a preview tag (`pr-<number>`, `pr-<number>-<commit>`) is of. */
const previewOf = (tag: string): number | undefined => {
  const match = previewTag.exec(tag)?.[1];
  return match === undefined ? undefined : Number(match);
};

/**
 * The image versions that are previews of the pull request: tagged, and with every tag one of its
 * preview tags, so an image also tagged otherwise (a release, `latest`) stays.
 */
export const previews = (
  versions: ReadonlyArray<PackageVersion>,
  pullRequest: number,
): ReadonlyArray<PackageVersion> =>
  versions.filter((version) => {
    const tags = version.metadata.container.tags;
    return tags.length > 0 && tags.every((tag) => previewOf(tag) === pullRequest);
  });

const isNightlyTag = (tag: string) => tag === "nightly" || tag.startsWith("nightly-");

/**
 * The nightly images (`:nightly`, `:nightly-<commit>`) but the `keep` newest. As with previews,
 * an image that also has another tag stays.
 */
export const staleNightlies = (
  versions: ReadonlyArray<PackageVersion>,
  keep: number,
): ReadonlyArray<PackageVersion> =>
  versions
    .filter((version) => {
      const tags = version.metadata.container.tags;
      return tags.length > 0 && tags.every(isNightlyTag);
    })
    .toSorted((a, b) => DateTime.toEpochMillis(b.created_at) - DateTime.toEpochMillis(a.created_at))
    .slice(keep);

/**
 * The untagged versions among an index's manifests: its platform images and attestations, which
 * ghcr.io lists as versions of their own and which go with it.
 */
export const childrenOf = (
  versions: ReadonlyArray<PackageVersion>,
  digests: ReadonlyArray<string>,
): ReadonlyArray<PackageVersion> =>
  versions.filter(
    (version) => version.metadata.container.tags.length === 0 && digests.includes(version.name),
  );
