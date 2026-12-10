import { and, asc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type * as SqlError from "effect/sql/SqlError";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { InboxPayloadCodecError } from "../companion/error.ts";
import { type ThreadRef, threadRefKey } from "../companion/follow.ts";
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
const TERMINAL_STATES: ReadonlyArray<InboxDeliveryState> = ["delivered", "expired"];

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

const headerColumns = {
  id: companionInboxNotices.id,
  recipientEnvironmentId: companionInboxNotices.recipientEnvironmentId,
  recipientThreadId: companionInboxNotices.recipientThreadId,
  source: companionInboxNotices.source,
  sourceId: companionInboxNotices.sourceId,
  sourceLabel: companionInboxNotices.sourceLabel,
  kind: companionInboxNotices.kind,
  dedupeKey: companionInboxNotices.dedupeKey,
  coalesceKey: companionInboxNotices.coalesceKey,
  access: companionInboxNotices.access,
  wakeMode: companionInboxNotices.wakeMode,
  onSettled: companionInboxNotices.onSettled,
  deliveryState: companionInboxNotices.deliveryState,
  requestId: companionInboxNotices.requestId,
  availableAt: companionInboxNotices.availableAt,
  createdAt: companionInboxNotices.createdAt,
  expiresAt: companionInboxNotices.expiresAt,
  deliveredAt: companionInboxNotices.deliveredAt,
};

type HeaderRow = Omit<Row, "payloadJson">;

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

const toRecord = (row: Row): InboxNoticeRecord => ({
  ...toHeader(row),
  payloadJson: row.payloadJson,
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

const catchQueryWithCodec = <A>(
  effect: Effect.Effect<A, EffectDrizzleQueryError | SqlError.SqlError | InboxPayloadCodecError>,
) =>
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
>()("@t3code-gateway/server/db/companion-inbox-repository/CompanionInboxRepository") {}

export const make = Effect.gen(function* () {
  const { db } = yield* GatewayDatabase;

  const upsertExpiredSummary = <
    T extends Pick<typeof db, "select" | "insert" | "update" | "delete">,
  >(
    executor: T,
    params: {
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
    },
  ) =>
    Effect.gen(function* () {
      const existingRows = yield* executor
        .select()
        .from(companionInboxNotices)
        .where(
          and(
            eq(companionInboxNotices.recipientEnvironmentId, params.recipient.environmentId),
            eq(companionInboxNotices.recipientThreadId, params.recipient.threadId),
            eq(companionInboxNotices.source, "webhook"),
            eq(companionInboxNotices.sourceId, params.sourceId),
            eq(companionInboxNotices.kind, "webhook_expired"),
            inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
          ),
        )
        .limit(1)
        .all();
      const existing = existingRows[0];
      const spec = yield* params.buildSummary(existing?.payloadJson ?? null, params.addedCount);
      if (existing !== undefined) {
        yield* executor
          .update(companionInboxNotices)
          .set({
            sourceLabel: params.sourceLabel,
            coalesceKey: spec.coalesceKey,
            payloadJson: spec.payloadJson,
            access: params.access,
            wakeMode: "queue",
            onSettled: params.onSettled,
            requestId: spec.requestId,
            availableAt: params.nowIso,
            createdAt: params.nowIso,
            expiresAt: null,
          })
          .where(eq(companionInboxNotices.id, existing.id))
          .run();
        return {
          ...toHeader(existing),
          sourceLabel: params.sourceLabel,
          coalesceKey: spec.coalesceKey,
          access: params.access,
          wakeMode: "queue",
          onSettled: params.onSettled,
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
          payloadJson: spec.payloadJson,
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
      return inserted;
    });

  const enqueue = Effect.fn("CompanionInboxRepository.enqueue")(function* (
    notice: NewInboxNoticeRecord,
    options?: EnqueueNoticeOptions,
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

        let replaced = false;
        let saved: InboxNoticeRecord | null = null;
        if (notice.coalesceKey !== null) {
          const coalescedRows = yield* executor
            .select()
            .from(companionInboxNotices)
            .where(
              and(
                eq(companionInboxNotices.recipientEnvironmentId, notice.recipient.environmentId),
                eq(companionInboxNotices.recipientThreadId, notice.recipient.threadId),
                eq(companionInboxNotices.sourceId, notice.sourceId),
                eq(companionInboxNotices.coalesceKey, notice.coalesceKey),
                inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
              ),
            )
            .limit(1)
            .all();
          const existing = coalescedRows[0];
          if (existing !== undefined) {
            // Keep the earliest batch anchor for follow notices so rapid turns don't postpone delivery indefinitely.
            const availableAt =
              notice.source === "follow" && existing.availableAt < notice.availableAt
                ? existing.availableAt
                : notice.availableAt;
            yield* executor
              .update(companionInboxNotices)
              .set({
                sourceLabel: notice.sourceLabel,
                kind: notice.kind,
                dedupeKey: notice.dedupeKey,
                payloadJson: notice.payloadJson,
                access: notice.access,
                wakeMode: notice.wakeMode,
                onSettled: notice.onSettled,
                requestId: notice.requestId,
                availableAt,
                createdAt: notice.createdAt,
                expiresAt: notice.expiresAt,
              })
              .where(eq(companionInboxNotices.id, existing.id))
              .run();
            replaced = true;
            saved = {
              ...notice,
              id: existing.id,
              availableAt,
              deliveryState: existing.deliveryState,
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
          saved = inserted;
        }

        let overflowDropped = 0;
        if (
          options?.overflow !== undefined &&
          notice.source === "webhook" &&
          notice.kind === "webhook"
        ) {
          const undelivered = yield* executor
            .select({ id: companionInboxNotices.id })
            .from(companionInboxNotices)
            .where(
              and(
                eq(companionInboxNotices.recipientEnvironmentId, notice.recipient.environmentId),
                eq(companionInboxNotices.recipientThreadId, notice.recipient.threadId),
                eq(companionInboxNotices.source, "webhook"),
                eq(companionInboxNotices.sourceId, notice.sourceId),
                eq(companionInboxNotices.kind, "webhook"),
                inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
              ),
            )
            .orderBy(asc(companionInboxNotices.createdAt), asc(sql`rowid`))
            .all();
          const excess = undelivered.length - options.overflow.maxUndelivered;
          if (excess > 0) {
            const dropIds = undelivered.slice(0, excess).map((row) => row.id);
            yield* executor
              .delete(companionInboxNotices)
              .where(inArray(companionInboxNotices.id, dropIds))
              .run();
            overflowDropped = dropIds.length;
            yield* upsertExpiredSummary(executor, {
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
      });

    const needsTransaction =
      options?.consumeWebhookId !== undefined || options?.overflow !== undefined;
    return needsTransaction
      ? yield* catchQueryWithCodec(db.transaction((tx) => runEnqueue(tx)))
      : yield* catchQueryWithCodec(runEnqueue(db));
  });

  const expireNoticesWithSummaries = (
    ids: ReadonlyArray<string>,
    nowIso: string,
    buildSummary: (
      group: ExpireSummaryGroup,
    ) => Effect.Effect<WebhookExpiredSummarySpec, InboxPayloadCodecError>,
  ) =>
    ids.length === 0
      ? Effect.succeed<ExpireWithSummariesResult>({ expiredIds: [], summaries: [] })
      : catchQueryWithCodec(
          db.transaction((tx) =>
            Effect.gen(function* () {
              const expiredRows = yield* tx
                .update(companionInboxNotices)
                .set({ deliveryState: "expired" })
                .where(
                  and(
                    inArray(companionInboxNotices.id, [...ids]),
                    inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
                  ),
                )
                .returning({
                  id: companionInboxNotices.id,
                  recipientEnvironmentId: companionInboxNotices.recipientEnvironmentId,
                  recipientThreadId: companionInboxNotices.recipientThreadId,
                  source: companionInboxNotices.source,
                  sourceId: companionInboxNotices.sourceId,
                  sourceLabel: companionInboxNotices.sourceLabel,
                  kind: companionInboxNotices.kind,
                  access: companionInboxNotices.access,
                  onSettled: companionInboxNotices.onSettled,
                })
                .all();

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
                const summaryHeader = yield* upsertExpiredSummary(tx, {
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
          ),
        );

  const listUndeliveredHeaders = catchQuery(
    db
      .select(headerColumns)
      .from(companionInboxNotices)
      .where(inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]))
      .orderBy(asc(companionInboxNotices.createdAt), asc(sql`rowid`))
      .all()
      .pipe(Effect.map((rows) => rows.map(toHeader))),
  );

  const listUndeliveredHeadersForRecipient = (recipient: ThreadRef) =>
    catchQuery(
      db
        .select(headerColumns)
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
        .pipe(Effect.map((rows) => rows.map(toHeader))),
    );

  const listUndeliveredHeadersForSource = (recipient: ThreadRef, sourceId: string) =>
    catchQuery(
      db
        .select(headerColumns)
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
        .pipe(Effect.map((rows) => rows.map(toHeader))),
    );

  const listUndeliveredEnvironmentIds = catchQuery(
    db
      .selectDistinct({ environmentId: companionInboxNotices.recipientEnvironmentId })
      .from(companionInboxNotices)
      .where(inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]))
      .all()
      .pipe(Effect.map((rows) => rows.map((row) => row.environmentId))),
  );

  const listUndeliveredBySourceAndKind = (source: InboxNoticeSource, kind: string) =>
    catchQuery(
      db
        .select({
          recipientEnvironmentId: companionInboxNotices.recipientEnvironmentId,
          recipientThreadId: companionInboxNotices.recipientThreadId,
          sourceId: companionInboxNotices.sourceId,
          dedupeKey: companionInboxNotices.dedupeKey,
        })
        .from(companionInboxNotices)
        .where(
          and(
            eq(companionInboxNotices.source, source),
            eq(companionInboxNotices.kind, kind),
            inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
          ),
        )
        .all()
        .pipe(
          Effect.map((rows) =>
            rows.map((row): UndeliveredSourceEntry => ({
              recipient: {
                environmentId: row.recipientEnvironmentId,
                threadId: row.recipientThreadId,
              },
              sourceId: row.sourceId,
              dedupeKey: row.dedupeKey,
            })),
          ),
        ),
    );

  const loadPayloadsByIds = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed(new Map<string, string>() as ReadonlyMap<string, string>)
      : catchQuery(
          db
            .select({
              id: companionInboxNotices.id,
              payloadJson: companionInboxNotices.payloadJson,
            })
            .from(companionInboxNotices)
            .where(inArray(companionInboxNotices.id, [...ids]))
            .all()
            .pipe(
              Effect.map(
                (rows): ReadonlyMap<string, string> =>
                  new Map(rows.map((row) => [row.id, row.payloadJson])),
              ),
            ),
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

  const updateAccessForSource = (recipient: ThreadRef, sourceId: string, access: McpAccess) =>
    catchQuery(
      db
        .update(companionInboxNotices)
        .set({ access })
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

  const markWoken = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed<ReadonlyArray<string>>([])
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
            .returning({ id: companionInboxNotices.id })
            .all()
            .pipe(Effect.map((rows) => rows.map((row) => row.id))),
        );

  const markDelivered = (ids: ReadonlyArray<string>, deliveredAt: string) =>
    ids.length === 0
      ? Effect.succeed<ReadonlyArray<string>>([])
      : catchQuery(
          db
            .update(companionInboxNotices)
            .set({ deliveryState: "delivered", deliveredAt })
            .where(
              and(
                inArray(companionInboxNotices.id, [...ids]),
                inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
              ),
            )
            .returning({ id: companionInboxNotices.id })
            .all()
            .pipe(Effect.map((rows) => rows.map((row) => row.id))),
        );

  const resetToPending = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.void
      : catchQuery(
          db
            .update(companionInboxNotices)
            .set({ deliveryState: "pending", deliveredAt: null })
            .where(inArray(companionInboxNotices.id, [...ids]))
            .run()
            .pipe(Effect.asVoid),
        );

  const resetWokenToPending = catchQuery(
    db
      .update(companionInboxNotices)
      .set({ deliveryState: "pending" })
      .where(eq(companionInboxNotices.deliveryState, "woken"))
      .returning({ id: companionInboxNotices.id })
      .all()
      .pipe(Effect.map((rows) => rows.length)),
  );

  const markExpired = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed<ReadonlyArray<string>>([])
      : catchQuery(
          db
            .update(companionInboxNotices)
            .set({ deliveryState: "expired" })
            .where(
              and(
                inArray(companionInboxNotices.id, [...ids]),
                inArray(companionInboxNotices.deliveryState, [...UNDELIVERED_STATES]),
              ),
            )
            .returning({ id: companionInboxNotices.id })
            .all()
            .pipe(Effect.map((rows) => rows.map((row) => row.id))),
        );

  const pruneTerminal = (olderThanIso: string) =>
    catchQuery(
      db
        .delete(companionInboxNotices)
        .where(
          and(
            inArray(companionInboxNotices.deliveryState, [...TERMINAL_STATES]),
            lte(
              sql`coalesce(${companionInboxNotices.deliveredAt}, ${companionInboxNotices.expiresAt}, ${companionInboxNotices.createdAt})`,
              olderThanIso,
            ),
          ),
        )
        .returning({ id: companionInboxNotices.id })
        .all()
        .pipe(Effect.map((rows) => rows.length)),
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

export const layer = Layer.effect(CompanionInboxRepository, make);
