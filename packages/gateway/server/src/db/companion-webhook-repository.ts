import { and, asc, eq, lte } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ThreadRef } from "../companion/follow.ts";
import { GatewayDatabase } from "./database.ts";
import { DatabaseError, queryError } from "./errors.ts";
import {
  companionWebhooks,
  type InboxOnSettled,
  type InboxWakeMode,
  type WebhookVerifyMode,
} from "./schema.ts";

type Row = typeof companionWebhooks.$inferSelect;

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

const toRecord = (row: Row): CompanionWebhookRow => ({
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

const catchQuery = <A>(effect: Effect.Effect<A, EffectDrizzleQueryError>) =>
  effect.pipe(
    Effect.catchTags({
      EffectDrizzleQueryError: (error) => queryError("companionWebhooks", error),
    }),
  );

export class CompanionWebhookRepository extends Context.Service<
  CompanionWebhookRepository,
  {
    readonly create: (webhook: CompanionWebhookRow) => Effect.Effect<void, DatabaseError>;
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
    readonly deleteForRecipient: (recipient: ThreadRef) => Effect.Effect<number, DatabaseError>;
    readonly deleteForEnvironment: (environmentId: string) => Effect.Effect<number, DatabaseError>;
    readonly deleteExpired: (nowIso: string) => Effect.Effect<number, DatabaseError>;
  }
>()("@t3code-gateway/server/db/companion-webhook-repository/CompanionWebhookRepository") {}

export const make = Effect.gen(function* () {
  const { db } = yield* GatewayDatabase;

  const create = (webhook: CompanionWebhookRow) =>
    catchQuery(
      db
        .insert(companionWebhooks)
        .values({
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
        })
        .run()
        .pipe(Effect.asVoid),
    );

  const findById = (id: string) =>
    catchQuery(
      db
        .select()
        .from(companionWebhooks)
        .where(eq(companionWebhooks.id, id))
        .limit(1)
        .all()
        .pipe(Effect.map((rows) => (rows[0] === undefined ? undefined : toRecord(rows[0])))),
    );

  const listAll = catchQuery(
    db
      .select()
      .from(companionWebhooks)
      .orderBy(asc(companionWebhooks.createdAt), asc(companionWebhooks.id))
      .all()
      .pipe(Effect.map((rows) => rows.map(toRecord))),
  );

  const listForRecipient = (recipient: ThreadRef) =>
    catchQuery(
      db
        .select()
        .from(companionWebhooks)
        .where(
          and(
            eq(companionWebhooks.recipientEnvironmentId, recipient.environmentId),
            eq(companionWebhooks.recipientThreadId, recipient.threadId),
          ),
        )
        .orderBy(asc(companionWebhooks.createdAt), asc(companionWebhooks.id))
        .all()
        .pipe(Effect.map((rows) => rows.map(toRecord))),
    );

  const deleteById = (id: string) =>
    catchQuery(
      db
        .delete(companionWebhooks)
        .where(eq(companionWebhooks.id, id))
        .returning({ id: companionWebhooks.id })
        .all()
        .pipe(Effect.map((rows) => rows.length > 0)),
    );

  const deleteForRecipientById = (recipient: ThreadRef, id: string) =>
    catchQuery(
      db
        .delete(companionWebhooks)
        .where(
          and(
            eq(companionWebhooks.id, id),
            eq(companionWebhooks.recipientEnvironmentId, recipient.environmentId),
            eq(companionWebhooks.recipientThreadId, recipient.threadId),
          ),
        )
        .returning({ id: companionWebhooks.id })
        .all()
        .pipe(Effect.map((rows) => rows.length > 0)),
    );

  const deleteForRecipient = (recipient: ThreadRef) =>
    catchQuery(
      db
        .delete(companionWebhooks)
        .where(
          and(
            eq(companionWebhooks.recipientEnvironmentId, recipient.environmentId),
            eq(companionWebhooks.recipientThreadId, recipient.threadId),
          ),
        )
        .returning({ id: companionWebhooks.id })
        .all()
        .pipe(Effect.map((rows) => rows.length)),
    );

  const deleteForEnvironment = (environmentId: string) =>
    catchQuery(
      db
        .delete(companionWebhooks)
        .where(eq(companionWebhooks.recipientEnvironmentId, environmentId))
        .returning({ id: companionWebhooks.id })
        .all()
        .pipe(Effect.map((rows) => rows.length)),
    );

  const deleteExpired = (nowIso: string) =>
    catchQuery(
      db
        .delete(companionWebhooks)
        .where(lte(companionWebhooks.expiresAt, nowIso))
        .returning({ id: companionWebhooks.id })
        .all()
        .pipe(Effect.map((rows) => rows.length)),
    );

  return CompanionWebhookRepository.of({
    create,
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

export const layer = Layer.effect(CompanionWebhookRepository, make);
