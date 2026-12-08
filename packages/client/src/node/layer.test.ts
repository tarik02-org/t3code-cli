import "vite-plus/test/config";

import {
  ConnectionBlockedError,
  EnvironmentRegistry,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { registerBearerEnvironment } from "./bearer.ts";
import { layer } from "./layer.ts";

const clientMetadata = { label: "node host test", deviceType: "bot" } as const;

describe("Node host", () => {
  it.effect("starts client-runtime with no environments", () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entries = yield* SubscriptionRef.get(registry.entries);
      assert.strictEqual(entries.size, 0);
    }).pipe(Effect.provide(layer({ clientMetadata }))),
  );

  it.effect("keeps the host's platform environments in the registry", () => {
    const environmentId = EnvironmentId.make("platform-environment");
    const registration = new PrimaryConnectionRegistration({
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Platform",
        // Nothing listens here; the environment is listed whether or not it connects.
        httpBaseUrl: "http://127.0.0.1:9/",
        wsBaseUrl: "ws://127.0.0.1:9/",
      }),
    });
    return Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entries = yield* SubscriptionRef.changes(registry.entries).pipe(
        Stream.filter((current) => current.size > 0),
        Stream.runHead,
      );
      assert.deepStrictEqual(
        Option.map(entries, (current) => [...current.keys()]),
        Option.some([environmentId]),
      );
    }).pipe(Effect.provide(layer({ clientMetadata, platformRegistrations: [registration] })));
  });

  it.effect("refuses a bearer environment whose URL is not HTTP", () =>
    Effect.gen(function* () {
      const error = yield* registerBearerEnvironment({
        httpBaseUrl: "ftp://example.test",
        token: "token",
      }).pipe(Effect.flip);
      assert.instanceOf(error, ConnectionBlockedError);
      assert.strictEqual(error.reason, "configuration");
    }).pipe(Effect.provide(layer({ clientMetadata }))),
  );
});
