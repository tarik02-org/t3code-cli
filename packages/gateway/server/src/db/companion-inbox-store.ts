import { McpAccess } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { InboxPayloadCodecError } from "../companion/error.ts";
import { type ThreadRef, threadRefKey } from "../companion/follow.ts";
import {
  InboxDeliveryState,
  InboxNoticeSource,
  InboxOnSettled,
  InboxWakeMode,
} from "../companion/schema.ts";
import { IdRow } from "./codecs.ts";
import { type DatabaseError, storeErrors } from "./errors.ts";

const UNDELIVERED_STATES: ReadonlyArray<InboxDeliveryState> = ["pending", "woken"];
const TERMINAL_STATES: ReadonlyArray<InboxDeliveryState> = ["delivered", "expired"];

const HeaderRowSchema = Schema.Struct({
  id: Schema.String,
  recipientEnvironmentId: Schema.String,
  recipientThreadId: Schema.String,
  source: InboxNoticeSource,
  sourceId: Schema.String,
  sourceLabel: Schema.NullOr(Schema.String),
  kind: Schema.String,
  dedupeKey: Schema.NullOr(Schema.String),
  coalesceKey: Schema.NullOr(Schema.String),
  access: McpAccess,
  wakeMode: InboxWakeMode,
  onSettled: InboxOnSettled,
  deliveryState: InboxDeliveryState,
  requestId: Schema.String,
  availableAt: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  deliveredAt: Schema.NullOr(Schema.String),
});
type HeaderRow = typeof HeaderRowSchema.Type;

const NoticeRowSchema = Schema.Struct({
  ...HeaderRowSchema.fields,
  payloadJson: Schema.String,
});
type NoticeRow = typeof NoticeRowSchema.Type;

const ExpiredReturningRowSchema = Schema.Struct({
  id: Schema.String,
  recipientEnvironmentId: Schema.String,
  recipientThreadId: Schema.String,
  source: InboxNoticeSource,
  sourceId: Schema.String,
  sourceLabel: Schema.NullOr(Schema.String),
  kind: Schema.String,
  access: McpAccess,
  onSettled: InboxOnSettled,
});

const UndeliveredSourceRowSchema = Schema.Struct({
  recipientEnvironmentId: Schema.String,
  recipientThreadId: Schema.String,
  sourceId: Schema.String,
  dedupeKey: Schema.NullOr(Schema.String),
});

const EnvironmentIdRowSchema = Schema.Struct({
  environmentId: Schema.String,
});

const PayloadRowSchema = Schema.Struct({
  id: Schema.String,
  payloadJson: Schema.String,
});

const RecipientSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
});

const RecipientSourceSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  sourceId: Schema.String,
});

const DedupeLookupSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  dedupeKey: Schema.String,
});

const CoalesceLookupSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  sourceId: Schema.String,
  coalesceKey: Schema.String,
});

const UpdateCoalescedRequestSchema = Schema.Struct({
  id: Schema.String,
  fields: Schema.Struct({
    sourceLabel: Schema.NullOr(Schema.String),
    kind: Schema.String,
    dedupeKey: Schema.NullOr(Schema.String),
    payloadJson: Schema.String,
    access: McpAccess,
    wakeMode: InboxWakeMode,
    onSettled: InboxOnSettled,
    deliveryState: InboxDeliveryState,
    requestId: Schema.String,
    availableAt: Schema.String,
    createdAt: Schema.String,
    expiresAt: Schema.NullOr(Schema.String),
  }),
});

const UpdateSummaryRequestSchema = Schema.Struct({
  id: Schema.String,
  fields: Schema.Struct({
    sourceLabel: Schema.NullOr(Schema.String),
    coalesceKey: Schema.String,
    payloadJson: Schema.String,
    access: McpAccess,
    wakeMode: InboxWakeMode,
    onSettled: InboxOnSettled,
    deliveryState: InboxDeliveryState,
    requestId: Schema.String,
    availableAt: Schema.String,
    createdAt: Schema.String,
    expiresAt: Schema.Null,
  }),
});

const SourceKindRequestSchema = Schema.Struct({
  source: InboxNoticeSource,
  kind: Schema.String,
});

const UpdateAvailableAtRequestSchema = Schema.Struct({
  ids: Schema.Array(Schema.String),
  availableAt: Schema.String,
});

const UpdateAccessForSourceRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  sourceId: Schema.String,
  access: McpAccess,
});

const MarkDeliveredRequestSchema = Schema.Struct({
  ids: Schema.Array(Schema.String),
  deliveredAt: Schema.String,
});

const DeleteForSourceKindRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  sourceId: Schema.String,
  kind: Schema.String,
  keepDedupeKey: Schema.NullOr(Schema.String),
});

const IdsRequestSchema = Schema.Array(Schema.String);

/** Notice metadata without `payloadJson`, used by tick loops and routing checks. */
export interface InboxNoticeHeader {
  readonly id: string;
  readonly recipient: ThreadRef;
  readonly source: InboxNoticeSource;
  readonly sourceId: string;
  readonly sourceLabel: string | null;
  readonly kind: string;
  readonly dedupeKey: string | null;
  readonly coalesceKey: string | null;
  readonly access: McpAccess;
  readonly wakeMode: InboxWakeMode;
  readonly onSettled: InboxOnSettled;
  readonly deliveryState: InboxDeliveryState;
  readonly requestId: string;
  readonly availableAt: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly deliveredAt: string | null;
}

export interface InboxNoticeRecord extends InboxNoticeHeader {
  readonly payloadJson: string;
}

export type NewInboxNoticeRecord = Omit<InboxNoticeRecord, "deliveryState" | "deliveredAt">;

export interface EnqueueNoticeResult {
  readonly enqueued: boolean;
  readonly replaced: boolean;
  readonly consumed?: boolean;
  readonly overflowDropped?: number;
  readonly notice: InboxNoticeRecord;
}

export interface WebhookExpiredSummarySpec {
  readonly id: string;
  readonly coalesceKey: string;
  readonly payloadJson: string;
  readonly requestId: string;
}

export interface EnqueueOverflowOptions {
  readonly maxUndelivered: number;
  readonly nowIso: string;
  readonly buildSummary: (
    existingPayloadJson: string | null,
    addedCount: number,
  ) => Effect.Effect<WebhookExpiredSummarySpec, InboxPayloadCodecError>;
}

export interface ExpireSummaryGroup {
  readonly recipient: ThreadRef;
  readonly sourceId: string;
  readonly sourceLabel: string | null;
  readonly access: McpAccess;
  readonly onSettled: InboxOnSettled;
  readonly existingPayloadJson: string | null;
  readonly addedCount: number;
}

export interface ExpireWithSummariesResult {
  readonly expiredIds: ReadonlyArray<string>;
  readonly summaries: ReadonlyArray<InboxNoticeHeader>;
}

export interface EnqueueNoticeOptions {
  readonly consumeWebhookId?: string;
  readonly overflow?: EnqueueOverflowOptions;
}

export interface UndeliveredSourceEntry {
  readonly recipient: ThreadRef;
  readonly sourceId: string;
  readonly dedupeKey: string | null;
}

const toHeader = (row: HeaderRow): InboxNoticeHeader => ({
  id: row.id,
  recipient: { environmentId: row.recipientEnvironmentId, threadId: row.recipientThreadId },
  source: row.source,
  sourceId: row.sourceId,
  sourceLabel: row.sourceLabel,
  kind: row.kind,
  dedupeKey: row.dedupeKey,
  coalesceKey: row.coalesceKey,
  access: row.access,
  wakeMode: row.wakeMode,
  onSettled: row.onSettled,
  deliveryState: row.deliveryState,
  requestId: row.requestId,
  availableAt: row.availableAt,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  deliveredAt: row.deliveredAt,
});

const toRecord = (row: NoticeRow): InboxNoticeRecord => ({
  ...toHeader(row),
  payloadJson: row.payloadJson,
});

const toDbRow = (notice: InboxNoticeRecord): NoticeRow => ({
  id: notice.id,
  recipientEnvironmentId: notice.recipient.environmentId,
  recipientThreadId: notice.recipient.threadId,
  source: notice.source,
  sourceId: notice.sourceId,
  sourceLabel: notice.sourceLabel,
  kind: notice.kind,
  dedupeKey: notice.dedupeKey,
  coalesceKey: notice.coalesceKey,
  payloadJson: notice.payloadJson,
  access: notice.access,
  wakeMode: notice.wakeMode,
  onSettled: notice.onSettled,
  deliveryState: notice.deliveryState,
  requestId: notice.requestId,
  availableAt: notice.availableAt,
  createdAt: notice.createdAt,
  expiresAt: notice.expiresAt,
  deliveredAt: notice.deliveredAt,
});

export class CompanionInboxStore extends Context.Service<
  CompanionInboxStore,
  {
    readonly enqueue: (
      notice: NewInboxNoticeRecord,
      options?: EnqueueNoticeOptions,
    ) => Effect.Effect<EnqueueNoticeResult, DatabaseError | InboxPayloadCodecError>;
    readonly expireNoticesWithSummaries: (
      ids: ReadonlyArray<string>,
      nowIso: string,
      buildSummary: (
        group: ExpireSummaryGroup,
      ) => Effect.Effect<WebhookExpiredSummarySpec, InboxPayloadCodecError>,
    ) => Effect.Effect<ExpireWithSummariesResult, DatabaseError | InboxPayloadCodecError>;
    readonly listUndeliveredHeaders: Effect.Effect<ReadonlyArray<InboxNoticeHeader>, DatabaseError>;
    readonly listUndeliveredHeadersForRecipient: (
      recipient: ThreadRef,
    ) => Effect.Effect<ReadonlyArray<InboxNoticeHeader>, DatabaseError>;
    readonly listUndeliveredHeadersForSource: (
      recipient: ThreadRef,
      sourceId: string,
    ) => Effect.Effect<ReadonlyArray<InboxNoticeHeader>, DatabaseError>;
    readonly listUndeliveredEnvironmentIds: Effect.Effect<ReadonlyArray<string>, DatabaseError>;
    readonly listUndeliveredBySourceAndKind: (
      source: InboxNoticeSource,
      kind: string,
    ) => Effect.Effect<ReadonlyArray<UndeliveredSourceEntry>, DatabaseError>;
    readonly loadPayloadsByIds: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, string>, DatabaseError>;
    readonly updateAvailableAt: (
      ids: ReadonlyArray<string>,
      availableAt: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly updateAccessForSource: (
      recipient: ThreadRef,
      sourceId: string,
      access: McpAccess,
    ) => Effect.Effect<void, DatabaseError>;
    readonly markWoken: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;
    readonly markDelivered: (
      ids: ReadonlyArray<string>,
      deliveredAt: string,
    ) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;
    readonly resetToPending: (ids: ReadonlyArray<string>) => Effect.Effect<void, DatabaseError>;
    readonly resetWokenToPending: Effect.Effect<number, DatabaseError>;
    readonly markExpired: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;
    readonly pruneTerminal: (olderThanIso: string) => Effect.Effect<number, DatabaseError>;
    readonly deleteByIds: (ids: ReadonlyArray<string>) => Effect.Effect<void, DatabaseError>;
    readonly deleteForRecipient: (recipient: ThreadRef) => Effect.Effect<void, DatabaseError>;
    readonly deleteUndeliveredForSource: (
      recipient: ThreadRef,
      sourceId: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly deleteUndeliveredForSourceKind: (
      recipient: ThreadRef,
      sourceId: string,
      kind: string,
      keepDedupeKey?: string | null,
    ) => Effect.Effect<void, DatabaseError>;
    readonly deleteForEnvironment: (environmentId: string) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/companion-inbox-store/CompanionInboxStore") {}

export const makeCompanionInboxStore = Effect.fn("makeCompanionInboxStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const inboxErrors = storeErrors("companionInbox");

  const headerSelect = sql.literal(`
    id,
    recipient_environment_id,
    recipient_thread_id,
    source,
    source_id,
    source_label,
    kind,
    dedupe_key,
    coalesce_key,
    access,
    wake_mode,
    on_settled,
    delivery_state,
    request_id,
    available_at,
    created_at,
    expires_at,
    delivered_at
  `);

  const consumeWebhookQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IdRow,
    execute: (id) => sql`
      DELETE FROM companion_webhooks
      WHERE id = ${id}
      RETURNING id
    `,
  });

  const findByDedupeKeyQuery = SqlSchema.findOneOption({
    Request: DedupeLookupSchema,
    Result: NoticeRowSchema,
    execute: (req) => sql`
      SELECT * FROM companion_inbox_notices
      WHERE recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
        AND dedupe_key = ${req.dedupeKey}
      LIMIT 1
    `,
  });

  const findUndeliveredCoalesceQuery = SqlSchema.findOneOption({
    Request: CoalesceLookupSchema,
    Result: NoticeRowSchema,
    execute: (req) => sql`
      SELECT * FROM companion_inbox_notices
      WHERE recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
        AND source_id = ${req.sourceId}
        AND coalesce_key = ${req.coalesceKey}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      LIMIT 1
    `,
  });

  const findUndeliveredSummaryQuery = SqlSchema.findOneOption({
    Request: RecipientSourceSchema,
    Result: NoticeRowSchema,
    execute: (req) => sql`
      SELECT * FROM companion_inbox_notices
      WHERE recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
        AND source = 'webhook'
        AND source_id = ${req.sourceId}
        AND kind = 'webhook_expired'
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      LIMIT 1
    `,
  });

  const listUndeliveredWebhookIdsQuery = SqlSchema.findAll({
    Request: RecipientSourceSchema,
    Result: IdRow,
    execute: (req) => sql`
      SELECT id FROM companion_inbox_notices
      WHERE recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
        AND source = 'webhook'
        AND source_id = ${req.sourceId}
        AND kind = 'webhook'
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const insertNoticeQuery = SqlSchema.void({
    Request: NoticeRowSchema,
    execute: (row) => sql`INSERT INTO companion_inbox_notices ${sql.insert(row)}`,
  });

  const updateCoalescedQuery = SqlSchema.void({
    Request: UpdateCoalescedRequestSchema,
    execute: (req) => sql`
      UPDATE companion_inbox_notices
      SET ${sql.update(req.fields)}
      WHERE id = ${req.id}
    `,
  });

  const updateSummaryQuery = SqlSchema.void({
    Request: UpdateSummaryRequestSchema,
    execute: (req) => sql`
      UPDATE companion_inbox_notices
      SET ${sql.update(req.fields)}
      WHERE id = ${req.id}
    `,
  });

  const markExpiredReturningQuery = SqlSchema.findAll({
    Request: IdsRequestSchema,
    Result: ExpiredReturningRowSchema,
    execute: (ids) => sql`
      UPDATE companion_inbox_notices
      SET delivery_state = 'expired'
      WHERE ${sql.in("id", ids)}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      RETURNING
        id,
        recipient_environment_id,
        recipient_thread_id,
        source,
        source_id,
        source_label,
        kind,
        access,
        on_settled
    `,
  });

  const listUndeliveredHeadersQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: HeaderRowSchema,
    execute: () => sql`
      SELECT ${headerSelect}
      FROM companion_inbox_notices
      WHERE ${sql.in("delivery_state", UNDELIVERED_STATES)}
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const listUndeliveredHeadersForRecipientQuery = SqlSchema.findAll({
    Request: RecipientSchema,
    Result: HeaderRowSchema,
    execute: (recipient) => sql`
      SELECT ${headerSelect}
      FROM companion_inbox_notices
      WHERE recipient_environment_id = ${recipient.environmentId}
        AND recipient_thread_id = ${recipient.threadId}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const listUndeliveredHeadersForSourceQuery = SqlSchema.findAll({
    Request: RecipientSourceSchema,
    Result: HeaderRowSchema,
    execute: (req) => sql`
      SELECT ${headerSelect}
      FROM companion_inbox_notices
      WHERE recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
        AND source_id = ${req.sourceId}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      ORDER BY created_at ASC, rowid ASC
    `,
  });

  const listUndeliveredEnvironmentIdsQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: EnvironmentIdRowSchema,
    execute: () => sql`
      SELECT DISTINCT recipient_environment_id AS environment_id
      FROM companion_inbox_notices
      WHERE ${sql.in("delivery_state", UNDELIVERED_STATES)}
    `,
  });

  const listUndeliveredBySourceAndKindQuery = SqlSchema.findAll({
    Request: SourceKindRequestSchema,
    Result: UndeliveredSourceRowSchema,
    execute: (req) => sql`
      SELECT
        recipient_environment_id,
        recipient_thread_id,
        source_id,
        dedupe_key
      FROM companion_inbox_notices
      WHERE source = ${req.source}
        AND kind = ${req.kind}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
    `,
  });

  const loadPayloadsByIdsQuery = SqlSchema.findAll({
    Request: IdsRequestSchema,
    Result: PayloadRowSchema,
    execute: (ids) => sql`
      SELECT id, payload_json
      FROM companion_inbox_notices
      WHERE ${sql.in("id", ids)}
    `,
  });

  const updateAvailableAtQuery = SqlSchema.void({
    Request: UpdateAvailableAtRequestSchema,
    execute: (req) => sql`
      UPDATE companion_inbox_notices
      SET available_at = ${req.availableAt}
      WHERE ${sql.in("id", req.ids)}
    `,
  });

  const updateAccessForSourceQuery = SqlSchema.void({
    Request: UpdateAccessForSourceRequestSchema,
    execute: (req) => sql`
      UPDATE companion_inbox_notices
      SET access = ${req.access}
      WHERE recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
        AND source_id = ${req.sourceId}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
    `,
  });

  const markWokenQuery = SqlSchema.findAll({
    Request: IdsRequestSchema,
    Result: IdRow,
    execute: (ids) => sql`
      UPDATE companion_inbox_notices
      SET delivery_state = 'woken'
      WHERE ${sql.in("id", ids)}
        AND delivery_state = 'pending'
      RETURNING id
    `,
  });

  const markDeliveredQuery = SqlSchema.findAll({
    Request: MarkDeliveredRequestSchema,
    Result: IdRow,
    execute: (req) => sql`
      UPDATE companion_inbox_notices
      SET delivery_state = 'delivered', delivered_at = ${req.deliveredAt}
      WHERE ${sql.in("id", req.ids)}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      RETURNING id
    `,
  });

  const resetToPendingQuery = SqlSchema.void({
    Request: IdsRequestSchema,
    execute: (ids) => sql`
      UPDATE companion_inbox_notices
      SET delivery_state = 'pending', delivered_at = NULL
      WHERE ${sql.in("id", ids)}
    `,
  });

  const resetWokenToPendingQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: IdRow,
    execute: () => sql`
      UPDATE companion_inbox_notices
      SET delivery_state = 'pending'
      WHERE delivery_state = 'woken'
      RETURNING id
    `,
  });

  const markExpiredIdsQuery = SqlSchema.findAll({
    Request: IdsRequestSchema,
    Result: IdRow,
    execute: (ids) => sql`
      UPDATE companion_inbox_notices
      SET delivery_state = 'expired'
      WHERE ${sql.in("id", ids)}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
      RETURNING id
    `,
  });

  const pruneTerminalQuery = SqlSchema.findAll({
    Request: Schema.String,
    Result: IdRow,
    execute: (olderThanIso) => sql`
      DELETE FROM companion_inbox_notices
      WHERE ${sql.in("delivery_state", TERMINAL_STATES)}
        AND coalesce(delivered_at, expires_at, created_at) <= ${olderThanIso}
      RETURNING id
    `,
  });

  const deleteByIdsQuery = SqlSchema.void({
    Request: IdsRequestSchema,
    execute: (ids) => sql`
      DELETE FROM companion_inbox_notices
      WHERE ${sql.in("id", ids)}
    `,
  });

  const deleteForRecipientQuery = SqlSchema.void({
    Request: RecipientSchema,
    execute: (recipient) => sql`
      DELETE FROM companion_inbox_notices
      WHERE recipient_environment_id = ${recipient.environmentId}
        AND recipient_thread_id = ${recipient.threadId}
    `,
  });

  const deleteUndeliveredForSourceQuery = SqlSchema.void({
    Request: RecipientSourceSchema,
    execute: (req) => sql`
      DELETE FROM companion_inbox_notices
      WHERE recipient_environment_id = ${req.environmentId}
        AND recipient_thread_id = ${req.threadId}
        AND source_id = ${req.sourceId}
        AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
    `,
  });

  const deleteUndeliveredForSourceKindQuery = SqlSchema.void({
    Request: DeleteForSourceKindRequestSchema,
    execute: (req) =>
      req.keepDedupeKey === null
        ? sql`
            DELETE FROM companion_inbox_notices
            WHERE recipient_environment_id = ${req.environmentId}
              AND recipient_thread_id = ${req.threadId}
              AND source_id = ${req.sourceId}
              AND kind = ${req.kind}
              AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
          `
        : sql`
            DELETE FROM companion_inbox_notices
            WHERE recipient_environment_id = ${req.environmentId}
              AND recipient_thread_id = ${req.threadId}
              AND source_id = ${req.sourceId}
              AND kind = ${req.kind}
              AND ${sql.in("delivery_state", UNDELIVERED_STATES)}
              AND dedupe_key != ${req.keepDedupeKey}
          `,
  });

  const deleteForEnvironmentQuery = SqlSchema.void({
    Request: Schema.String,
    execute: (environmentId) => sql`
      DELETE FROM companion_inbox_notices
      WHERE recipient_environment_id = ${environmentId}
    `,
  });

  const upsertExpiredSummary = (params: {
    readonly recipient: ThreadRef;
    readonly sourceId: string;
    readonly sourceLabel: string | null;
    readonly access: McpAccess;
    readonly onSettled: InboxOnSettled;
    readonly nowIso: string;
    readonly addedCount: number;
    readonly buildSummary: (
      existingPayloadJson: string | null,
      addedCount: number,
    ) => Effect.Effect<WebhookExpiredSummarySpec, InboxPayloadCodecError>;
  }) =>
    Effect.gen(function* () {
      const existingOption = yield* findUndeliveredSummaryQuery({
        environmentId: params.recipient.environmentId,
        threadId: params.recipient.threadId,
        sourceId: params.sourceId,
      });
      const existing = Option.getOrUndefined(existingOption);
      const spec = yield* params.buildSummary(existing?.payloadJson ?? null, params.addedCount);
      if (existing !== undefined) {
        yield* updateSummaryQuery({
          id: existing.id,
          fields: {
            sourceLabel: params.sourceLabel,
            coalesceKey: spec.coalesceKey,
            payloadJson: spec.payloadJson,
            access: params.access,
            wakeMode: "queue",
            onSettled: params.onSettled,
            deliveryState: "pending",
            requestId: spec.requestId,
            availableAt: params.nowIso,
            createdAt: params.nowIso,
            expiresAt: null,
          },
        });
        return {
          ...toHeader(existing),
          sourceLabel: params.sourceLabel,
          coalesceKey: spec.coalesceKey,
          access: params.access,
          wakeMode: "queue",
          onSettled: params.onSettled,
          deliveryState: "pending",
          requestId: spec.requestId,
          availableAt: params.nowIso,
          createdAt: params.nowIso,
          expiresAt: null,
        } satisfies InboxNoticeHeader;
      }

      const inserted: InboxNoticeHeader = {
        id: spec.id,
        recipient: params.recipient,
        source: "webhook",
        sourceId: params.sourceId,
        sourceLabel: params.sourceLabel,
        kind: "webhook_expired",
        dedupeKey: null,
        coalesceKey: spec.coalesceKey,
        access: params.access,
        wakeMode: "queue",
        onSettled: params.onSettled,
        deliveryState: "pending",
        requestId: spec.requestId,
        availableAt: params.nowIso,
        createdAt: params.nowIso,
        expiresAt: null,
        deliveredAt: null,
      };
      yield* insertNoticeQuery(toDbRow({ ...inserted, payloadJson: spec.payloadJson }));
      return inserted;
    });

  const enqueue = Effect.fn("CompanionInboxStore.enqueue")(function* (
    notice: NewInboxNoticeRecord,
    options?: EnqueueNoticeOptions,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (options?.consumeWebhookId !== undefined) {
            const deleted = yield* consumeWebhookQuery(options.consumeWebhookId);
            if (Option.isNone(deleted)) {
              return {
                enqueued: false,
                replaced: false,
                consumed: false,
                notice: { ...notice, deliveryState: "pending", deliveredAt: null },
              } satisfies EnqueueNoticeResult;
            }
          }

          if (notice.dedupeKey !== null) {
            const existing = yield* findByDedupeKeyQuery({
              environmentId: notice.recipient.environmentId,
              threadId: notice.recipient.threadId,
              dedupeKey: notice.dedupeKey,
            });
            if (Option.isSome(existing)) {
              return {
                enqueued: false,
                replaced: false,
                ...(options?.consumeWebhookId === undefined ? {} : { consumed: true }),
                notice: toRecord(existing.value),
              } satisfies EnqueueNoticeResult;
            }
          }

          let replaced = false;
          let saved: InboxNoticeRecord | null = null;
          if (notice.coalesceKey !== null) {
            const existingOption = yield* findUndeliveredCoalesceQuery({
              environmentId: notice.recipient.environmentId,
              threadId: notice.recipient.threadId,
              sourceId: notice.sourceId,
              coalesceKey: notice.coalesceKey,
            });
            if (Option.isSome(existingOption)) {
              const existing = existingOption.value;
              // Keep the earliest batch anchor for follow notices so rapid turns don't postpone delivery indefinitely.
              const availableAt =
                notice.source === "follow" && existing.availableAt < notice.availableAt
                  ? existing.availableAt
                  : notice.availableAt;
              yield* updateCoalescedQuery({
                id: existing.id,
                fields: {
                  sourceLabel: notice.sourceLabel,
                  kind: notice.kind,
                  dedupeKey: notice.dedupeKey,
                  payloadJson: notice.payloadJson,
                  access: notice.access,
                  wakeMode: notice.wakeMode,
                  onSettled: notice.onSettled,
                  deliveryState: "pending",
                  requestId: notice.requestId,
                  availableAt,
                  createdAt: notice.createdAt,
                  expiresAt: notice.expiresAt,
                },
              });
              replaced = true;
              saved = {
                ...notice,
                id: existing.id,
                availableAt,
                deliveryState: "pending",
                deliveredAt: existing.deliveredAt,
              };
            }
          }

          if (saved === null) {
            const inserted: InboxNoticeRecord = {
              ...notice,
              deliveryState: "pending",
              deliveredAt: null,
            };
            yield* insertNoticeQuery(toDbRow(inserted));
            saved = inserted;
          }

          let overflowDropped = 0;
          if (
            options?.overflow !== undefined &&
            notice.source === "webhook" &&
            notice.kind === "webhook"
          ) {
            const undelivered = yield* listUndeliveredWebhookIdsQuery({
              environmentId: notice.recipient.environmentId,
              threadId: notice.recipient.threadId,
              sourceId: notice.sourceId,
            });
            const excess = undelivered.length - options.overflow.maxUndelivered;
            if (excess > 0) {
              const dropIds = undelivered.slice(0, excess).map((row) => row.id);
              yield* deleteByIdsQuery(dropIds);
              overflowDropped = dropIds.length;
              yield* upsertExpiredSummary({
                recipient: notice.recipient,
                sourceId: notice.sourceId,
                sourceLabel: notice.sourceLabel,
                access: notice.access,
                onSettled: notice.onSettled,
                nowIso: options.overflow.nowIso,
                addedCount: overflowDropped,
                buildSummary: options.overflow.buildSummary,
              });
            }
          }

          return {
            enqueued: true,
            replaced,
            ...(options?.consumeWebhookId === undefined ? {} : { consumed: true }),
            ...(overflowDropped > 0 ? { overflowDropped } : {}),
            notice: saved,
          } satisfies EnqueueNoticeResult;
        }),
      )
      .pipe(Effect.catchTags(inboxErrors));
  });

  const expireNoticesWithSummaries = Effect.fn("CompanionInboxStore.expireNoticesWithSummaries")(
    function* (
      ids: ReadonlyArray<string>,
      nowIso: string,
      buildSummary: (
        group: ExpireSummaryGroup,
      ) => Effect.Effect<WebhookExpiredSummarySpec, InboxPayloadCodecError>,
    ) {
      if (ids.length === 0) {
        return { expiredIds: [], summaries: [] } satisfies ExpireWithSummariesResult;
      }

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const expiredRows = yield* markExpiredReturningQuery([...ids]);
            const groups = new Map<
              string,
              {
                readonly recipient: ThreadRef;
                readonly sourceId: string;
                readonly sourceLabel: string | null;
                readonly access: McpAccess;
                readonly onSettled: InboxOnSettled;
                readonly count: number;
              }
            >();
            for (const row of expiredRows) {
              if (row.source !== "webhook" || row.kind !== "webhook") {
                continue;
              }
              const recipient: ThreadRef = {
                environmentId: row.recipientEnvironmentId,
                threadId: row.recipientThreadId,
              };
              const key = `${threadRefKey(recipient)}|${row.sourceId}`;
              const existing = groups.get(key);
              groups.set(key, {
                recipient,
                sourceId: row.sourceId,
                sourceLabel: existing?.sourceLabel ?? row.sourceLabel,
                access: existing?.access ?? row.access,
                onSettled: existing?.onSettled ?? row.onSettled,
                count: (existing?.count ?? 0) + 1,
              });
            }

            const summaries: Array<InboxNoticeHeader> = [];
            for (const group of groups.values()) {
              const summaryHeader = yield* upsertExpiredSummary({
                recipient: group.recipient,
                sourceId: group.sourceId,
                sourceLabel: group.sourceLabel,
                access: group.access,
                onSettled: group.onSettled,
                nowIso,
                addedCount: group.count,
                buildSummary: (existingPayloadJson, addedCount) =>
                  buildSummary({
                    recipient: group.recipient,
                    sourceId: group.sourceId,
                    sourceLabel: group.sourceLabel,
                    access: group.access,
                    onSettled: group.onSettled,
                    existingPayloadJson,
                    addedCount,
                  }),
              });
              summaries.push(summaryHeader);
            }

            return {
              expiredIds: expiredRows.map((row) => row.id),
              summaries,
            } satisfies ExpireWithSummariesResult;
          }),
        )
        .pipe(Effect.catchTags(inboxErrors));
    },
  );

  const listUndeliveredHeaders = listUndeliveredHeadersQuery(undefined).pipe(
    Effect.map((rows) => rows.map(toHeader)),
    Effect.catchTags(inboxErrors),
  );

  const listUndeliveredHeadersForRecipient = Effect.fn(
    "CompanionInboxStore.listUndeliveredHeadersForRecipient",
  )(function* (recipient: ThreadRef) {
    const rows = yield* listUndeliveredHeadersForRecipientQuery(recipient).pipe(
      Effect.catchTags(inboxErrors),
    );
    return rows.map(toHeader);
  });

  const listUndeliveredHeadersForSource = Effect.fn(
    "CompanionInboxStore.listUndeliveredHeadersForSource",
  )(function* (recipient: ThreadRef, sourceId: string) {
    const rows = yield* listUndeliveredHeadersForSourceQuery({
      environmentId: recipient.environmentId,
      threadId: recipient.threadId,
      sourceId,
    }).pipe(Effect.catchTags(inboxErrors));
    return rows.map(toHeader);
  });

  const listUndeliveredEnvironmentIds = listUndeliveredEnvironmentIdsQuery(undefined).pipe(
    Effect.map((rows) => rows.map((row) => row.environmentId)),
    Effect.catchTags(inboxErrors),
  );

  const listUndeliveredBySourceAndKind = Effect.fn(
    "CompanionInboxStore.listUndeliveredBySourceAndKind",
  )(function* (source: InboxNoticeSource, kind: string) {
    const rows = yield* listUndeliveredBySourceAndKindQuery({ source, kind }).pipe(
      Effect.catchTags(inboxErrors),
    );
    return rows.map((row): UndeliveredSourceEntry => ({
      recipient: {
        environmentId: row.recipientEnvironmentId,
        threadId: row.recipientThreadId,
      },
      sourceId: row.sourceId,
      dedupeKey: row.dedupeKey,
    }));
  });

  const loadPayloadsByIds = Effect.fn("CompanionInboxStore.loadPayloadsByIds")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) {
      return new Map<string, string>() as ReadonlyMap<string, string>;
    }
    const rows = yield* loadPayloadsByIdsQuery([...ids]).pipe(Effect.catchTags(inboxErrors));
    return new Map(rows.map((row) => [row.id, row.payloadJson])) as ReadonlyMap<string, string>;
  });

  const updateAvailableAt = Effect.fn("CompanionInboxStore.updateAvailableAt")(function* (
    ids: ReadonlyArray<string>,
    availableAt: string,
  ) {
    if (ids.length === 0) {
      return;
    }
    yield* updateAvailableAtQuery({ ids: [...ids], availableAt }).pipe(
      Effect.catchTags(inboxErrors),
    );
  });

  const updateAccessForSource = Effect.fn("CompanionInboxStore.updateAccessForSource")(function* (
    recipient: ThreadRef,
    sourceId: string,
    access: McpAccess,
  ) {
    yield* updateAccessForSourceQuery({
      environmentId: recipient.environmentId,
      threadId: recipient.threadId,
      sourceId,
      access,
    }).pipe(Effect.catchTags(inboxErrors));
  });

  const markWoken = Effect.fn("CompanionInboxStore.markWoken")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) {
      return [] as ReadonlyArray<string>;
    }
    const rows = yield* markWokenQuery([...ids]).pipe(Effect.catchTags(inboxErrors));
    return rows.map((row) => row.id);
  });

  const markDelivered = Effect.fn("CompanionInboxStore.markDelivered")(function* (
    ids: ReadonlyArray<string>,
    deliveredAt: string,
  ) {
    if (ids.length === 0) {
      return [] as ReadonlyArray<string>;
    }
    const rows = yield* markDeliveredQuery({ ids: [...ids], deliveredAt }).pipe(
      Effect.catchTags(inboxErrors),
    );
    return rows.map((row) => row.id);
  });

  const resetToPending = Effect.fn("CompanionInboxStore.resetToPending")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) {
      return;
    }
    yield* resetToPendingQuery([...ids]).pipe(Effect.catchTags(inboxErrors));
  });

  const resetWokenToPending = resetWokenToPendingQuery(undefined).pipe(
    Effect.map((rows) => rows.length),
    Effect.catchTags(inboxErrors),
  );

  const markExpired = Effect.fn("CompanionInboxStore.markExpired")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) {
      return [] as ReadonlyArray<string>;
    }
    const rows = yield* markExpiredIdsQuery([...ids]).pipe(Effect.catchTags(inboxErrors));
    return rows.map((row) => row.id);
  });

  const pruneTerminal = Effect.fn("CompanionInboxStore.pruneTerminal")(function* (
    olderThanIso: string,
  ) {
    const rows = yield* pruneTerminalQuery(olderThanIso).pipe(Effect.catchTags(inboxErrors));
    return rows.length;
  });

  const deleteByIds = Effect.fn("CompanionInboxStore.deleteByIds")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) {
      return;
    }
    yield* deleteByIdsQuery([...ids]).pipe(Effect.catchTags(inboxErrors));
  });

  const deleteForRecipient = Effect.fn("CompanionInboxStore.deleteForRecipient")(function* (
    recipient: ThreadRef,
  ) {
    yield* deleteForRecipientQuery(recipient).pipe(Effect.catchTags(inboxErrors));
  });

  const deleteUndeliveredForSource = Effect.fn("CompanionInboxStore.deleteUndeliveredForSource")(
    function* (recipient: ThreadRef, sourceId: string) {
      yield* deleteUndeliveredForSourceQuery({
        environmentId: recipient.environmentId,
        threadId: recipient.threadId,
        sourceId,
      }).pipe(Effect.catchTags(inboxErrors));
    },
  );

  const deleteUndeliveredForSourceKind = Effect.fn(
    "CompanionInboxStore.deleteUndeliveredForSourceKind",
  )(function* (
    recipient: ThreadRef,
    sourceId: string,
    kind: string,
    keepDedupeKey?: string | null,
  ) {
    yield* deleteUndeliveredForSourceKindQuery({
      environmentId: recipient.environmentId,
      threadId: recipient.threadId,
      sourceId,
      kind,
      keepDedupeKey: keepDedupeKey ?? null,
    }).pipe(Effect.catchTags(inboxErrors));
  });

  const deleteForEnvironment = Effect.fn("CompanionInboxStore.deleteForEnvironment")(function* (
    environmentId: string,
  ) {
    yield* deleteForEnvironmentQuery(environmentId).pipe(Effect.catchTags(inboxErrors));
  });

  return CompanionInboxStore.of({
    enqueue,
    expireNoticesWithSummaries,
    listUndeliveredHeaders,
    listUndeliveredHeadersForRecipient,
    listUndeliveredHeadersForSource,
    listUndeliveredEnvironmentIds,
    listUndeliveredBySourceAndKind,
    loadPayloadsByIds,
    updateAvailableAt,
    updateAccessForSource,
    markWoken,
    markDelivered,
    resetToPending,
    resetWokenToPending,
    markExpired,
    pruneTerminal,
    deleteByIds,
    deleteForRecipient,
    deleteUndeliveredForSource,
    deleteUndeliveredForSourceKind,
    deleteForEnvironment,
  });
});

export const CompanionInboxStoreLive = Layer.effect(CompanionInboxStore, makeCompanionInboxStore());
