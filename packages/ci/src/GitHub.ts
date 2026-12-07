import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Repository from "./Repository.ts";

/** A version of a container package: one manifest, by digest, with the tags pointing at it. */
export const PackageVersion = Schema.Struct({
  id: Schema.Int,
  /** The manifest's digest, `sha256:…`. */
  name: Schema.String,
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

/** A GitHub REST API request failed: unreachable, a status other than 2xx, or a body that does not decode. */
export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  request: Schema.String,
  status: Schema.optional(Schema.Finite),
  description: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `GitHub ${this.request} failed${status}: ${this.description}`;
  }
}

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

const describe = (request: HttpClientRequest.HttpClientRequest) =>
  `${request.method} ${request.url}`;

const isNotFound = (error: GitHubError) => error.status === 404;

export const make = Effect.fn("GitHub.make")(function* () {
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
  );
  const url = (path: string) => `${apiUrl}/${path}`;
  const repo = `repos/${repository.owner}/${repository.name}`;

  /** Sends the request and succeeds with a 2xx response; any other status fails with the body as description. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(request).pipe(
      Effect.mapError(
        (cause) =>
          new GitHubError({ request: describe(request), description: cause.message, cause }),
      ),
      Effect.filterOrElse(
        (response) => response.status >= 200 && response.status < 300,
        (response) =>
          response.text.pipe(
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((body) =>
              Effect.fail(
                new GitHubError({
                  request: describe(request),
                  status: response.status,
                  description: body,
                }),
              ),
            ),
          ),
      ),
    );

  const sendJson = <A, I>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
  ) =>
    send(request).pipe(
      Effect.flatMap((response) =>
        HttpClientResponse.schemaBodyJson(schema)(response).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubError({ request: describe(request), description: cause.message, cause }),
          ),
        ),
      ),
    );

  /** Every page of a list, following each response's `Link: <…>; rel="next"`. */
  const getAll = Effect.fnUntraced(function* <A, I>(
    path: string,
    schema: Schema.Codec<ReadonlyArray<A>, I>,
  ) {
    const items: Array<A> = [];
    let next = Option.some(url(path));
    while (Option.isSome(next)) {
      const request = HttpClientRequest.get(next.value);
      const response = yield* send(request);
      items.push(
        ...(yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubError({ request: describe(request), description: cause.message, cause }),
          ),
        )),
      );
      next = Option.map(HttpClientResponse.link(response, "next"), (link) => link.href);
    }
    return items;
  });

  // A user's packages and an organization's live under different paths.
  const packagesPath = yield* Effect.cached(
    sendJson(HttpClientRequest.get(url(`users/${repository.owner}`)), Owner).pipe(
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
      Effect.catchIf(isNotFound, () => Effect.succeed([])),
    );

  const deletePackageVersion = (packageName: string, id: number) =>
    packagePath(packageName).pipe(
      Effect.flatMap((path) => send(HttpClientRequest.delete(url(`${path}/versions/${id}`)))),
      Effect.asVoid,
    );

  const releaseByTag = (tag: string) =>
    sendJson(
      HttpClientRequest.get(url(`${repo}/releases/tags/${encodeURIComponent(tag)}`)),
      Release,
    ).pipe(
      Effect.map(Option.some),
      Effect.catchIf(isNotFound, () => Effect.succeed(Option.none())),
    );

  const createRelease = (tag: string, fields: ReleaseFields) =>
    HttpClientRequest.post(url(`${repo}/releases`)).pipe(
      HttpClientRequest.bodyJsonUnsafe({ tag_name: tag, ...fields }),
      (request) => sendJson(request, Release),
    );

  const updateRelease = (id: number, fields: ReleaseFields) =>
    HttpClientRequest.patch(url(`${repo}/releases/${id}`)).pipe(
      HttpClientRequest.bodyJsonUnsafe(fields),
      send,
      Effect.asVoid,
    );

  const deleteRelease = (id: number) =>
    send(HttpClientRequest.delete(url(`${repo}/releases/${id}`))).pipe(Effect.asVoid);

  const uploadAsset = (release: Release, name: string, bytes: Uint8Array) =>
    HttpClientRequest.post(release.upload_url.replace(/\{.*\}$/, "")).pipe(
      HttpClientRequest.setUrlParam("name", name),
      HttpClientRequest.bodyUint8Array(bytes, "application/octet-stream"),
      send,
      Effect.asVoid,
    );

  const deleteAsset = (id: number) =>
    send(HttpClientRequest.delete(url(`${repo}/releases/assets/${id}`))).pipe(Effect.asVoid);

  const tagRef = (tag: string) => `${repo}/git/refs/tags/${encodeURIComponent(tag)}`;

  const setTag = (tag: string, sha: string) =>
    HttpClientRequest.patch(url(tagRef(tag))).pipe(
      HttpClientRequest.bodyJsonUnsafe({ sha, force: true }),
      send,
      // GitHub answers 422 "Reference does not exist" for a tag that was never made.
      Effect.catchIf(
        (error) => error.status === 422 || error.status === 404,
        () =>
          HttpClientRequest.post(url(`${repo}/git/refs`)).pipe(
            HttpClientRequest.bodyJsonUnsafe({ ref: `refs/tags/${tag}`, sha }),
            send,
          ),
      ),
      Effect.asVoid,
    );

  const deleteTag = (tag: string) =>
    send(HttpClientRequest.delete(url(tagRef(tag)))).pipe(
      Effect.catchIf(
        (error) => error.status === 422 || error.status === 404,
        () => Effect.void,
      ),
      Effect.asVoid,
    );

  return GitHub.of({
    repository,
    packageVersions,
    deletePackageVersion,
    releaseByTag,
    createRelease,
    updateRelease,
    deleteRelease,
    uploadAsset,
    deleteAsset,
    setTag,
    deleteTag,
  });
});

export const layer = Layer.effect(GitHub, make());
