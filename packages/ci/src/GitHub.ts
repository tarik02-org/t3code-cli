import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Repository from "./Repository.ts";

/** A version of a container package: one manifest, by digest, with the tags pointing at it. */
export const PackageVersion = Schema.Struct({
  id: Schema.Int,
  /** The manifest's digest, `sha256:…`. */
  name: Schema.String,
  created_at: Schema.DateTimeUtcFromString,
  metadata: Schema.Struct({
    container: Schema.Struct({ tags: Schema.Array(Schema.String) }),
  }),
});
export type PackageVersion = typeof PackageVersion.Type;

export const ReleaseAsset = Schema.Struct({ id: Schema.Int, name: Schema.String });
export type ReleaseAsset = typeof ReleaseAsset.Type;

export const Release = Schema.Struct({
  id: Schema.Int,
  tag_name: Schema.String,
  html_url: Schema.String,
  prerelease: Schema.Boolean,
  created_at: Schema.DateTimeUtcFromString,
  /** A URL template, `https://uploads.github.com/…/assets{?name,label}`. */
  upload_url: Schema.String,
  assets: Schema.Array(ReleaseAsset),
});
export type Release = typeof Release.Type;

export interface ReleaseFields {
  readonly name: string;
  readonly body: string;
  readonly prerelease: boolean;
}

/** What a GitHub REST API call fails with: a request that fails or answers other than 2xx, or a body that does not decode. */
export type GitHubError = HttpClientError.HttpClientError | Schema.SchemaError;

/** The repository's releases, tags and container packages, through GitHub's REST API. */
export class GitHub extends Context.Service<
  GitHub,
  {
    readonly repository: Repository.Repository;
    /** Every version of one of the owner's container packages, or none when it was never pushed. */
    readonly packageVersions: (
      packageName: string,
    ) => Effect.Effect<ReadonlyArray<PackageVersion>, GitHubError>;
    readonly deletePackageVersion: (
      packageName: string,
      id: number,
    ) => Effect.Effect<void, GitHubError>;
    readonly releaseByTag: (tag: string) => Effect.Effect<Option.Option<Release>, GitHubError>;
    /** Every release of the repository, all pages. */
    readonly releases: Effect.Effect<ReadonlyArray<Release>, GitHubError>;
    /** Creates a release on `tag`, which must exist. */
    readonly createRelease: (
      tag: string,
      fields: ReleaseFields,
    ) => Effect.Effect<Release, GitHubError>;
    readonly updateRelease: (id: number, fields: ReleaseFields) => Effect.Effect<void, GitHubError>;
    readonly deleteRelease: (id: number) => Effect.Effect<void, GitHubError>;
    readonly uploadAsset: (
      release: Release,
      name: string,
      bytes: Uint8Array,
    ) => Effect.Effect<void, GitHubError>;
    readonly deleteAsset: (id: number) => Effect.Effect<void, GitHubError>;
    /** Points the lightweight tag at `sha`, creating it or moving it there. */
    readonly setTag: (tag: string, sha: string) => Effect.Effect<void, GitHubError>;
    /** Deletes the tag; one that does not exist is no error. */
    readonly deleteTag: (tag: string) => Effect.Effect<void, GitHubError>;
  }
>()("@t3code-tools/ci/GitHub") {}

const Owner = Schema.Struct({ type: Schema.String });
const PackageVersions = Schema.Array(PackageVersion);
const Releases = Schema.Array(Release);

/** Recovers from an answer with one of `statuses`; any other failure stays. */
const onStatus =
  <B, E2, R2>(statuses: ReadonlyArray<number>, recover: () => Effect.Effect<B, E2, R2>) =>
  <A, R>(self: Effect.Effect<A, GitHubError, R>) =>
    self.pipe(
      Effect.catchReason(
        "HttpClientError",
        "StatusCodeError",
        (reason, error): Effect.Effect<B, E2 | HttpClientError.HttpClientError, R2> =>
          statuses.includes(reason.response.status) ? recover() : Effect.fail(error),
      ),
    );

export const makeGitHub = Effect.fn("makeGitHub")(function* () {
  const repository = yield* Repository.config;
  const token = yield* Repository.token;
  const apiUrl = yield* Config.String("GITHUB_API_URL").pipe(
    Config.withDefault("https://api.github.com"),
  );
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders({
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "t3code-tools-ci",
        }),
      ),
    ),
    HttpClient.filterStatusOk,
  );
  const url = (path: string) => `${apiUrl}/${path}`;
  const repo = `repos/${repository.owner}/${repository.name}`;

  const getJson = <A, I>(path: string, schema: Schema.Codec<A, I>) =>
    http.get(url(path)).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)));

  /** Every page of a list, following each response's `Link: <…>; rel="next"`. */
  const getAll = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<ReadonlyArray<A>, I>,
  ) {
    const items: Array<A> = [];
    let next = Option.some(url(path));
    while (Option.isSome(next)) {
      const response = yield* http.get(next.value);
      items.push(...(yield* HttpClientResponse.schemaBodyJson(schema)(response)));
      next = Option.map(HttpClientResponse.link(response, "next"), (link) => link.href);
    }
    return items;
  });

  // A user's packages and an organization's live under different paths.
  const packagesPath = yield* Effect.cached(
    getJson(`users/${repository.owner}`, Owner).pipe(
      Effect.map(
        (owner) =>
          `${owner.type === "Organization" ? "orgs" : "users"}/${repository.owner}/packages/container`,
      ),
    ),
  );
  const packagePath = (packageName: string) =>
    Effect.map(packagesPath, (path) => `${path}/${encodeURIComponent(packageName)}`);

  const packageVersions = (packageName: string) =>
    packagePath(packageName).pipe(
      Effect.flatMap((path) => getAll(`${path}/versions?per_page=100`, PackageVersions)),
      onStatus([404], () => Effect.succeed([])),
    );

  const deletePackageVersion = (packageName: string, id: number) =>
    packagePath(packageName).pipe(
      Effect.flatMap((path) => http.del(url(`${path}/versions/${id}`))),
      Effect.asVoid,
    );

  const releaseByTag = (tag: string) =>
    getJson(`${repo}/releases/tags/${encodeURIComponent(tag)}`, Release).pipe(
      Effect.map(Option.some),
      onStatus([404], () => Effect.succeed(Option.none())),
    );

  const releases = getAll(`${repo}/releases?per_page=100`, Releases);

  const createRelease = (tag: string, fields: ReleaseFields) =>
    HttpClientRequest.post(url(`${repo}/releases`)).pipe(
      HttpClientRequest.bodyJsonUnsafe({ tag_name: tag, ...fields }),
      http.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
    );

  const updateRelease = (id: number, fields: ReleaseFields) =>
    HttpClientRequest.patch(url(`${repo}/releases/${id}`)).pipe(
      HttpClientRequest.bodyJsonUnsafe(fields),
      http.execute,
      Effect.asVoid,
    );

  const deleteRelease = (id: number) => http.del(url(`${repo}/releases/${id}`)).pipe(Effect.asVoid);

  const uploadAsset = (release: Release, name: string, bytes: Uint8Array) =>
    HttpClientRequest.post(release.upload_url.replace(/\{.*\}$/, "")).pipe(
      HttpClientRequest.setUrlParam("name", name),
      HttpClientRequest.bodyUint8Array(bytes, "application/octet-stream"),
      http.execute,
      Effect.asVoid,
    );

  const deleteAsset = (id: number) =>
    http.del(url(`${repo}/releases/assets/${id}`)).pipe(Effect.asVoid);

  const tagRef = (tag: string) => `${repo}/git/refs/tags/${encodeURIComponent(tag)}`;

  // GitHub answers 422 "Reference does not exist" for a tag that was never made.
  const setTag = (tag: string, sha: string) =>
    HttpClientRequest.patch(url(tagRef(tag))).pipe(
      HttpClientRequest.bodyJsonUnsafe({ sha, force: true }),
      http.execute,
      onStatus([404, 422], () =>
        HttpClientRequest.post(url(`${repo}/git/refs`)).pipe(
          HttpClientRequest.bodyJsonUnsafe({ ref: `refs/tags/${tag}`, sha }),
          http.execute,
        ),
      ),
      Effect.asVoid,
    );

  const deleteTag = (tag: string) =>
    http.del(url(tagRef(tag))).pipe(
      Effect.asVoid,
      onStatus([404, 422], () => Effect.void),
    );

  return GitHub.of({
    repository,
    packageVersions,
    deletePackageVersion,
    releaseByTag,
    releases,
    createRelease,
    updateRelease,
    deleteRelease,
    uploadAsset,
    deleteAsset,
    setTag,
    deleteTag,
  });
});

export const GitHubLive = Layer.effect(GitHub, makeGitHub());
