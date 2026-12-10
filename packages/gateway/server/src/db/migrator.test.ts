import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { configLayer } from "../config.ts";
import { GatewayDatabaseLive, GatewaySqlClientLive } from "./database.ts";
import {
  EnvironmentClientSessionStore,
  EnvironmentClientSessionStoreLive,
} from "./environment-client-session-store.ts";
import { EnvironmentStore, EnvironmentStoreLive } from "./environment-store.ts";
import { gatewayMigrations } from "./migrations/index.ts";
import { runMigrations } from "./migrator.ts";
import { SettingsStore, SettingsStoreLive } from "./settings-store.ts";

const makeStoresLayer = (databasePath: string) => {
  const config = configLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_GATEWAY_DATABASE_PATH: databasePath })),
    ),
  );
  const database = GatewayDatabaseLive.pipe(
    Layer.provide(config),
    Layer.provide(NodeServices.layer),
  );
  return Layer.mergeAll(
    SettingsStoreLive,
    EnvironmentStoreLive,
    EnvironmentClientSessionStoreLive,
  ).pipe(Layer.provideMerge(database));
};

describe("gateway SQL migrator", () => {
  it.effect(
    "migrates a fresh database, sets pragmas, seeds defaults, and reopens idempotently",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped();
        const dbPath = path.join(tmpDir, "gateway.sqlite");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          const journalRows = yield* sql`PRAGMA journal_mode`.withoutTransform;
          assert.deepStrictEqual(journalRows, [{ journal_mode: "wal" }]);

          const fkRows = yield* sql`PRAGMA foreign_keys`.withoutTransform;
          assert.deepStrictEqual(fkRows, [{ foreign_keys: 1 }]);

          const timeoutRows = yield* sql`PRAGMA busy_timeout`.withoutTransform;
          assert.deepStrictEqual(timeoutRows, [{ timeout: 5000 }]);

          const recorded = yield* sql`
            SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
          `.withoutTransform;
          assert.deepStrictEqual(recorded, [{ migration_id: 1, name: "initial" }]);

          const settings = yield* SettingsStore;
          const defaults = yield* settings.get;
          assert.equal(defaults.updateChannel, "nightly");
          assert.equal(defaults.autoUpdate, false);
          assert.equal(defaults.autoGc, false);
          assert.deepStrictEqual(defaults.keepRecent, { stable: 2, nightly: 2 });
          assert.deepStrictEqual(defaults.pinnedVersions, { stable: null, nightly: null });
          assert.equal(defaults.githubToken, null);

          yield* settings.update({
            updateChannel: "stable",
            updatedAt: "2026-12-10T00:00:00.000Z",
          });
        }).pipe(Effect.provide(makeStoresLayer(dbPath)));

        // Reopening does not re-run 0001_initial or overwrite persisted rows.
        yield* Effect.gen(function* () {
          const settings = yield* SettingsStore;
          assert.equal((yield* settings.get).updateChannel, "stable");
        }).pipe(Effect.provide(makeStoresLayer(dbPath)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("applies subsequent migrations after the initial schema", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped();
      const dbPath = path.join(tmpDir, "evolve.sqlite");

      yield* Effect.void.pipe(Effect.provide(makeStoresLayer(dbPath)));

      const config = configLayer.pipe(
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_GATEWAY_DATABASE_PATH: dbPath })),
        ),
      );
      const clientLayer = GatewaySqlClientLive.pipe(
        Layer.provide(config),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        yield* runMigrations({
          ...gatewayMigrations,
          "0002_test_evolution": Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE "test_evolution" ("id" text PRIMARY KEY)`;
          }),
        });

        const sql = yield* SqlClient.SqlClient;
        const recorded = yield* sql`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
        `.withoutTransform;
        assert.deepStrictEqual(recorded, [
          { migration_id: 1, name: "initial" },
          { migration_id: 2, name: "test_evolution" },
        ]);

        const created = yield* sql`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'test_evolution'
        `.withoutTransform;
        assert.equal(created.length, 1);
      }).pipe(Effect.provide(clientLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("enforces foreign key cascades on the opened SQLite connection", () =>
    Effect.gen(function* () {
      const envStore = yield* EnvironmentStore;
      const sessionStore = yield* EnvironmentClientSessionStore;

      yield* envStore.createEnvironment({
        environmentId: "env-fk",
        slug: "fk-test",
        label: "FK Test",
        enabled: true,
        mcpEnabled: true,
        endpoint: "https://fk.example.com",
        descriptorJson: "{}",
        browserTokenScopesJson: "[]",
        adminTokenEncrypted: Buffer.from("secret"),
        adminTokenExpiresAt: null,
        adminTokenLastCheckedAt: null,
        adminTokenFailureJson: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });

      yield* sessionStore.save({
        environmentId: "env-fk",
        sessionsJson: "[]",
        syncedAt: "2026-12-01T00:00:00.000Z",
      });
      assert.isDefined(yield* sessionStore.find("env-fk"));

      yield* envStore.deleteEnvironment("env-fk");
      assert.isUndefined(yield* sessionStore.find("env-fk"));
    }).pipe(Effect.provide(makeStoresLayer(":memory:"))),
  );
});
