import type * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { migration0001Initial } from "./0001_initial.ts";

export type GatewayMigrationMap = Readonly<
  Record<string, Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>>
>;

export const gatewayMigrations: GatewayMigrationMap = {
  "0001_initial": migration0001Initial,
};
