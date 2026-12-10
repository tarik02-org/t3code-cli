import * as Config from "effect/Config";
import { EncodingError } from "effect/encoding/EncodingError";
import * as Schema from "effect/Schema";
import { PlatformError } from "effect/PlatformError";

import { CredentialCipherError } from "./credential/error.ts";
import { UrlError } from "./url/error.ts";

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  message: Schema.String,
  cause: Schema.optionalKey(
    Schema.Union([
      Schema.instanceOf(PlatformError),
      Schema.instanceOf(Schema.SchemaError),
      Schema.instanceOf(Config.ConfigError),
      Schema.instanceOf(EncodingError),
      UrlError,
      CredentialCipherError,
      // A credential that failed to decrypt, wrapped with the environment it belongs to.
      Schema.suspend((): Schema.Schema<ConfigError> => ConfigError),
    ]),
  ),
}) {}

export type ConfigServiceError = ConfigError;

export function isPlatformNotFoundError(error: PlatformError) {
  return error.reason["_tag"] === "NotFound";
}
