import * as Schema from "effect/Schema";

/** What a local T3 Code server writes about itself in its runtime state file. */
export const AuthLocalRuntimeStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  origin: Schema.String,
});
export type AuthLocalRuntimeState = typeof AuthLocalRuntimeStateSchema.Type;

export const decodeAuthLocalRuntimeStateFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AuthLocalRuntimeStateSchema),
);
