import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { configLayer } from "../config.ts";
import { AuthStore, AuthStoreLive } from "./auth-store.ts";
import { CompanionFollowStore, CompanionFollowStoreLive } from "./companion-follow-store.ts";
import { CompanionInboxStore, CompanionInboxStoreLive } from "./companion-inbox-store.ts";
import { CompanionWebhookStore, CompanionWebhookStoreLive } from "./companion-webhook-store.ts";
import { GatewayDatabaseLive, GatewaySqlClientLive } from "./database.ts";
import {
  EnvironmentClientSessionStore,
  EnvironmentClientSessionStoreLive,
} from "./environment-client-session-store.ts";
import {
  EnvironmentPeerLinkStore,
  EnvironmentPeerLinkStoreLive,
} from "./environment-peer-link-store.ts";
import { EnvironmentStore, EnvironmentStoreLive } from "./environment-store.ts";
import { McpGrantStore, McpGrantStoreLive } from "./mcp-grant-store.ts";
import {
  McpUpstreamCredentialStore,
  McpUpstreamCredentialStoreLive,
} from "./mcp-upstream-credential-store.ts";
import { FINAL_LEGACY_MIGRATION_NAME, gatewayMigrations } from "./migrations/index.ts";
import { runMigrations } from "./migrator.ts";
import { SettingsStore, SettingsStoreLive } from "./settings-store.ts";

const legacyFixturesDir = fileURLToPath(
  new URL("./__fixtures__/legacy-drizzle-migrations", import.meta.url),
);

const loadLegacyFixtures = () =>
  readdirSync(legacyFixturesDir)
    .filter((entry) => entry.endsWith(".sql"))
    .toSorted((left, right) => left.localeCompare(right))
    .map((filename) => ({
      name: filename.slice(0, -".sql".length),
      sql: readFileSync(`${legacyFixturesDir}/${filename}`, "utf8"),
    }));

const buildLegacyDrizzleDatabase = (databasePath: string, stopAfterCount?: number) => {
  const fixtures = loadLegacyFixtures();
  const toApply = stopAfterCount === undefined ? fixtures : fixtures.slice(0, stopAfterCount);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
        id INTEGER PRIMARY KEY,
        hash text NOT NULL,
        created_at numeric,
        name text,
        applied_at TEXT
      )
    `);
    const record = db.prepare(
      `INSERT INTO "__drizzle_migrations" ("hash", "created_at", "name", "applied_at") VALUES (?, ?, ?, ?)`,
    );
    for (const [index, fixture] of toApply.entries()) {
      const statements = fixture.sql
        .split("--> statement-breakpoint")
        .map((stmt) => stmt.trim())
        .filter((stmt) => stmt.length > 0);
      for (const statement of statements) {
        db.exec(statement);
      }
      const hash = createHash("sha256").update(fixture.sql).digest("hex");
      record.run(hash, 1_700_000_000_000 + index * 1_000, fixture.name, "2026-12-10T16:15:00.000Z");
    }
  } finally {
    db.close();
  }
};

const seedLegacyRows = (databasePath: string) => {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare(
      `INSERT INTO users (id, username, password_hash, created_at, updated_at, password_changed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "user-1",
      "admin",
      "scrypt:hash",
      "2026-12-01T00:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
      null,
    );

    db.prepare(
      `INSERT INTO user_sessions (id, user_id, session_token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("sess-1", "user-1", "tok-hash-1", "2027-01-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");

    db.prepare(
      `UPDATE gateway_settings SET value = 'stable', updated_at = '2026-12-05T00:00:00.000Z'
       WHERE key = 't3code.web.updateChannel'`,
    ).run();

    db.prepare(
      `INSERT INTO environments (
        environment_id, slug, label, enabled, endpoint, descriptor_json,
        browser_token_scopes_json, admin_token_encrypted, created_at, updated_at,
        admin_token_expires_at, admin_token_last_checked_at, admin_token_failure_json, mcp_enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "env-1",
      "laptop",
      "Laptop",
      1,
      "https://laptop.example.com",
      '{"version":"1"}',
      '["orchestration:read"]',
      Buffer.from([1, 2, 3, 4]),
      "2026-12-01T00:00:00.000Z",
      "2026-12-02T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
      "2026-12-02T00:00:00.000Z",
      null,
      1,
    );

    db.prepare(
      `INSERT INTO environments (
        environment_id, slug, label, enabled, endpoint, descriptor_json,
        browser_token_scopes_json, admin_token_encrypted, created_at, updated_at,
        admin_token_expires_at, admin_token_last_checked_at, admin_token_failure_json, mcp_enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "env-2",
      "server",
      "Server",
      0,
      "https://server.example.com",
      null,
      "[]",
      Buffer.from([5, 6, 7]),
      "2026-12-01T00:00:00.000Z",
      "2026-12-02T00:00:00.000Z",
      null,
      null,
      null,
      0,
    );

    db.prepare(
      `INSERT INTO environment_client_sessions (environment_id, sessions_json, synced_at)
       VALUES (?, ?, ?)`,
    ).run("env-1", '[{"sessionId":"c1"}]', "2026-12-03T00:00:00.000Z");

    db.prepare(
      `INSERT INTO environment_peer_link_pairs (source_environment_id, target_environment_id, access, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("env-1", "env-2", "read-only", "2026-12-03T00:00:00.000Z", "2026-12-03T00:00:00.000Z");

    db.prepare(
      `INSERT INTO environment_peer_link_states (
        source_environment_id, target_environment_id, access, linked_url, linked_at,
        expires_at, peer_status, last_attempt_at, last_failure
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "env-1",
      "env-2",
      "read-only",
      "https://server.gateway.test",
      "2026-12-03T00:00:00.000Z",
      "2027-01-03T00:00:00.000Z",
      "reachable",
      "2026-12-03T00:00:00.000Z",
      null,
    );

    db.prepare(
      `INSERT INTO mcp_upstream_credentials (
        environment_id, access, token_encrypted, session_id, expires_at,
        last_attempt_at, last_failure, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "env-1",
      "full-access",
      Buffer.from([9, 8, 7]),
      "upstream-sess-1",
      "2027-01-01T00:00:00.000Z",
      "2026-12-04T00:00:00.000Z",
      null,
      "2026-12-04T00:00:00.000Z",
      "2026-12-04T00:00:00.000Z",
    );

    db.prepare(
      `INSERT INTO mcp_grants (
        grant_id, kind, label, access, environment_ids_json, client_id,
        created_by_user_id, created_at, last_used_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "grant-1",
      "token",
      "CLI Grant",
      "approval-required",
      '["env-1"]',
      null,
      "user-1",
      "2026-12-04T00:00:00.000Z",
      null,
      null,
    );

    db.prepare(
      `INSERT INTO mcp_tokens (token_hash, grant_id, kind, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("grant-tok-hash", "grant-1", "access", null, "2026-12-04T00:00:00.000Z");

    db.prepare(
      `INSERT INTO companion_follows (
        follower_environment_id, follower_thread_id, target_environment_id, target_thread_id,
        access, followed_at, last_run_id, last_request_id, wake_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "env-1",
      "thread-a",
      "env-2",
      "thread-b",
      "full-access",
      "2026-12-05T00:00:00.000Z",
      "run-9",
      "req-9",
      "steer",
    );

    db.prepare(
      `INSERT INTO companion_inbox_notices (
        id, recipient_environment_id, recipient_thread_id, source, source_id, source_label,
        kind, dedupe_key, coalesce_key, payload_json, access, wake_mode, on_settled,
        delivery_state, request_id, available_at, created_at, expires_at, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "notice-1",
      "env-1",
      "thread-a",
      "webhook",
      "hook-1",
      "CI",
      "webhook",
      "dedupe-1",
      "coalesce-1",
      '{"ok":true}',
      "full-access",
      "queue",
      "deliver",
      "pending",
      "req-1",
      "2026-12-05T00:00:00.000Z",
      "2026-12-05T00:00:00.000Z",
      null,
      null,
    );

    db.prepare(
      `INSERT INTO companion_webhooks (
        id, recipient_environment_id, recipient_thread_id, name, token_encrypted, verify_mode,
        secret_encrypted, access, once, wake_mode, on_settled, retention_seconds,
        coalesce_key, batch_debounce_seconds, batch_max, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "hook-1",
      "env-1",
      "thread-a",
      "CI Hook",
      Buffer.from([10, 20, 30]),
      "hmac-sha256",
      Buffer.from([40, 50]),
      "full-access",
      1,
      "steer",
      "hold",
      3600,
      "event.id",
      15,
      5,
      "2026-12-05T00:00:00.000Z",
      "2027-01-05T00:00:00.000Z",
    );
  } finally {
    db.close();
  }
};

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
    AuthStoreLive,
    SettingsStoreLive,
    EnvironmentStoreLive,
    EnvironmentClientSessionStoreLive,
    EnvironmentPeerLinkStoreLive,
    McpGrantStoreLive,
    McpUpstreamCredentialStoreLive,
    CompanionFollowStoreLive,
    CompanionInboxStoreLive,
    CompanionWebhookStoreLive,
  ).pipe(Layer.provideMerge(database));
};

interface SchemaSnapshot {
  readonly tables: ReadonlyArray<{
    readonly name: string;
    readonly columns: ReadonlyArray<{
      readonly cid: number;
      readonly name: string;
      readonly type: string;
      readonly notnull: number;
      readonly dflt_value: string | null;
      readonly pk: number;
    }>;
    readonly foreignKeys: ReadonlyArray<{
      readonly table: string;
      readonly from: string;
      readonly to: string;
      readonly on_update: string;
      readonly on_delete: string;
    }>;
    readonly indexes: ReadonlyArray<{
      readonly origin: string;
      readonly unique: number;
      readonly columns: ReadonlyArray<string>;
      readonly name: string | null;
    }>;
  }>;
  readonly explicitIndexes: ReadonlyArray<{
    readonly name: string;
    readonly tbl_name: string;
    readonly sql: string;
  }>;
}

const normalizeSql = (sqlText: string) =>
  sqlText
    .replaceAll("`", '"')
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();

const decodeTableNameRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);
const decodeTableInfoRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      cid: Schema.Number,
      name: Schema.String,
      type: Schema.String,
      notnull: Schema.Number,
      dflt_value: Schema.NullOr(Schema.String),
      pk: Schema.Number,
    }),
  ),
);
const decodeForeignKeyRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      table: Schema.String,
      from: Schema.String,
      to: Schema.String,
      on_update: Schema.String,
      on_delete: Schema.String,
    }),
  ),
);
const decodeIndexListRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      unique: Schema.Number,
      origin: Schema.String,
    }),
  ),
);
const decodeIndexInfoRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      seqno: Schema.Number,
      name: Schema.String,
    }),
  ),
);
const decodeExplicitIndexRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tbl_name: Schema.String,
      sql: Schema.String,
    }),
  ),
);

const snapshotSchema = (databasePath: string): SchemaSnapshot => {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const tableRows = decodeTableNameRows(
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name NOT IN ('__drizzle_migrations', 'effect_sql_migrations')
             AND name NOT LIKE 'sqlite_%'
           ORDER BY name ASC`,
        )
        .all(),
    );

    const tables = tableRows.map(({ name }) => {
      const columns = decodeTableInfoRows(db.prepare(`PRAGMA table_info("${name}")`).all()).map(
        (col) => ({
          cid: col.cid,
          name: col.name,
          type: col.type,
          notnull: col.notnull,
          dflt_value: col.dflt_value,
          pk: col.pk,
        }),
      );

      const foreignKeys = decodeForeignKeyRows(
        db.prepare(`PRAGMA foreign_key_list("${name}")`).all(),
      )
        .map((fk) => ({
          table: fk.table,
          from: fk.from,
          to: fk.to,
          on_update: fk.on_update,
          on_delete: fk.on_delete,
        }))
        .toSorted((a, b) =>
          `${a.table}:${a.from}:${a.to}`.localeCompare(`${b.table}:${b.from}:${b.to}`),
        );

      const indexList = decodeIndexListRows(db.prepare(`PRAGMA index_list("${name}")`).all());

      const indexes = indexList
        .map((idx) => {
          const cols = decodeIndexInfoRows(db.prepare(`PRAGMA index_info("${idx.name}")`).all())
            .toSorted((a, b) => a.seqno - b.seqno)
            .map((c) => c.name);
          return {
            origin: idx.origin,
            unique: idx.unique,
            columns: cols,
            name: idx.origin === "c" ? idx.name : null,
          };
        })
        .toSorted((a, b) =>
          `${a.origin}:${a.unique}:${a.name ?? ""}:${a.columns.join(",")}`.localeCompare(
            `${b.origin}:${b.unique}:${b.name ?? ""}:${b.columns.join(",")}`,
          ),
        );

      return { name, columns, foreignKeys, indexes };
    });

    const explicitIndexes = decodeExplicitIndexRows(
      db
        .prepare(
          `SELECT name, tbl_name, sql FROM sqlite_master
           WHERE type = 'index'
             AND name NOT LIKE 'sqlite_%'
           ORDER BY name ASC`,
        )
        .all(),
    ).map((idx) => ({
      name: idx.name,
      tbl_name: idx.tbl_name,
      sql: normalizeSql(idx.sql),
    }));

    return { tables, explicitIndexes };
  } finally {
    db.close();
  }
};

describe("gateway SQL migrator and legacy baseline", () => {
  it.effect(
    "bootstraps a legacy drizzle database with existing rows, matches fresh schema, and stays idempotent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped();
        const legacyPath = path.join(tmpDir, "legacy.sqlite");
        const freshPath = path.join(tmpDir, "fresh.sqlite");

        buildLegacyDrizzleDatabase(legacyPath);
        seedLegacyRows(legacyPath);

        // Start the new persistence layer and stores on the legacy-migrated database.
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

          const auth = yield* AuthStore;
          assert.equal(yield* auth.countUsers, 1);
          const session = yield* auth.findSessionUserByTokenHash("tok-hash-1");
          assert.deepStrictEqual(session, {
            sessionId: "sess-1",
            expiresAt: "2027-01-01T00:00:00.000Z",
            id: "user-1",
            username: "admin",
          });

          const settings = yield* SettingsStore;
          const loadedSettings = yield* settings.get;
          // Proves 0001_initial did not re-run and overwrite user-customized settings.
          assert.equal(loadedSettings.updateChannel, "stable");
          assert.equal(loadedSettings.githubToken, null);

          const environments = yield* EnvironmentStore;
          const env1 = yield* environments.findEnvironment("env-1");
          assert.isDefined(env1);
          assert.equal(env1.enabled, true);
          assert.equal(env1.mcpEnabled, true);
          assert.isTrue(Buffer.isBuffer(env1.adminTokenEncrypted));
          assert.deepStrictEqual(env1.adminTokenEncrypted, Buffer.from([1, 2, 3, 4]));

          const env2 = yield* environments.findEnvironment("env-2");
          assert.isDefined(env2);
          assert.equal(env2.enabled, false);
          assert.equal(env2.mcpEnabled, false);

          const clientSessions = yield* EnvironmentClientSessionStore;
          const cached = yield* clientSessions.find("env-1");
          assert.equal(cached?.sessionsJson, '[{"sessionId":"c1"}]');

          const peerLinks = yield* EnvironmentPeerLinkStore;
          assert.equal((yield* peerLinks.listPairs).length, 1);
          const states = yield* peerLinks.listStates;
          assert.equal(states[0]?.peerStatus, "reachable");

          const credentials = yield* McpUpstreamCredentialStore;
          const cred = yield* credentials.findCredential("env-1", "full-access");
          assert.isDefined(cred);
          assert.isTrue(Buffer.isBuffer(cred.tokenEncrypted));
          assert.deepStrictEqual(cred.tokenEncrypted, Buffer.from([9, 8, 7]));

          const grants = yield* McpGrantStore;
          const grant = yield* grants.findGrantByTokenHash(
            "grant-tok-hash",
            "2026-12-10T00:00:00.000Z",
          );
          assert.equal(grant?.grantId, "grant-1");

          const follows = yield* CompanionFollowStore;
          const followList = yield* follows.list;
          assert.equal(followList.length, 1);
          assert.equal(followList[0]?.wakeMode, "steer");

          const inbox = yield* CompanionInboxStore;
          const headers = yield* inbox.listUndeliveredHeaders;
          assert.equal(headers.length, 1);
          assert.equal(headers[0]?.id, "notice-1");

          const webhooks = yield* CompanionWebhookStore;
          const hook = yield* webhooks.findById("hook-1");
          assert.isDefined(hook);
          assert.equal(hook.once, true);
          assert.isTrue(Buffer.isBuffer(hook.tokenEncrypted));
          assert.deepStrictEqual(hook.tokenEncrypted, Buffer.from([10, 20, 30]));
          assert.isTrue(Buffer.isBuffer(hook.secretEncrypted));
          assert.deepStrictEqual(hook.secretEncrypted, Buffer.from([40, 50]));
          assert.deepStrictEqual(hook.batch, { debounceSeconds: 15, max: 5 });
        }).pipe(Effect.provide(makeStoresLayer(legacyPath)));

        // Reopening the bootstrapped DB is idempotent and keeps all data intact.
        yield* Effect.gen(function* () {
          const settings = yield* SettingsStore;
          assert.equal((yield* settings.get).updateChannel, "stable");
        }).pipe(Effect.provide(makeStoresLayer(legacyPath)));

        // Start a fresh DB with the new persistence layer and verify identical schema.
        yield* Effect.gen(function* () {
          const settings = yield* SettingsStore;
          const defaults = yield* settings.get;
          assert.equal(defaults.updateChannel, "nightly");
          assert.equal(defaults.autoUpdate, false);
          assert.equal(defaults.autoGc, false);
          assert.deepStrictEqual(defaults.keepRecent, { stable: 2, nightly: 2 });
          assert.deepStrictEqual(defaults.pinnedVersions, { stable: null, nightly: null });
          assert.equal(defaults.githubToken, null);
        }).pipe(Effect.provide(makeStoresLayer(freshPath)));

        const legacySchema = snapshotSchema(legacyPath);
        const freshSchema = snapshotSchema(freshPath);
        assert.deepStrictEqual(legacySchema, freshSchema);
        assert.equal(legacySchema.tables.length, 13);
        assert.equal(legacySchema.explicitIndexes.length, 4);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("evolves a legacy-bootstrapped database with subsequent Effect SQL migrations", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped();
      const legacyPath = path.join(tmpDir, "evolve.sqlite");

      buildLegacyDrizzleDatabase(legacyPath);
      seedLegacyRows(legacyPath);

      const config = configLayer.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ T3_GATEWAY_DATABASE_PATH: legacyPath }),
          ),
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

  it.effect(
    "refuses a legacy drizzle database that stopped before the final drizzle migration",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped();
        const partialPath = path.join(tmpDir, "partial.sqlite");

        const fixtures = loadLegacyFixtures();
        buildLegacyDrizzleDatabase(partialPath, fixtures.length - 1);

        const scope = yield* Scope.make();
        const exit = yield* Effect.exit(Layer.buildWithScope(makeStoresLayer(partialPath), scope));
        yield* Scope.close(scope, Exit.void);

        assert.isTrue(Exit.isFailure(exit));
        const failure = Exit.isFailure(exit) ? exit.cause : undefined;
        assert.isDefined(failure);
        const message = String(failure);
        assert.include(message, FINAL_LEGACY_MIGRATION_NAME);
        assert.include(message, "20261210160655_companion_inbox");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a legacy drizzle v0 migrations table lacking the name column", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped();
      const v0Path = path.join(tmpDir, "v0.sqlite");

      const db = new DatabaseSync(v0Path);
      try {
        db.exec(`
          CREATE TABLE "__drizzle_migrations" (
            id INTEGER PRIMARY KEY,
            hash text NOT NULL,
            created_at numeric
          )
        `);
        db.prepare(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`).run(
          "abc",
          1_700_000_000_000,
        );
      } finally {
        db.close();
      }

      const scope = yield* Scope.make();
      const exit = yield* Effect.exit(Layer.buildWithScope(makeStoresLayer(v0Path), scope));
      yield* Scope.close(scope, Exit.void);

      assert.isTrue(Exit.isFailure(exit));
      const failure = Exit.isFailure(exit) ? exit.cause : undefined;
      assert.include(String(failure), FINAL_LEGACY_MIGRATION_NAME);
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
