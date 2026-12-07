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
