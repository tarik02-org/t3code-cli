import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { T3CredentialCrypto } from "../credential/service.ts";
import { migrateV1EnvironmentName, validateEnvironmentName } from "../environment-name/name.ts";
import { ConfigError } from "../error.ts";
import {
  StoredConfigV1FileSchema,
  StoredConfigV2FileSchema,
  type StoredConfigV1File,
} from "./schema.ts";
import type { EncryptedConfig } from "../types.ts";
import { normalizeHttpBaseUrl } from "../url/index.ts";

export const emptyEncryptedConfig = (): EncryptedConfig => ({
  version: 2,
  environments: {},
});

export const readEncryptedConfigFromValue = Effect.fn("readEncryptedConfigFromValue")(function* (
  value: unknown,
) {
  return yield* Effect.gen(function* () {
    // Not a v2 file: it is read as v1, and that decode's error is the one reported.
    const v2 = yield* Schema.decodeUnknownEffect(StoredConfigV2FileSchema)(value).pipe(
      Effect.option,
    );
    if (Option.isSome(v2)) {
      return { config: v2.value, migratedFromV1: false as const };
    }
    const v1 = yield* Schema.decodeUnknownEffect(StoredConfigV1FileSchema)(value);
    const migrated = yield* migrateV1FileToEncrypted(v1);
    return { config: migrated, migratedFromV1: true as const };
  }).pipe(
    Effect.catchTags({
      SchemaError: (error) =>
        Effect.fail(new ConfigError({ message: "failed to read config", cause: error })),
    }),
  );
});

export const migrateV1FileToEncrypted = Effect.fn("migrateV1FileToEncrypted")(function* (
  config: StoredConfigV1File,
) {
  if (
    (config.url === undefined || config.url.length === 0) &&
    (config.token === undefined || config.token.length === 0)
  ) {
    return emptyEncryptedConfig();
  }
  if (config.url === undefined || config.token === undefined) {
    return yield* Effect.fail(
      new ConfigError({ message: "failed to read config: incomplete v1 credentials" }),
    );
  }
  const name = yield* migrateV1EnvironmentName(config).pipe(
    Effect.flatMap((migratedName) =>
      validateEnvironmentName(migratedName).pipe(Effect.as(migratedName)),
    ),
  );
  const normalizedUrl = yield* normalizeHttpBaseUrl(config.url).pipe(
    Effect.mapError((error) => new ConfigError({ message: error.message, cause: error })),
  );
  const crypto = yield* T3CredentialCrypto;
  const token = yield* crypto.encrypt({
    environmentName: name,
    url: normalizedUrl,
    local: config.local ?? false,
    token: config.token,
  });
  return {
    version: 2 as const,
    default: name,
    environments: {
      [name]: {
        url: normalizedUrl,
        local: config.local ?? false,
        token,
      },
    },
  } satisfies EncryptedConfig;
});
