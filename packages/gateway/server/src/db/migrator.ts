import * as SqliteMigrator from "@effect/sql-sqlite-node/SqliteMigrator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { DatabaseError, migrationErrors, storeErrors } from "./errors.ts";
import {
  FINAL_LEGACY_MIGRATION_NAME,
  gatewayMigrations,
  INITIAL_MIGRATION_ID,
  INITIAL_MIGRATION_NAME,
  type GatewayMigrationMap,
} from "./migrations/index.ts";

const EFFECT_MIGRATIONS_TABLE = "effect_sql_migrations";
const LEGACY_MIGRATIONS_TABLE = "__drizzle_migrations";

const NameRow = Schema.Struct({
  name: Schema.NullOr(Schema.String),
});

const decodeNameRows = Schema.decodeUnknownEffect(Schema.Array(NameRow));

const tableExists = (sql: SqlClient.SqlClient, tableName: string) =>
  sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}`.withoutTransform.pipe(
    Effect.map((rows) => rows.length > 0),
  );

const bootstrapLegacyMigrations = Effect.fn("migrator.bootstrapLegacyMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const hasEffectTable = yield* tableExists(sql, EFFECT_MIGRATIONS_TABLE);
      if (hasEffectTable) {
        const applied = yield* sql`SELECT migration_id FROM ${sql(EFFECT_MIGRATIONS_TABLE)} LIMIT 1`
          .withoutTransform;
        if (applied.length > 0) {
          return;
        }
      }

      const hasLegacyTable = yield* tableExists(sql, LEGACY_MIGRATIONS_TABLE);
      if (!hasLegacyTable) {
        return;
      }

      const columnRows = yield* decodeNameRows(
        yield* sql`SELECT name FROM pragma_table_info(${LEGACY_MIGRATIONS_TABLE})`.withoutTransform,
      );
      const hasNameColumn = columnRows.some((column) => column.name === "name");
      if (!hasNameColumn) {
        return yield* new DatabaseError({
          operation: "migrate",
          reason: "legacyMigrationRequired",
          detail: `Legacy database is missing migration names; upgrade to the last release before this migration (reaching ${FINAL_LEGACY_MIGRATION_NAME}) first`,
        });
      }

      const matched = yield* sql`
        SELECT name FROM ${sql(LEGACY_MIGRATIONS_TABLE)}
        WHERE name = ${FINAL_LEGACY_MIGRATION_NAME}
        LIMIT 1
      `.withoutTransform;
      if (matched.length === 0) {
        const latestRows = yield* decodeNameRows(
          yield* sql`
            SELECT name FROM ${sql(LEGACY_MIGRATIONS_TABLE)}
            ORDER BY id DESC
            LIMIT 1
          `.withoutTransform,
        );
        const latestName = latestRows[0]?.name ?? "none";
        return yield* new DatabaseError({
          operation: "migrate",
          reason: "legacyMigrationRequired",
          detail: `Legacy database stopped at migration ${latestName}; expected ${FINAL_LEGACY_MIGRATION_NAME}. Upgrade through the previous gateway release first`,
        });
      }

      // Match Effect's `Migrator` table DDL so subsequent runs treat baseline migration 1 as applied.
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(EFFECT_MIGRATIONS_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `.withoutTransform;

      yield* sql`
        INSERT OR IGNORE INTO ${sql(EFFECT_MIGRATIONS_TABLE)} (migration_id, name)
        VALUES (${INITIAL_MIGRATION_ID}, ${INITIAL_MIGRATION_NAME})
      `.withoutTransform;
    }),
  );
});

export const runMigrations = Effect.fn("migrator.runMigrations")(function* (
  migrations: GatewayMigrationMap = gatewayMigrations,
) {
  yield* bootstrapLegacyMigrations().pipe(Effect.catchTags(storeErrors("migrate")));
  yield* SqliteMigrator.run({
    loader: Migrator.fromRecord(migrations),
    table: EFFECT_MIGRATIONS_TABLE,
  }).pipe(Effect.asVoid, Effect.catchTags(migrationErrors));
});

export const GatewayMigratorLive = Layer.effectDiscard(runMigrations());
