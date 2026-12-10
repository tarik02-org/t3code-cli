import { McpAccess } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { ThreadRef } from "../companion/follow.ts";
import { InboxOnSettled, InboxWakeMode, WebhookVerifyMode } from "../companion/schema.ts";
import { CountRow, IdRow, SqliteBoolean, SqliteBuffer, SqliteNullableBuffer } from "./codecs.ts";
import { type DatabaseError, storeErrors, storeSingleErrors } from "./errors.ts";

const CompanionWebhookDbRowSchema = Schema.Struct({
  id: Schema.String,
  recipientEnvironmentId: Schema.String,
  recipientThreadId: Schema.String,
  name: Schema.NullOr(Schema.String),
  tokenEncrypted: SqliteBuffer,
  verifyMode: WebhookVerifyMode,
  secretEncrypted: SqliteNullableBuffer,
  access: McpAccess,
  once: SqliteBoolean,
  wakeMode: InboxWakeMode,
  onSettled: InboxOnSettled,
  retentionSeconds: Schema.Number,
  coalesceKey: Schema.NullOr(Schema.String),
  batchDebounceSeconds: Schema.NullOr(Schema.Number),
  batchMax: Schema.NullOr(Schema.Number),
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
});
type CompanionWebhookDbRow = typeof CompanionWebhookDbRowSchema.Type;

const RecipientSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
});

const RecipientAndIdSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  id: Schema.String,
});

export interface WebhookBatchConfig {
  readonly debounceSeconds: number;
  readonly max: number;
}

export interface CompanionWebhookRow {
  readonly id: string;
  readonly recipient: ThreadRef;
  readonly name: string | null;
  readonly tokenEncrypted: Buffer;
  readonly verifyMode: WebhookVerifyMode;
  readonly secretEncrypted: Buffer | null;
  readonly access: McpAccess;
  readonly once: boolean;
  readonly wakeMode: InboxWakeMode;
  readonly onSettled: InboxOnSettled;
  readonly retentionSeconds: number;
  readonly coalesceKey: string | null;
  readonly batch: WebhookBatchConfig | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface CreateWebhookResult {
  readonly created: boolean;
  readonly deletedExpiredIds: ReadonlyArray<string>;
}

const toDomainRow = (row: CompanionWebhookDbRow): CompanionWebhookRow => ({
  id: row.id,
  recipient: { environmentId: row.recipientEnvironmentId, threadId: row.recipientThreadId },
  name: row.name,
  tokenEncrypted: row.tokenEncrypted,
  verifyMode: row.verifyMode,
  secretEncrypted: row.secretEncrypted,
  access: row.access,
  once: row.once,
  wakeMode: row.wakeMode,
  onSettled: row.onSettled,
  retentionSeconds: row.retentionSeconds,
  coalesceKey: row.coalesceKey,
  batch:
    row.batchDebounceSeconds !== null && row.batchMax !== null
      ? { debounceSeconds: row.batchDebounceSeconds, max: row.batchMax }
      : null,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
});

const toDbRow = (webhook: CompanionWebhookRow): CompanionWebhookDbRow => ({
  id: webhook.id,
  recipientEnvironmentId: webhook.recipient.environmentId,
  recipientThreadId: webhook.recipient.threadId,
  name: webhook.name,
  tokenEncrypted: webhook.tokenEncrypted,
  verifyMode: webhook.verifyMode,
  secretEncrypted: webhook.secretEncrypted,
  access: webhook.access,
  once: webhook.once,
  wakeMode: webhook.wakeMode,
  onSettled: webhook.onSettled,
  retentionSeconds: webhook.retentionSeconds,
  coalesceKey: webhook.coalesceKey,
  batchDebounceSeconds: webhook.batch?.debounceSeconds ?? null,
  batchMax: webhook.batch?.max ?? null,
  createdAt: webhook.createdAt,
  expiresAt: webhook.expiresAt,
});

export class CompanionWebhookStore extends Context.Service<
  CompanionWebhookStore,
  {
    readonly create: (webhook: CompanionWebhookRow) => Effect.Effect<void, DatabaseError>;
    readonly createWithLimit: (
      webhook: CompanionWebhookRow,
      maxPerRecipient: number,
      nowIso: string,
    ) => Effect.Effect<CreateWebhookResult, DatabaseError>;
    readonly findById: (
      id: string,
    ) => Effect.Effect<CompanionWebhookRow | undefined, DatabaseError>;
    readonly listAll: Effect.Effect<ReadonlyArray<CompanionWebhookRow>, DatabaseError>;
    readonly listForRecipient: (
      recipient: ThreadRef,
    ) => Effect.Effect<ReadonlyArray<CompanionWebhookRow>, DatabaseError>;
    readonly deleteById: (id: string) => Effect.Effect<boolean, DatabaseError>;
    readonly deleteForRecipientById: (
      recipient: ThreadRef,
      id: string,
    ) => Effect.Effect<boolean, DatabaseError>;
    readonly deleteForRecipient: (
      recipient: ThreadRef,
    ) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;
    readonly deleteForEnvironment: (
      environmentId: string,
    ) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;
    readonly deleteExpired: (nowIso: string) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;
  }
>()("@t3code-gateway/server/db/companion-webhook-store/CompanionWebhookStore") {}

export const makeCompanionWebhookStore = Effect.fn("makeCompanionWebhookStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const webhookErrors = storeErrors("companionWebhooks");
  const webhookSingleErrors = storeSingleErrors("companionWebhooks");

  const insertQuery = SqlSchema.void({
    Request: CompanionWebhookDbRowSchema,
    execute: (row) => sql`INSERT INTO companion_webhooks ${sql.insert(row)}`,
  });

  const countForRecipientQuery = SqlSchema.findOne({
    Request: RecipientSchema,
    Result: CountRow,
    execute: (recipient) => sql`
      SELECT count(*) AS count
      FROM companion_webhooks
      WHERE recipient_environment_id = ${recipient.environmentId}
        AND recipient_thread_id = ${recipient.threadId}
    `,
  });

  const findByIdQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: CompanionWebhookDbRowSchema,
    execute: (id) => sql`
      SELECT * FROM companion_webhooks
      WHERE id = ${id}
      LIMIT 1
    `,
  });

  const listAllQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: CompanionWebhookDbRowSchema,
    execute: () => sql`
      SELECT * FROM companion_webhooks
      ORDER BY created_at ASC, id ASC
    `,
  });

  const listForRecipientQuery = SqlSchema.findAll({
    Request: RecipientSchema,
    Result: CompanionWebhookDbRowSchema,
    execute: (recipient) => sql`
      SELECT * FROM companion_webhooks
      WHERE recipient_environment_id = ${recipient.environmentId}
        AND recipient_thread_id = ${recipient.threadId}
      ORDER BY created_at ASC, id ASC
    `,
  });

  const deleteByIdQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IdRow,
    execute: (id) => sql`
      DELETE FROM companion_webhooks
      WHERE id = ${id}
      RETURNING id
    `,
  });

  const deleteForRecipientByIdQuery = SqlSchema.findOneOption({
    Request: RecipientAndIdSchema,
    Result: IdRow,
    execute: (req) => sql`
      DELETE FROM companion_webhooks
      WHERE id = ${req.id}
        AND recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
      RETURNING id
    `,
  });

  const deleteForRecipientQuery = SqlSchema.findAll({
    Request: RecipientSchema,
    Result: IdRow,
    execute: (recipient) => sql`
      DELETE FROM companion_webhooks
      WHERE recipient_environment_id = ${recipient.environmentId}
        AND recipient_thread_id = ${recipient.threadId}
      RETURNING id
    `,
  });

  const deleteForEnvironmentQuery = SqlSchema.findAll({
    Request: Schema.String,
    Result: IdRow,
    execute: (environmentId) => sql`
      DELETE FROM companion_webhooks
      WHERE recipient_environment_id = ${environmentId}
      RETURNING id
    `,
  });

  const deleteExpiredQuery = SqlSchema.findAll({
    Request: Schema.String,
    Result: IdRow,
    execute: (nowIso) => sql`
      DELETE FROM companion_webhooks
      WHERE expires_at <= ${nowIso}
      RETURNING id
    `,
  });

  const create = Effect.fn("CompanionWebhookStore.create")(function* (
    webhook: CompanionWebhookRow,
  ) {
    yield* insertQuery(toDbRow(webhook)).pipe(Effect.catchTags(webhookErrors));
  });

  const createWithLimit = Effect.fn("CompanionWebhookStore.createWithLimit")(function* (
    webhook: CompanionWebhookRow,
    maxPerRecipient: number,
    nowIso: string,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const expiredRows = yield* deleteExpiredQuery(nowIso);
          const { count: activeCount } = yield* countForRecipientQuery(webhook.recipient);
          if (activeCount >= maxPerRecipient) {
            return {
              created: false,
              deletedExpiredIds: expiredRows.map((row) => row.id),
            } satisfies CreateWebhookResult;
          }
          yield* insertQuery(toDbRow(webhook));
          return {
            created: true,
            deletedExpiredIds: expiredRows.map((row) => row.id),
          } satisfies CreateWebhookResult;
        }),
      )
      .pipe(Effect.catchTags(webhookSingleErrors));
  });

  const findById = Effect.fn("CompanionWebhookStore.findById")(function* (id: string) {
    const found = yield* findByIdQuery(id).pipe(Effect.catchTags(webhookErrors));
    return Option.getOrUndefined(Option.map(found, toDomainRow));
  });

  const listAll = listAllQuery(undefined).pipe(
    Effect.map((rows) => rows.map(toDomainRow)),
    Effect.catchTags(webhookErrors),
  );

  const listForRecipient = Effect.fn("CompanionWebhookStore.listForRecipient")(function* (
    recipient: ThreadRef,
  ) {
    const rows = yield* listForRecipientQuery(recipient).pipe(Effect.catchTags(webhookErrors));
    return rows.map(toDomainRow);
  });

  const deleteById = Effect.fn("CompanionWebhookStore.deleteById")(function* (id: string) {
    const deleted = yield* deleteByIdQuery(id).pipe(Effect.catchTags(webhookErrors));
    return Option.isSome(deleted);
  });

  const deleteForRecipientById = Effect.fn("CompanionWebhookStore.deleteForRecipientById")(
    function* (recipient: ThreadRef, id: string) {
      const deleted = yield* deleteForRecipientByIdQuery({
        environmentId: recipient.environmentId,
        threadId: recipient.threadId,
        id,
      }).pipe(Effect.catchTags(webhookErrors));
      return Option.isSome(deleted);
    },
  );

  const deleteForRecipient = Effect.fn("CompanionWebhookStore.deleteForRecipient")(function* (
    recipient: ThreadRef,
  ) {
    const rows = yield* deleteForRecipientQuery(recipient).pipe(Effect.catchTags(webhookErrors));
    return rows.map((row) => row.id);
  });

  const deleteForEnvironment = Effect.fn("CompanionWebhookStore.deleteForEnvironment")(function* (
    environmentId: string,
  ) {
    const rows = yield* deleteForEnvironmentQuery(environmentId).pipe(
      Effect.catchTags(webhookErrors),
    );
    return rows.map((row) => row.id);
  });

  const deleteExpired = Effect.fn("CompanionWebhookStore.deleteExpired")(function* (
    nowIso: string,
  ) {
    const rows = yield* deleteExpiredQuery(nowIso).pipe(Effect.catchTags(webhookErrors));
    return rows.map((row) => row.id);
  });

  return CompanionWebhookStore.of({
    create,
    createWithLimit,
    findById,
    listAll,
    listForRecipient,
    deleteById,
    deleteForRecipientById,
    deleteForRecipient,
    deleteForEnvironment,
    deleteExpired,
  });
});

export const CompanionWebhookStoreLive = Layer.effect(
  CompanionWebhookStore,
  makeCompanionWebhookStore(),
);
