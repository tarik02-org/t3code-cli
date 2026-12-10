import * as SqliteMigrator from "@effect/sql-sqlite-node/SqliteMigrator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";

import { migrationErrors } from "./errors.ts";
import { gatewayMigrations, type GatewayMigrationMap } from "./migrations/index.ts";

export const runMigrations = Effect.fn("migrator.runMigrations")(function* (
  migrations: GatewayMigrationMap = gatewayMigrations,
) {
  yield* SqliteMigrator.run({
    loader: Migrator.fromRecord(migrations),
  }).pipe(Effect.asVoid, Effect.catchTags(migrationErrors));
});

export const GatewayMigratorLive = Layer.effectDiscard(runMigrations());
