import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Column ordering on `environments` and `companion_follows` matches the cumulative
// `ALTER TABLE ... ADD` sequence from the legacy migrations so fresh and upgraded
// databases have identical table layouts.
export const migration0001Initial = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE "users" (
      "id" text PRIMARY KEY,
      "username" text NOT NULL UNIQUE,
      "password_hash" text NOT NULL,
      "created_at" text NOT NULL,
      "updated_at" text NOT NULL,
      "password_changed_at" text
    )
  `;

  yield* sql`
    CREATE TABLE "user_sessions" (
      "id" text PRIMARY KEY,
      "user_id" text NOT NULL,
      "session_token_hash" text NOT NULL UNIQUE,
      "expires_at" text NOT NULL,
      "created_at" text NOT NULL,
      CONSTRAINT "fk_user_sessions_user_id_users_id_fk"
        FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE "environments" (
      "environment_id" text PRIMARY KEY,
      "slug" text NOT NULL UNIQUE,
      "label" text NOT NULL,
      "enabled" integer DEFAULT true NOT NULL,
      "endpoint" text NOT NULL,
      "descriptor_json" text,
      "browser_token_scopes_json" text NOT NULL,
      "admin_token_encrypted" blob NOT NULL,
      "created_at" text NOT NULL,
      "updated_at" text NOT NULL,
      "admin_token_expires_at" text,
      "admin_token_last_checked_at" text,
      "admin_token_failure_json" text,
      "mcp_enabled" integer DEFAULT true NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE "gateway_settings" (
      "key" text PRIMARY KEY,
      "value" text NOT NULL,
      "updated_at" text NOT NULL
    )
  `;

  yield* sql`
    INSERT INTO "gateway_settings" ("key", "value", "updated_at")
    VALUES
      ('t3code.web.updateChannel', 'nightly', '1970-01-01T00:00:00.000Z'),
      ('t3code.web.autoUpdate', 'false', '1970-01-01T00:00:00.000Z'),
      ('t3code.web.autoGc', 'false', '1970-01-01T00:00:00.000Z'),
      ('t3code.web.keepRecent.stable', '2', '1970-01-01T00:00:00.000Z'),
      ('t3code.web.keepRecent.nightly', '2', '1970-01-01T00:00:00.000Z'),
      ('t3code.web.pinned.stable', '', '1970-01-01T00:00:00.000Z'),
      ('t3code.web.pinned.nightly', '', '1970-01-01T00:00:00.000Z'),
      ('t3code.web.githubToken', '', '1970-01-01T00:00:00.000Z')
  `;

  yield* sql`
    CREATE TABLE "mcp_upstream_credentials" (
      "environment_id" text NOT NULL,
      "access" text NOT NULL,
      "token_encrypted" blob,
      "session_id" text,
      "expires_at" text,
      "last_attempt_at" text,
      "last_failure" text,
      "created_at" text NOT NULL,
      "updated_at" text NOT NULL,
      CONSTRAINT "mcp_upstream_credentials_pk" PRIMARY KEY("environment_id", "access"),
      CONSTRAINT "fk_mcp_upstream_credentials_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE "mcp_grants" (
      "grant_id" text PRIMARY KEY,
      "kind" text NOT NULL,
      "label" text NOT NULL,
      "access" text NOT NULL,
      "environment_ids_json" text,
      "client_id" text,
      "created_by_user_id" text,
      "created_at" text NOT NULL,
      "last_used_at" text,
      "expires_at" text,
      CONSTRAINT "fk_mcp_grants_created_by_user_id_users_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL
    )
  `;

  yield* sql`
    CREATE TABLE "mcp_tokens" (
      "token_hash" text PRIMARY KEY,
      "grant_id" text NOT NULL,
      "kind" text NOT NULL,
      "expires_at" text,
      "created_at" text NOT NULL,
      CONSTRAINT "fk_mcp_tokens_grant_id_mcp_grants_grant_id_fk"
        FOREIGN KEY ("grant_id") REFERENCES "mcp_grants"("grant_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE "environment_client_sessions" (
      "environment_id" text PRIMARY KEY,
      "sessions_json" text NOT NULL,
      "synced_at" text NOT NULL,
      CONSTRAINT "fk_environment_client_sessions_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE "companion_follows" (
      "follower_environment_id" text NOT NULL,
      "follower_thread_id" text NOT NULL,
      "target_environment_id" text NOT NULL,
      "target_thread_id" text NOT NULL,
      "access" text NOT NULL,
      "followed_at" text NOT NULL,
      "last_run_id" text,
      "last_request_id" text,
      "wake_mode" text DEFAULT 'queue' NOT NULL,
      CONSTRAINT "companion_follows_pk"
        PRIMARY KEY("follower_environment_id", "follower_thread_id", "target_environment_id", "target_thread_id"),
      CONSTRAINT "fk_companion_follows_follower_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("follower_environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE,
      CONSTRAINT "fk_companion_follows_target_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("target_environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE "environment_peer_link_pairs" (
      "source_environment_id" text NOT NULL,
      "target_environment_id" text NOT NULL,
      "access" text NOT NULL,
      "created_at" text NOT NULL,
      "updated_at" text NOT NULL,
      CONSTRAINT "environment_peer_link_pairs_pk"
        PRIMARY KEY("source_environment_id", "target_environment_id"),
      CONSTRAINT "fk_environment_peer_link_pairs_source_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("source_environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE,
      CONSTRAINT "fk_environment_peer_link_pairs_target_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("target_environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE "environment_peer_link_states" (
      "source_environment_id" text NOT NULL,
      "target_environment_id" text NOT NULL,
      "access" text,
      "linked_url" text,
      "linked_at" text,
      "expires_at" text,
      "peer_status" text,
      "last_attempt_at" text,
      "last_failure" text,
      CONSTRAINT "environment_peer_link_states_pk"
        PRIMARY KEY("source_environment_id", "target_environment_id"),
      CONSTRAINT "fk_environment_peer_link_states_source_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("source_environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE "companion_inbox_notices" (
      "id" text PRIMARY KEY,
      "recipient_environment_id" text NOT NULL,
      "recipient_thread_id" text NOT NULL,
      "source" text NOT NULL,
      "source_id" text NOT NULL,
      "source_label" text,
      "kind" text NOT NULL,
      "dedupe_key" text,
      "coalesce_key" text,
      "payload_json" text NOT NULL,
      "access" text NOT NULL,
      "wake_mode" text DEFAULT 'queue' NOT NULL,
      "on_settled" text DEFAULT 'deliver' NOT NULL,
      "delivery_state" text DEFAULT 'pending' NOT NULL,
      "request_id" text NOT NULL,
      "available_at" text NOT NULL,
      "created_at" text NOT NULL,
      "expires_at" text,
      "delivered_at" text,
      CONSTRAINT "fk_companion_inbox_notices_recipient_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("recipient_environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX "idx_companion_inbox_notices_recipient_state"
      ON "companion_inbox_notices" ("recipient_environment_id", "recipient_thread_id", "delivery_state")
  `;

  yield* sql`
    CREATE INDEX "idx_companion_inbox_notices_state_expires"
      ON "companion_inbox_notices" ("delivery_state", "expires_at")
  `;

  yield* sql`
    CREATE INDEX "idx_companion_inbox_notices_dedupe"
      ON "companion_inbox_notices" ("recipient_environment_id", "recipient_thread_id", "dedupe_key")
  `;

  yield* sql`
    CREATE TABLE "companion_webhooks" (
      "id" text PRIMARY KEY,
      "recipient_environment_id" text NOT NULL,
      "recipient_thread_id" text NOT NULL,
      "name" text,
      "token_encrypted" blob NOT NULL,
      "verify_mode" text NOT NULL,
      "secret_encrypted" blob,
      "access" text NOT NULL,
      "once" integer DEFAULT false NOT NULL,
      "wake_mode" text DEFAULT 'queue' NOT NULL,
      "on_settled" text DEFAULT 'skip' NOT NULL,
      "retention_seconds" integer NOT NULL,
      "coalesce_key" text,
      "batch_debounce_seconds" integer,
      "batch_max" integer,
      "created_at" text NOT NULL,
      "expires_at" text,
      CONSTRAINT "fk_companion_webhooks_recipient_environment_id_environments_environment_id_fk"
        FOREIGN KEY ("recipient_environment_id") REFERENCES "environments"("environment_id") ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX "idx_companion_webhooks_recipient"
      ON "companion_webhooks" ("recipient_environment_id", "recipient_thread_id")
  `;
});
