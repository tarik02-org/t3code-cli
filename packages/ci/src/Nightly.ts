// A pre-release of t3cli for every commit on master: `t3code-cli@<version>-nightly.<time>`,
// so mise lists nightlies as versions with `prerelease=true`, and only the newest few stay.
// The gateway's nightly images (`:nightly`, `:nightly-<commit>`) are pruned the same way.

import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitHub from "./GitHub.ts";
import * as ImageVersions from "./ImageVersions.ts";
import * as Registry from "./Registry.ts";
import * as Repository from "./Repository.ts";

/** A version string that is not `major.minor.patch` with an optional pre-release. */
export class InvalidVersion extends Schema.TaggedError<InvalidVersion>()("InvalidVersion", {
  version: Schema.String,
}) {
  override get message(): string {
    return `${this.version} is not a semver version`;
  }
}

/** `YYYYMMDDHHmmss` in UTC, as changesets writes `{datetime}` in a snapshot version. */
export const stamp = (now: DateTime.Utc): string =>
  DateTime.formatIso(now)
    .replace(/\.\d+Z$/, "")
    .replaceAll(/[-:T]/g, "");

/**
 * The nightly version of a package at `version`: a snapshot version changesets already made is
 * kept; a released version gets the next patch, so the nightly sorts after it.
 */
export const nightlyVersion = (version: string, now: DateTime.Utc) =>
  Effect.gen(function* () {
    if (version.includes("-nightly.")) {
      return version;
    }
    const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
    if (match === null) {
      return yield* new InvalidVersion({ version });
    }
    const [, major, minor, patch] = match;
    return `${major}.${minor}.${Number(patch) + 1}-nightly.${stamp(now)}`;
  });

export const releaseTag = (version: string): string => `t3code-cli@${version}`;

const nightlyTag = /^t3code-cli@[^@]+-nightly\./;

/** The nightly releases but the `keep` newest. */
export const staleReleases = (
  releases: ReadonlyArray<GitHub.Release>,
  keep: number,
): ReadonlyArray<GitHub.Release> =>
  releases
    .filter((release) => nightlyTag.test(release.tag_name))
    .toSorted((a, b) => DateTime.toEpochMillis(b.created_at) - DateTime.toEpochMillis(a.created_at))
    .slice(keep);

const CliPackage = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/** The nightly version of the CLI package in `cli`, as `changeset version --snapshot` left it. */
export const cliVersion = Effect.fn("Nightly.cliVersion")(function* (cli: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { version } = yield* fs
    .readFileString(path.join(cli, "package.json"))
    .pipe(Effect.flatMap(Schema.decodeEffect(CliPackage)));
  return yield* nightlyVersion(version, yield* DateTime.now);
});

/** Publishes the commit's nightly release with the files in `assets`. */
export const publish = Effect.fn("Nightly.publish")(function* (options: {
  readonly sha: string;
  readonly version: string;
  readonly assets: string;
}) {
  const github = yield* GitHub.GitHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tag = releaseTag(options.version);
  const repo = `${github.repository.owner}/${github.repository.name}`;
  yield* github.setTag(tag, options.sha);
  const release = yield* github.createRelease(tag, {
    name: `t3cli ${options.version}`,
    body: [
      `Nightly build of master at ${options.sha}. Only the newest nightlies are kept.`,
      "",
      `Unpack the archive for your platform; \`SHA256SUMS\` lists their hashes. With mise: \`mise use 'github:${repo}[version_prefix=t3code-cli@,prerelease=true]@${options.version}'\`.`,
    ].join("\n"),
    prerelease: true,
  });
  for (const name of (yield* fs.readDirectory(options.assets)).toSorted()) {
    yield* Console.log(`uploading ${name}`);
    yield* github.uploadAsset(release, name, yield* fs.readFile(path.join(options.assets, name)));
  }
  yield* Console.log(release.html_url);
});

/** Deletes the nightly releases, and their tags, but the `keep` newest. */
export const pruneReleases = Effect.fn("Nightly.pruneReleases")(function* (keep: number) {
  const github = yield* GitHub.GitHub;
  for (const release of staleReleases(yield* github.releases, keep)) {
    yield* Console.log(`deleting release ${release.tag_name}`);
    yield* github.deleteRelease(release.id);
    yield* github.deleteTag(release.tag_name);
  }
});

/**
 * Deletes the gateway's nightly images but the `keep` newest, each with the untagged platform
 * images and attestations its index lists.
 */
export const pruneImages = Effect.fn("Nightly.pruneImages")(function* (keep: number) {
  const github = yield* GitHub.GitHub;
  const registry = yield* Registry.Registry;
  const packageName = Repository.gatewayPackage(github.repository);
  const image = `${github.repository.owner}/${packageName}`.toLowerCase();
  const versions = yield* github.packageVersions(packageName);
  const stale = ImageVersions.staleNightlies(versions, keep);
  // An unchanged image builds the same platform manifests, so a kept index (a newer nightly, a
  // release, a preview) can list a child of a stale one; those children stay.
  const kept = versions.filter(
    (version) => version.metadata.container.tags.length > 0 && !stale.includes(version),
  );
  const keptChildren = new Set<string>();
  for (const version of kept) {
    for (const digest of yield* registry.childDigests(image, version.name)) {
      keptChildren.add(digest);
    }
  }
  for (const version of stale) {
    // Read before the index goes; its children are found through it.
    const children = ImageVersions.childrenOf(
      versions,
      yield* registry.childDigests(image, version.name),
    ).filter((child) => !keptChildren.has(child.name));
    yield* Console.log(
      `deleting ${packageName}@${version.name} (${version.metadata.container.tags.join(", ")})`,
    );
    yield* github.deletePackageVersion(packageName, version.id);
    for (const child of children) {
      yield* github.deletePackageVersion(packageName, child.id);
    }
  }
});
