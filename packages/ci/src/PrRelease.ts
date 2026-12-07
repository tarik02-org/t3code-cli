// Each same-repo pull request keeps a pre-release named pr-<number>, holding the t3cli archives
// built from its head and pointing at the PR's gateway image; it goes when the PR closes.

import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitHub from "./GitHub.ts";
import * as ImageVersions from "./ImageVersions.ts";
import * as Repository from "./Repository.ts";

export class PrReleaseError extends Schema.TaggedError<PrReleaseError>()("PrReleaseError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const tagOf = (pullRequest: number): string => `pr-${pullRequest}`;

export const imageOf = (repository: Repository.Repository, pullRequest: number): string =>
  `ghcr.io/${repository.owner}/${Repository.gatewayPackage(repository)}:${tagOf(pullRequest)}`.toLowerCase();

export const notes = (options: {
  readonly repository: Repository.Repository;
  readonly pullRequest: number;
  readonly sha: string;
}): string => {
  const repo = `${options.repository.owner}/${options.repository.name}`;
  const tag = tagOf(options.pullRequest);
  return [
    `Pre-release for #${options.pullRequest}, built from ${options.sha}. It is rebuilt on every push and deleted when the PR closes.`,
    "",
    `**t3cli**: unpack the archive for your platform; \`SHA256SUMS\` lists their hashes. The macOS build is ad-hoc signed only, so it may need \`xattr -d com.apple.quarantine t3cli\`. With mise: \`mise use 'github:${repo}[prerelease=true]@${tag}'\`.`,
    "",
    `**Gateway image**: \`docker pull ${imageOf(options.repository, options.pullRequest)}\``,
  ].join("\n");
};

/**
 * Creates or updates the pull request's pre-release at `sha` with the files in `assets`, replacing
 * files of the same name and deleting the ones this build no longer makes.
 */
export const publish = Effect.fn("PrRelease.publish")(function* (options: {
  readonly pullRequest: number;
  readonly sha: string;
  readonly assets: string;
}) {
  const github = yield* GitHub.GitHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tag = tagOf(options.pullRequest);
  const fields: GitHub.ReleaseFields = {
    name: `PR #${options.pullRequest}`,
    body: notes({
      repository: github.repository,
      pullRequest: options.pullRequest,
      sha: options.sha,
    }),
    prerelease: true,
  };

  const names = yield* fs
    .readDirectory(options.assets)
    .pipe(
      Effect.mapError(
        (cause) => new PrReleaseError({ message: `cannot list ${options.assets}`, cause }),
      ),
    );
  // A release stays on the commit its tag names, so the tag moves to the new head first.
  yield* github.setTag(tag, options.sha);
  const release = yield* github.releaseByTag(tag).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => github.createRelease(tag, fields),
        onSome: (existing) => github.updateRelease(existing.id, fields).pipe(Effect.as(existing)),
      }),
    ),
  );

  for (const name of names.toSorted()) {
    const file = path.join(options.assets, name);
    const bytes = yield* fs
      .readFile(file)
      .pipe(
        Effect.mapError((cause) => new PrReleaseError({ message: `cannot read ${file}`, cause })),
      );
    const existing = release.assets.find((asset) => asset.name === name);
    if (existing !== undefined) {
      yield* github.deleteAsset(existing.id);
    }
    yield* Console.log(`uploading ${name}`);
    yield* github.uploadAsset(release, name, bytes);
  }
  for (const stale of release.assets.filter((asset) => !names.includes(asset.name))) {
    yield* Console.log(`deleting ${stale.name}, which this build no longer makes`);
    yield* github.deleteAsset(stale.id);
  }
  yield* Console.log(release.html_url);
});

/** Deletes the pull request's pre-release, its tag and its gateway images. */
export const remove = Effect.fn("PrRelease.remove")(function* (pullRequest: number) {
  const github = yield* GitHub.GitHub;
  const tag = tagOf(pullRequest);

  const release = yield* github.releaseByTag(tag);
  if (Option.isSome(release)) {
    yield* Console.log(`deleting release ${tag}`);
    yield* github.deleteRelease(release.value.id);
  }
  yield* github.deleteTag(tag);

  const packageName = Repository.gatewayPackage(github.repository);
  const images = ImageVersions.previews(yield* github.packageVersions(packageName), pullRequest);
  for (const image of images) {
    yield* Console.log(
      `deleting ${packageName}@${image.name} (${image.metadata.container.tags.join(", ")})`,
    );
    yield* github.deletePackageVersion(packageName, image.id);
  }
});
