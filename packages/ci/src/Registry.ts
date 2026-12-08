import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Repository from "./Repository.ts";

export const host = "ghcr.io";

/** The repository's container images on ghcr.io, through the registry's (OCI distribution) API. */
export class Registry extends Context.Service<
  Registry,
  {
    /**
     * The digests of the manifests an index lists (its platform images and attestations), none
     * for a single image's manifest.
     */
    readonly childDigests: (
      image: string,
      digest: string,
    ) => Effect.Effect<ReadonlyArray<string>, HttpClientError.HttpClientError | Schema.SchemaError>;
  }
>()("@t3code-tools/ci/Registry") {}

// What a multi-platform push writes (an index), and what a single image is, in either format.
const manifestTypes = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const Token = Schema.Struct({ token: Schema.String });
const Manifest = Schema.Struct({
  manifests: Schema.optional(Schema.Array(Schema.Struct({ digest: Schema.String }))),
});

export const makeRegistry = Effect.fn("makeRegistry")(function* () {
  const githubToken = yield* Repository.token;
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("user-agent", "t3code-tools-ci")),
    HttpClient.filterStatusOk,
  );

  // ghcr.io trades the GitHub token (as a password, under any user name) for a pull token of
  // the image's scope.
  const pullToken = (image: string) =>
    HttpClientRequest.get(`https://${host}/token`).pipe(
      HttpClientRequest.setUrlParams({ service: host, scope: `repository:${image}:pull` }),
      HttpClientRequest.basicAuth("t3code-tools-ci", githubToken),
      http.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Token)),
      Effect.map((body) => body.token),
    );

  const childDigests = (image: string, digest: string) =>
    pullToken(image).pipe(
      Effect.flatMap((token) =>
        HttpClientRequest.get(`https://${host}/v2/${image}/manifests/${digest}`).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.accept(manifestTypes),
          http.execute,
        ),
      ),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Manifest)),
      Effect.map((manifest) => (manifest.manifests ?? []).map((child) => child.digest)),
    );

  return Registry.of({ childDigests });
});

export const RegistryLive = Layer.effect(Registry, makeRegistry());
