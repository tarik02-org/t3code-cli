import type * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { migration0001Initial } from "./0001_initial.ts";

export const INITIAL_MIGRATION_ID = 1;
export const INITIAL_MIGRATION_NAME = "initial";
export const FINAL_LEGACY_MIGRATION_NAME = "20261210161351_companion_webhooks";

export type GatewayMigrationMap = Readonly<
  Record<string, Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>>
>;

export const gatewayMigrations: GatewayMigrationMap = {
  "0001_initial": migration0001Initial,
};
