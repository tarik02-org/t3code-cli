import * as Effect from "effect/Effect";
import { Url } from "effect/http";

import { UrlError } from "./error.ts";

export function normalizeHttpBaseUrl(value: string) {
  return parseUrl(value).pipe(Effect.flatMap((url) => Effect.succeed(normalizeBaseUrl(url))));
}

export function toWebSocketBaseUrl(httpBaseUrl: string) {
  return parseUrl(httpBaseUrl).pipe(
    Effect.flatMap((url) => {
      if (url.protocol === "http:") {
        return Effect.succeed(makeWebSocketUrl(url, "ws:"));
      }
      if (url.protocol === "https:") {
        return Effect.succeed(makeWebSocketUrl(url, "wss:"));
      }
      return Effect.fail(
        new UrlError({
          message: `unsupported server url protocol: ${url.protocol}`,
          protocol: url.protocol,
        }),
      );
    }),
  );
}

export function toHttpEndpointUrl(httpBaseUrl: string, pathname: string) {
  return parseUrl(httpBaseUrl).pipe(
    Effect.flatMap((url) => Effect.succeed(withPathname(url, pathname).toString())),
  );
}

export function toWebSocketEndpointUrl(httpBaseUrl: string, pathname: string) {
  return parseUrl(httpBaseUrl).pipe(
    Effect.flatMap((url) => {
      if (url.protocol === "http:") {
        return Effect.succeed(withPathname(url, pathname, "ws:").toString());
      }
      if (url.protocol === "https:") {
        return Effect.succeed(withPathname(url, pathname, "wss:").toString());
      }
      return Effect.fail(
        new UrlError({
          message: `unsupported server url protocol: ${url.protocol}`,
          protocol: url.protocol,
        }),
      );
    }),
  );
}

function parseUrl(value: string): Effect.Effect<URL, UrlError> {
  return Effect.fromResult(Url.fromString(value)).pipe(
    Effect.catchTags({
      IllegalArgumentError: (error) =>
        Effect.fail(new UrlError({ message: "invalid url", cause: error })),
    }),
  );
}

function normalizeBaseUrl(url: URL) {
  return Url.mutate(url, (current) => {
    current.hash = "";
    current.search = "";
    current.pathname = normalizePathname(current.pathname);
  })
    .toString()
    .replace(/\/$/, "");
}

function makeWebSocketUrl(url: URL, protocol: "ws:" | "wss:") {
  return Url.mutate(url, (current) => {
    current.protocol = protocol;
    current.pathname = appendPathname(current.pathname, "/ws");
    current.search = "";
    current.hash = "";
  }).toString();
}

function withPathname(url: URL, pathname: string, protocol?: "ws:" | "wss:") {
  return Url.mutate(url, (current) => {
    if (protocol !== undefined) {
      current.protocol = protocol;
    }
    current.pathname = appendPathname(current.pathname, pathname);
    current.search = "";
    current.hash = "";
  });
}

function normalizePathname(pathname: string) {
  return pathname === "/" ? "" : pathname.replace(/\/+$/u, "");
}

function appendPathname(basePathname: string, pathname: string) {
  return `${normalizePathname(basePathname)}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
}

export const stripTrailingSlash = (url: string) => (url.endsWith("/") ? url.slice(0, -1) : url);

/** `baseUrl` with `path` appended, one slash between them. */
export const joinBaseUrl = (baseUrl: string, path: string) => {
  const base = stripTrailingSlash(baseUrl);
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
};
