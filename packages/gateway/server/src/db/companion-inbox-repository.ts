import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type * as SqlError from "effect/sql/SqlError";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ThreadRef } from "../companion/follow.ts";
import { GatewayDatabase } from "./database.ts";
import { DatabaseError, queryError } from "./errors.ts";
import {
  companionInboxNotices,
  companionWebhooks,
  type InboxDeliveryState,
  type InboxNoticeSource,
  type InboxOnSettled,
  type InboxWakeMode,
} from "./schema.ts";

type Row = typeof companionInboxNotices.$inferSelect;

const UNDELIVERED_STATES: ReadonlyArray<InboxDeliveryState> = ["pending", "woken"];

export interface InboxNoticeRecord {
  readonly id: string;
  readonly recipient: ThreadRef;
  readonly source: InboxNoticeSource;
  readonly sourceId: string;
  readonly sourceLabel: string | null;
  readonly kind: string;
  readonly dedupeKey: string | null;
  readonly coalesceKey: string | null;
  readonly payloadJson: string;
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

export type NewInboxNoticeRecord = Omit<InboxNoticeRecord, "deliveryState" | "deliveredAt">;

export interface EnqueueNoticeResult {
  readonly enqueued: boolean;
  readonly replaced: boolean;
  readonly consumed?: boolean;
  readonly notice: InboxNoticeRecord;
}

const toRecord = (row: Row): InboxNoticeRecord => ({
  id: row.id,
  recipient: { environmentId: row.recipientEnvironmentId, threadId: row.recipientThreadId },
  source: row.source,
  sourceId: row.sourceId,
  sourceLabel: row.sourceLabel,
  kind: row.kind,
  dedupeKey: row.dedupeKey,
  coalesceKey: row.coalesceKey,
  payloadJson: row.payloadJson,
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

const catchQuery = <A>(effect: Effect.Effect<A, EffectDrizzleQueryError | SqlError.SqlError>) =>
  effect.pipe(
    Effect.catchTags({
      EffectDrizzleQueryError: (error) => queryError("companionInbox", error),
      SqlError: (error) =>
        Effect.fail(
          new DatabaseError({ operation: "companionInbox", reason: "query", cause: error }),
        ),
    }),
  );

export class CompanionInboxRepository extends Context.Service<
  CompanionInboxRepository,
  {
    readonly enqueue: (
      notice: NewInboxNoticeRecord,
      options?: { readonly consumeWebhookId?: string },
    ) => Effect.Effect<EnqueueNoticeResult, DatabaseError>;
    readonly listUndelivered: Effect.Effect<ReadonlyArray<InboxNoticeRecord>, DatabaseError>;
    readonly listUndeliveredForRecipient: (
      recipient: ThreadRef,
    ) => Effect.Effect<ReadonlyArray<InboxNoticeRecord>, DatabaseError>;
    readonly listUndeliveredForSource: (
      recipient: ThreadRef,
      sourceId: string,
    ) => Effect.Effect<ReadonlyArray<InboxNoticeRecord>, DatabaseError>;
    readonly updateAvailableAt: (
      ids: ReadonlyArray<string>,
      availableAt: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly markWoken: (ids: ReadonlyArray<string>) => Effect.Effect<void, DatabaseError>;
    readonly markDelivered: (
      ids: ReadonlyArray<string>,
      deliveredAt: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly markExpired: (ids: ReadonlyArray<string>) => Effect.Effect<void, DatabaseError>;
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
>()("@t3code-gateway/server/db/companion-inbox-repository/CompanionInboxRepository") {}

export const make = Effect.gen(function* () {
  const { db } = yield* GatewayDatabase;

  const enqueue = Effect.fn("CompanionInboxRepository.enqueue")(function* (
    notice: NewInboxNoticeRecord,
    options?: { readonly consumeWebhookId?: string },
  ) {
    const runEnqueue = <T extends Pick<typeof db, "select" | "insert" | "update" | "delete">>(
      executor: T,
    ) =>
      Effect.gen(function* () {
        if (options?.consumeWebhookId !== undefined) {
          const deleted = yield* executor
            .delete(companionWebhooks)
            .where(eq(companionWebhooks.id, options.consumeWebhookId))
            .returning({ id: companionWebhooks.id })
            .all();
          if (deleted.length === 0) {
            return {
              enqueued: false,
              replaced: false,
              consumed: false,
              notice: { ...notice, deliveryState: "pending", deliveredAt: null },
            } satisfies EnqueueNoticeResult;
          }
        }

        if (notice.dedupeKey !== null) {
          const existingRows = yield* executor
            .select()
            .from(companionInboxNotices)
            .where(
              and(
                eq(companionInboxNotices.recipientEnvironmentId, notice.recipient.environmentId),
                eq(companionInboxNotices.recipientThreadId, notice.recipient.threadId),
                eq(companionInboxNotices.dedupeKey, notice.dedupeKey),
              ),
            )
            .limit(1)
            .all();
          const existing = existingRows[0];
          if (existing !== undefined) {
            return {
              enqueued: false,
              replaced: false,
              ...(options?.consumeWebhookId === undefined ? {} : { consumed: true }),
              notice: toRecord(existing),
            } satisfies EnqueueNoticeResult;
          }
        }

        if (notice.coalesceKey !== null) {
          const coalescedRows = yield* executor
            .select()
            .from(companionInboxNotices)
            .where(
              and(
                eq(companionInboxNotices.recipientEnvironmentId, notice.recipient.environmentId),
                eq(companionInboxNotices.recipientThreadId, notice.recipient.threadId),
                eq(companionInboxNotices.sourceId, notice.sourceId),
                eq(companionInboxNotices.kind, notice.kind),
                eq(companionInboxNotices.coalesceKey, notice.coalesceKey),
                inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
              ),
            )
            .limit(1)
            .all();
          const existing = coalescedRows[0];
          if (existing !== undefined) {
            yield* executor
              .update(companionInboxNotices)
              .set({
                sourceLabel: notice.sourceLabel,
                kind: notice.kind,
                payloadJson: notice.payloadJson,
                access: notice.access,
                wakeMode: notice.wakeMode,
                onSettled: notice.onSettled,
                requestId: notice.requestId,
                availableAt: notice.availableAt,
                createdAt: notice.createdAt,
                expiresAt: notice.expiresAt,
              })
              .where(eq(companionInboxNotices.id, existing.id))
              .run();
            return {
              enqueued: true,
              replaced: true,
              ...(options?.consumeWebhookId === undefined ? {} : { consumed: true }),
              notice: {
                ...notice,
                id: existing.id,
                deliveryState: existing.deliveryState,
                deliveredAt: existing.deliveredAt,
              },
            } satisfies EnqueueNoticeResult;
          }
        }

        const inserted: InboxNoticeRecord = {
          ...notice,
          deliveryState: "pending",
          deliveredAt: null,
        };
        yield* executor
          .insert(companionInboxNotices)
          .values({
            id: inserted.id,
            recipientEnvironmentId: inserted.recipient.environmentId,
            recipientThreadId: inserted.recipient.threadId,
            source: inserted.source,
            sourceId: inserted.sourceId,
            sourceLabel: inserted.sourceLabel,
            kind: inserted.kind,
            dedupeKey: inserted.dedupeKey,
            coalesceKey: inserted.coalesceKey,
            payloadJson: inserted.payloadJson,
            access: inserted.access,
            wakeMode: inserted.wakeMode,
            onSettled: inserted.onSettled,
            deliveryState: inserted.deliveryState,
            requestId: inserted.requestId,
            availableAt: inserted.availableAt,
            createdAt: inserted.createdAt,
            expiresAt: inserted.expiresAt,
            deliveredAt: inserted.deliveredAt,
          })
          .run();
        return {
          enqueued: true,
          replaced: false,
          ...(options?.consumeWebhookId === undefined ? {} : { consumed: true }),
          notice: inserted,
        } satisfies EnqueueNoticeResult;
      });

    return options?.consumeWebhookId === undefined
      ? yield* catchQuery(runEnqueue(db))
      : yield* catchQuery(db.transaction((tx) => runEnqueue(tx)));
  });

  const listUndelivered = catchQuery(
    db
      .select()
      .from(companionInboxNotices)
      .where(inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]))
      .orderBy(asc(companionInboxNotices.createdAt), asc(sql`rowid`))
      .all()
      .pipe(Effect.map((rows) => rows.map(toRecord))),
  );

  const listUndeliveredForRecipient = (recipient: ThreadRef) =>
    catchQuery(
      db
        .select()
        .from(companionInboxNotices)
        .where(
          and(
            eq(companionInboxNotices.recipientEnvironmentId, recipient.environmentId),
            eq(companionInboxNotices.recipientThreadId, recipient.threadId),
            inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
          ),
        )
        .orderBy(asc(companionInboxNotices.createdAt), asc(sql`rowid`))
        .all()
        .pipe(Effect.map((rows) => rows.map(toRecord))),
    );

  const listUndeliveredForSource = (recipient: ThreadRef, sourceId: string) =>
    catchQuery(
      db
        .select()
        .from(companionInboxNotices)
        .where(
          and(
            eq(companionInboxNotices.recipientEnvironmentId, recipient.environmentId),
            eq(companionInboxNotices.recipientThreadId, recipient.threadId),
            eq(companionInboxNotices.sourceId, sourceId),
            inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
          ),
        )
        .orderBy(asc(companionInboxNotices.createdAt), asc(sql`rowid`))
        .all()
        .pipe(Effect.map((rows) => rows.map(toRecord))),
    );

  const updateAvailableAt = (ids: ReadonlyArray<string>, availableAt: string) =>
    ids.length === 0
      ? Effect.void
      : catchQuery(
          db
            .update(companionInboxNotices)
            .set({ availableAt })
            .where(inArray(companionInboxNotices.id, [...ids]))
            .run()
            .pipe(Effect.asVoid),
        );

  const markWoken = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.void
      : catchQuery(
          db
            .update(companionInboxNotices)
            .set({ deliveryState: "woken" })
            .where(
              and(
                inArray(companionInboxNotices.id, [...ids]),
                eq(companionInboxNotices.deliveryState, "pending"),
              ),
            )
            .run()
            .pipe(Effect.asVoid),
        );

  const markDelivered = (ids: ReadonlyArray<string>, deliveredAt: string) =>
    ids.length === 0
      ? Effect.void
      : catchQuery(
          db
            .update(companionInboxNotices)
            .set({ deliveryState: "delivered", deliveredAt })
            .where(inArray(companionInboxNotices.id, [...ids]))
            .run()
            .pipe(Effect.asVoid),
        );

  const markExpired = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.void
      : catchQuery(
          db
            .update(companionInboxNotices)
            .set({ deliveryState: "expired" })
            .where(inArray(companionInboxNotices.id, [...ids]))
            .run()
            .pipe(Effect.asVoid),
        );

  const deleteByIds = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.void
      : catchQuery(
          db
            .delete(companionInboxNotices)
            .where(inArray(companionInboxNotices.id, [...ids]))
            .run()
            .pipe(Effect.asVoid),
        );

  const deleteForRecipient = (recipient: ThreadRef) =>
    catchQuery(
      db
        .delete(companionInboxNotices)
        .where(
          and(
            eq(companionInboxNotices.recipientEnvironmentId, recipient.environmentId),
            eq(companionInboxNotices.recipientThreadId, recipient.threadId),
          ),
        )
        .run()
        .pipe(Effect.asVoid),
    );

  const deleteUndeliveredForSource = (recipient: ThreadRef, sourceId: string) =>
    catchQuery(
      db
        .delete(companionInboxNotices)
        .where(
          and(
            eq(companionInboxNotices.recipientEnvironmentId, recipient.environmentId),
            eq(companionInboxNotices.recipientThreadId, recipient.threadId),
            eq(companionInboxNotices.sourceId, sourceId),
            inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
          ),
        )
        .run()
        .pipe(Effect.asVoid),
    );

  const deleteUndeliveredForSourceKind = (
    recipient: ThreadRef,
    sourceId: string,
    kind: string,
    keepDedupeKey?: string | null,
  ) =>
    catchQuery(
      db
        .delete(companionInboxNotices)
        .where(
          and(
            eq(companionInboxNotices.recipientEnvironmentId, recipient.environmentId),
            eq(companionInboxNotices.recipientThreadId, recipient.threadId),
            eq(companionInboxNotices.sourceId, sourceId),
            eq(companionInboxNotices.kind, kind),
            inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
            ...(keepDedupeKey === undefined || keepDedupeKey === null
              ? []
              : [ne(companionInboxNotices.dedupeKey, keepDedupeKey)]),
          ),
        )
        .run()
        .pipe(Effect.asVoid),
    );

  const deleteForEnvironment = (environmentId: string) =>
    catchQuery(
      db
        .delete(companionInboxNotices)
        .where(eq(companionInboxNotices.recipientEnvironmentId, environmentId))
        .run()
        .pipe(Effect.asVoid),
    );

  return CompanionInboxRepository.of({
    enqueue,
    listUndelivered,
    listUndeliveredForRecipient,
    listUndeliveredForSource,
    updateAvailableAt,
    markWoken,
    markDelivered,
    markExpired,
    deleteByIds,
    deleteForRecipient,
    deleteUndeliveredForSource,
    deleteUndeliveredForSourceKind,
    deleteForEnvironment,
  });
});

export const layer = Layer.effect(CompanionInboxRepository, make);
