import { blob, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { McpAccess, McpGrantKind } from "@t3code-gateway/contracts/schemas";

export const gatewaySettings = sqliteTable("gateway_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  passwordChangedAt: text("password_changed_at"),
});

export const userSessions = sqliteTable("user_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  sessionTokenHash: text("session_token_hash").notNull().unique(),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const environments = sqliteTable("environments", {
  environmentId: text("environment_id").primaryKey(),
  slug: text("slug").notNull().unique(),
  label: text("label").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** Whether the gateway's MCP relay reaches this environment. */
  mcpEnabled: integer("mcp_enabled", { mode: "boolean" }).notNull().default(true),
  endpoint: text("endpoint").notNull(),
  descriptorJson: text("descriptor_json"),
  browserTokenScopesJson: text("browser_token_scopes_json").notNull(),
  adminTokenEncrypted: blob("admin_token_encrypted", { mode: "buffer" }).notNull(),
  adminTokenExpiresAt: text("admin_token_expires_at"),
  adminTokenLastCheckedAt: text("admin_token_last_checked_at"),
  adminTokenFailureJson: text("admin_token_failure_json"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** The gateway's own `mcp-client` sign-in to an environment, one per access level a relay grant uses. */
export const mcpUpstreamCredentials = sqliteTable(
  "mcp_upstream_credentials",
  {
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    access: text("access").$type<McpAccess>().notNull(),
    tokenEncrypted: blob("token_encrypted", { mode: "buffer" }),
    sessionId: text("session_id"),
    expiresAt: text("expires_at"),
    lastAttemptAt: text("last_attempt_at"),
    lastFailure: text("last_failure"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.environmentId, table.access] })],
);

/** What one relay client may do through the gateway's `/mcp`. */
export const mcpGrants = sqliteTable("mcp_grants", {
  grantId: text("grant_id").primaryKey(),
  kind: text("kind").$type<McpGrantKind>().notNull(),
  label: text("label").notNull(),
  access: text("access").$type<McpAccess>().notNull(),
  /** JSON array of environment ids; `null` reaches every environment. */
  environmentIdsJson: text("environment_ids_json"),
  /** The OAuth client the grant was approved for; `null` for gateway tokens. */
  clientId: text("client_id"),
  createdByUserId: text("created_by_user_id").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at"),
  expiresAt: text("expires_at"),
});

/** Bearer credentials for a grant, stored as SHA-256 hashes. */
export const mcpTokens = sqliteTable("mcp_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  grantId: text("grant_id")
    .notNull()
    .references(() => mcpGrants.grantId, { onDelete: "cascade" }),
  /** Only access tokens open `/mcp`; refresh tokens only reach the OAuth token endpoint. */
  kind: text("kind").$type<"access" | "refresh">().notNull(),
  expiresAt: text("expires_at"),
  createdAt: text("created_at").notNull(),
});

/** The client sessions an environment last reported over its auth-access stream. */
export const environmentClientSessions = sqliteTable("environment_client_sessions", {
  environmentId: text("environment_id")
    .primaryKey()
    .references(() => environments.environmentId, { onDelete: "cascade" }),
  /** JSON array of `EnvironmentClientSession`, without the gateway's own role annotations. */
  sessionsJson: text("sessions_json").notNull(),
  syncedAt: text("synced_at").notNull(),
});

/** A pair the gateway keeps linked: the source environment links the target and reads its threads. */
export const environmentPeerLinkPairs = sqliteTable(
  "environment_peer_link_pairs",
  {
    sourceEnvironmentId: text("source_environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    targetEnvironmentId: text("target_environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    access: text("access").$type<McpAccess>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.sourceEnvironmentId, table.targetEnvironmentId] })],
);

/**
 * A link the gateway made, or tried to make, on the source environment. The target is no foreign
 * key: a link to a removed environment stays recorded until the source unlinks it.
 */
export const environmentPeerLinkStates = sqliteTable(
  "environment_peer_link_states",
  {
    sourceEnvironmentId: text("source_environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    targetEnvironmentId: text("target_environment_id").notNull(),
    access: text("access").$type<McpAccess>(),
    /** The address the target was linked at; a different public URL links it again. */
    linkedUrl: text("linked_url"),
    linkedAt: text("linked_at"),
    expiresAt: text("expires_at"),
    /** What the source last reported about the link: `reachable`, `unreachable` or `expired`. */
    peerStatus: text("peer_status").$type<"reachable" | "unreachable" | "expired">(),
    lastAttemptAt: text("last_attempt_at"),
    lastFailure: text("last_failure"),
  },
  (table) => [primaryKey({ columns: [table.sourceEnvironmentId, table.targetEnvironmentId] })],
);

/** A thread the companion watches for another: its follower is told when its turn ends. */
export const companionFollows = sqliteTable(
  "companion_follows",
  {
    followerEnvironmentId: text("follower_environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    followerThreadId: text("follower_thread_id").notNull(),
    targetEnvironmentId: text("target_environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    targetThreadId: text("target_thread_id").notNull(),
    /** The relay access the follow was made with; the follower is woken at it. */
    access: text("access").$type<McpAccess>().notNull(),
    /** How wakes are delivered to the follower thread. */
    wakeMode: text("wake_mode").$type<InboxWakeMode>().notNull().default("queue"),
    followedAt: text("followed_at").notNull(),
    /** The last run and request the follower was told about, so each is told once. */
    lastRunId: text("last_run_id"),
    lastRequestId: text("last_request_id"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.followerEnvironmentId,
        table.followerThreadId,
        table.targetEnvironmentId,
        table.targetThreadId,
      ],
    }),
  ],
);

export type InboxNoticeSource = "follow" | "webhook";
export type InboxDeliveryState = "pending" | "woken" | "delivered" | "expired";
export type InboxWakeMode = "queue" | "steer";
export type InboxOnSettled = "skip" | "deliver" | "hold";

/** Durable per-recipient-thread queue of notices drained by `gateway_yield`. */
export const companionInboxNotices = sqliteTable(
  "companion_inbox_notices",
  {
    id: text("id").primaryKey(),
    recipientEnvironmentId: text("recipient_environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    recipientThreadId: text("recipient_thread_id").notNull(),
    source: text("source").$type<InboxNoticeSource>().notNull(),
    /** Producer instance identifier (e.g. target thread key for follows, webhook id for webhooks). */
    sourceId: text("source_id").notNull(),
    /** Optional human-readable producer label (e.g. webhook name) used in expiry summaries. */
    sourceLabel: text("source_label"),
    kind: text("kind").notNull(),
    /** Idempotency key preventing duplicate enqueueing of the same producer event. */
    dedupeKey: text("dedupe_key"),
    /** When set, a newer undelivered notice from the same source with this key replaces the older one. */
    coalesceKey: text("coalesce_key"),
    payloadJson: text("payload_json").notNull(),
    /** Relay access used to wake the recipient thread. */
    access: text("access").$type<McpAccess>().notNull(),
    wakeMode: text("wake_mode").$type<InboxWakeMode>().notNull().default("queue"),
    onSettled: text("on_settled").$type<InboxOnSettled>().notNull().default("deliver"),
    deliveryState: text("delivery_state").$type<InboxDeliveryState>().notNull().default("pending"),
    requestId: text("request_id").notNull(),
    /** Earliest ISO timestamp when this notice may trigger a wake or yield delivery. */
    availableAt: text("available_at").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at"),
    deliveredAt: text("delivered_at"),
  },
  (table) => [
    index("idx_companion_inbox_notices_recipient_state").on(
      table.recipientEnvironmentId,
      table.recipientThreadId,
      table.deliveryState,
    ),
    index("idx_companion_inbox_notices_state_expires").on(table.deliveryState, table.expiresAt),
    index("idx_companion_inbox_notices_dedupe").on(
      table.recipientEnvironmentId,
      table.recipientThreadId,
      table.dedupeKey,
    ),
  ],
);

export type WebhookVerifyMode = "none" | "hmac-sha256" | "bearer";

/** External webhook endpoint bound to a recipient thread's inbox. */
export const companionWebhooks = sqliteTable(
  "companion_webhooks",
  {
    id: text("id").primaryKey(),
    recipientEnvironmentId: text("recipient_environment_id")
      .notNull()
      .references(() => environments.environmentId, { onDelete: "cascade" }),
    recipientThreadId: text("recipient_thread_id").notNull(),
    name: text("name"),
    tokenEncrypted: blob("token_encrypted", { mode: "buffer" }).notNull(),
    verifyMode: text("verify_mode").$type<WebhookVerifyMode>().notNull(),
    secretEncrypted: blob("secret_encrypted", { mode: "buffer" }),
    access: text("access").$type<McpAccess>().notNull(),
    once: integer("once", { mode: "boolean" }).notNull().default(false),
    wakeMode: text("wake_mode").$type<InboxWakeMode>().notNull().default("queue"),
    onSettled: text("on_settled").$type<InboxOnSettled>().notNull().default("skip"),
    retentionSeconds: integer("retention_seconds").notNull(),
    coalesceKey: text("coalesce_key"),
    batchDebounceSeconds: integer("batch_debounce_seconds"),
    batchMax: integer("batch_max"),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at"),
  },
  (table) => [
    index("idx_companion_webhooks_recipient").on(
      table.recipientEnvironmentId,
      table.recipientThreadId,
    ),
  ],
);
