import { randomUUID } from "node:crypto";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@tarik02/t3code-client/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  CompanionInboxRepository,
  type EnqueueNoticeResult,
  type InboxNoticeHeader,
  type UndeliveredSourceEntry,
} from "../db/companion-inbox-repository.ts";
import type { DatabaseError } from "../db/errors.ts";
import type { InboxNoticeSource, InboxOnSettled, InboxWakeMode } from "../db/schema.ts";
import { CompanionEnvironments } from "./environments.ts";
import { InboxPayloadCodecError } from "./error.ts";
import { type ThreadRef, threadRefKey } from "./follow.ts";
import {
  awaitsUserReply,
  batchRequestId,
  FollowNoticePayloadSchema,
  inTurn,
  type NoticePayload,
} from "./turn.ts";
import {
  callerMessages,
  deliveryRoute,
  emptyYield,
  wakeMessage,
  type YieldResult,
} from "./yield.ts";

const tickInterval = Duration.seconds(2);
/** The longest one round of inbox deliveries may take. */
const tickTimeout = Duration.seconds(60);
/** How long a wake that failed waits before it is tried again. */
const retryDelay = Duration.seconds(30);
const deliveryTimeout = Duration.seconds(30);
/** How long delivered/expired rows stay in SQLite for crash-window dedupe before pruning. */
export const terminalNoticeRetentionMs = 60 * 60 * 1_000;
const pruneIntervalMs = 10 * 60 * 1_000;

export { FollowNoticePayloadSchema } from "./turn.ts";

const FollowNoticePayloadJson = Schema.fromJsonString(FollowNoticePayloadSchema);
const encodeFollowNoticePayloadJson = Schema.encodeEffect(FollowNoticePayloadJson);
const decodeFollowNoticePayloadJson = Schema.decodeUnknownEffect(FollowNoticePayloadJson);

export interface EnqueueNoticeInput {
  readonly recipient: ThreadRef;
  readonly source: InboxNoticeSource;
  readonly sourceId: string;
  readonly sourceLabel?: string | null;
  readonly kind: string;
  readonly dedupeKey?: string | null;
  readonly coalesceKey?: string | null;
  readonly payload: NoticePayload;
  readonly access: McpAccess;
  readonly wakeMode?: InboxWakeMode;
  readonly onSettled?: InboxOnSettled;
  readonly requestId: string;
  /** Earliest epoch ms when this notice may trigger delivery; defaults to `now`. */
  readonly availableAtMs?: number;
  /** Epoch ms after which an undelivered notice expires; `null` never expires. */
  readonly expiresAtMs?: number | null;
}

interface Waiter {
  readonly ref: ThreadRef;
  readonly sinceMs: number;
  readonly done: Deferred.Deferred<YieldResult>;
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const parseIsoMs = (value: string): number => {
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : 0;
};

const logDatabaseError = (operation: string) => (effect: Effect.Effect<unknown, DatabaseError>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchTag("DatabaseError", (error) =>
      Effect.logWarning(`Could not ${operation} companion inbox`).pipe(
        Effect.annotateLogs({ reason: error.message }),
      ),
    ),
  );

const encodePayload = (payload: NoticePayload) =>
  encodeFollowNoticePayloadJson(payload).pipe(
    Effect.mapError((cause) => new InboxPayloadCodecError({ operation: "encode", cause })),
  );

const decodePayload = (noticeId: string, payloadJson: string) =>
  decodeFollowNoticePayloadJson(payloadJson).pipe(
    Effect.mapError(
      (cause) => new InboxPayloadCodecError({ operation: "decode", noticeId, cause }),
    ),
  );

/**
 * Selects the notices for one recipient that are ready to deliver at `nowMs`.
 *
 * Follow notices share a fixed batch window anchored at the oldest pending follow notice, so
 * once any follow notice is ready (or already woken), all pending follow notices for that
 * recipient are delivered together. Other sources become ready individually at `availableAt`.
 */
export function selectReadyNotices<
  T extends Pick<InboxNoticeHeader, "source" | "deliveryState" | "availableAt">,
>(records: ReadonlyArray<T>, nowMs: number): ReadonlyArray<T> {
  const followReady = records.some(
    (record) =>
      record.source === "follow" &&
      (record.deliveryState === "woken" || parseIsoMs(record.availableAt) <= nowMs),
  );
  return records.filter((record) =>
    record.source === "follow"
      ? followReady
      : record.deliveryState === "woken" || parseIsoMs(record.availableAt) <= nowMs,
  );
}

export class CompanionInbox extends Context.Service<
  CompanionInbox,
  {
    readonly enqueue: (
      input: EnqueueNoticeInput,
    ) => Effect.Effect<EnqueueNoticeResult, DatabaseError | InboxPayloadCodecError>;
    /**
     * Drains ready notices for `recipient`, or blocks until notices arrive or `recipient` gets a
     * message, or `seconds` pass. A newer `yield` of the same recipient ends this one empty.
     */
    readonly yield: (recipient: ThreadRef, seconds: number) => Effect.Effect<YieldResult>;
    /** Updates known recipient thread states and clears retry backoff on reconnect. */
    readonly snapshot: (
      environmentId: string,
      list: OrchestrationV2ThreadShellSnapshot,
    ) => Effect.Effect<void>;
    readonly ingest: (
      environmentId: string,
      shell: OrchestrationV2ThreadShell,
    ) => Effect.Effect<void>;
    readonly forget: (environmentId: string, threadId: string) => Effect.Effect<void>;
    readonly dropSource: (recipient: ThreadRef, sourceId: string) => Effect.Effect<void>;
    readonly dropSourceKind: (
      recipient: ThreadRef,
      sourceId: string,
      kind: string,
      keepDedupeKey?: string | null,
    ) => Effect.Effect<void>;
    readonly updateSourceAccess: (
      recipient: ThreadRef,
      sourceId: string,
      access: McpAccess,
    ) => Effect.Effect<void>;
    readonly listUndeliveredSourceKinds: (
      source: InboxNoticeSource,
      kind: string,
    ) => Effect.Effect<ReadonlyArray<UndeliveredSourceEntry>, DatabaseError>;
    readonly forgetEnvironment: (environmentId: string) => Effect.Effect<void>;
    /** Environments with undelivered notices or waiting `yield` callers. */
    readonly environmentIds: Effect.Effect<ReadonlySet<string>>;
    /** Runs one expiration, pruning, delivery, and caller-message check round. */
    readonly tick: Effect.Effect<void>;
    /** Delivers due inbox notices until interrupted. */
    readonly run: Effect.Effect<never>;
  }
>()("@t3code-gateway/server/companion/inbox/CompanionInbox") {}

export const make = Effect.gen(function* () {
  const environments = yield* CompanionEnvironments;
  const repository = yield* CompanionInboxRepository;
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  const nextId = Option.isSome(random) ? random.value.uuidV4() : Effect.sync(() => randomUUID());
  const lock = yield* Semaphore.make(1);
  const locked = Semaphore.withPermits(lock, 1);

  // On restart, any wake sent before the crash may have been lost; reset `woken` rows so a fresh wake goes out.
  const resetCount = yield* repository.resetWokenToPending;
  if (resetCount > 0) {
    yield* Effect.logInfo(
      `Reset ${resetCount} woken companion inbox notices to pending on startup`,
    );
  }

  /** Latest thread shell known for each recipient thread, by thread ref key. */
  const seen = new Map<string, OrchestrationV2ThreadShell>();
  /** When a failed wake for a recipient thread will be retried. */
  const retryAt = new Map<string, number>();
  /** Whether a recipient's latest message asks the user, cached by shell updatedAt. */
  const askedUser = new Map<string, { readonly version: number; readonly awaits: boolean }>();
  const waiters = new Map<string, Waiter>();
  let lastPruneAtMs = -pruneIntervalMs;

  const clearRecipientMemory = (key: string) => {
    seen.delete(key);
    retryAt.delete(key);
    askedUser.delete(key);
  };

  /** Loads and decodes payloads for `headers`, logging and deleting any corrupt rows. */
  const loadValidPayloads = Effect.fn("CompanionInbox.loadValidPayloads")(function* (
    headers: ReadonlyArray<InboxNoticeHeader>,
  ) {
    const payloadsById = yield* repository.loadPayloadsByIds(headers.map((header) => header.id));
    const valid: Array<{ readonly id: string; readonly payload: NoticePayload }> = [];
    const corruptIds: Array<string> = [];
    for (const header of headers) {
      const raw = payloadsById.get(header.id);
      if (raw === undefined) {
        continue;
      }
      const decoded = yield* decodePayload(header.id, raw).pipe(
        Effect.catchTag("InboxPayloadCodecError", (error) =>
          Effect.logWarning("Dropping undecodable companion inbox notice").pipe(
            Effect.annotateLogs({ noticeId: header.id, reason: error.message }),
            Effect.as(null),
          ),
        ),
      );
      if (decoded === null) {
        corruptIds.push(header.id);
      } else {
        valid.push({ id: header.id, payload: decoded });
      }
    }
    if (corruptIds.length > 0) {
      yield* repository
        .deleteByIds(corruptIds)
        .pipe(logDatabaseError("drop undecodable notices from"));
    }
    return valid;
  });

  const enqueue = Effect.fn("CompanionInbox.enqueue")(function* (input: EnqueueNoticeInput) {
    const nowMs = yield* Clock.currentTimeMillis;
    const id = yield* nextId;
    const createdAt = iso(nowMs);
    const availableAt = iso(input.availableAtMs ?? nowMs);
    const expiresAt =
      input.expiresAtMs === undefined || input.expiresAtMs === null ? null : iso(input.expiresAtMs);
    const payloadJson = yield* encodePayload(input.payload);
    return yield* locked(
      repository.enqueue({
        id,
        recipient: input.recipient,
        source: input.source,
        sourceId: input.sourceId,
        sourceLabel: input.sourceLabel ?? null,
        kind: input.kind,
        dedupeKey: input.dedupeKey ?? null,
        coalesceKey: input.coalesceKey ?? null,
        payloadJson,
        access: input.access,
        wakeMode: input.wakeMode ?? "queue",
        onSettled: input.onSettled ?? "deliver",
        requestId: input.requestId,
        availableAt,
        createdAt,
        expiresAt,
      }),
    );
  });

  /**
   * Whether the recipient ended its turn asking the user something in plain words, with no answer
   * yet: a wake would start a turn over the user's reply, so it waits for that reply. Read once
   * per change of the recipient's row.
   */
  const awaitsUser = Effect.fn("CompanionInbox.awaitsUser")(function* (
    recipient: ThreadRef,
    shell: OrchestrationV2ThreadShell | undefined,
  ) {
    const key = threadRefKey(recipient);
    const version = shell === undefined ? null : DateTime.toEpochMillis(shell.updatedAt);
    const cached = askedUser.get(key);
    if (version !== null && cached?.version === version) {
      return cached.awaits;
    }
    const awaits = yield* environments.resolve(recipient.environmentId).pipe(
      Effect.flatMap((environment) => environment.readThread(recipient.threadId)),
      Effect.map((projection) => awaitsUserReply(projection.messages)),
      Effect.catchTags({
        CompanionEnvironmentError: (error) =>
          Effect.logWarning(`Companion could not read the messages of ${key}`).pipe(
            Effect.annotateLogs({ reason: error.message }),
            Effect.as(false),
          ),
        CompanionUnknownEnvironmentError: () => Effect.succeed(false),
      }),
    );
    if (version !== null) {
      askedUser.set(key, { version, awaits });
    }
    return awaits;
  });

  /**
   * Claims fresh ready notices for `recipient` under `lock` and hands ONLY the rows actually
   * transitioned to `delivered` to `waiter`.
   */
  const handToYieldLocked = Effect.fn("CompanionInbox.handToYieldLocked")(function* (
    waiter: Waiter,
    ready: ReadonlyArray<InboxNoticeHeader>,
    nowMs: number,
  ) {
    if (yield* Deferred.isDone(waiter.done)) {
      return;
    }
    const valid = yield* loadValidPayloads(ready).pipe(
      Effect.catchTag("DatabaseError", (error) =>
        Effect.logWarning("Could not load companion inbox payloads for yield").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as<ReadonlyArray<{ readonly id: string; readonly payload: NoticePayload }>>([]),
        ),
      ),
    );
    if (valid.length === 0) {
      return;
    }
    const claimedIds = yield* repository
      .markDelivered(
        valid.map((entry) => entry.id),
        iso(nowMs),
      )
      .pipe(
        Effect.catchTag("DatabaseError", (error) =>
          Effect.logWarning("Could not claim companion inbox notices for yield").pipe(
            Effect.annotateLogs({ reason: error.message }),
            Effect.as<ReadonlyArray<string>>([]),
          ),
        ),
      );
    if (claimedIds.length === 0) {
      return;
    }
    const claimedSet = new Set(claimedIds);
    const claimedPayloads = valid
      .filter((entry) => claimedSet.has(entry.id))
      .map((entry) => entry.payload);
    const taken = yield* Deferred.succeed(waiter.done, {
      notices: claimedPayloads,
      messages: [],
      timedOut: false,
    });
    if (taken) {
      retryAt.delete(threadRefKey(waiter.ref));
    } else {
      // Waiter timed out between the isDone check and succeed: put rows back so nothing is lost.
      yield* repository
        .resetToPending(claimedIds)
        .pipe(logDatabaseError("restore timed-out yield in"));
    }
  });

  const sendWake = Effect.fn("CompanionInbox.sendWake")(function* (
    recipient: ThreadRef,
    ready: ReadonlyArray<InboxNoticeHeader>,
  ) {
    const first = ready[0];
    if (first === undefined) {
      return "nothing" as const;
    }
    const requestId = batchRequestId(ready.map((record) => record.requestId));
    const environment = yield* environments.resolve(recipient.environmentId);
    return yield* environment
      .sendAgentMessage({
        threadId: recipient.threadId,
        message: wakeMessage,
        requestId,
        access: first.access,
      })
      .pipe(
        Effect.timeout(deliveryTimeout),
        Effect.as("sent" as const),
        Effect.catchTags({
          // T3 Code said no, such as to a deleted thread: trying again changes nothing.
          CompanionSendError: (error) =>
            Effect.logWarning(`Companion could not wake ${threadRefKey(recipient)}`).pipe(
              Effect.annotateLogs({ reason: error.message }),
              Effect.as(error.refused ? ("refused" as const) : ("failed" as const)),
            ),
          TimeoutError: () =>
            Effect.logWarning(`Companion wake of ${threadRefKey(recipient)} timed out`).pipe(
              Effect.as("failed" as const),
            ),
        }),
      );
  });

  /** Ends a waiting `yield` whose thread got a message: the caller should answer it. */
  const wakeOnMessages = Effect.gen(function* () {
    for (const [key, waiter] of waiters) {
      const shell = seen.get(key);
      const latestMs =
        shell !== undefined && shell.latestUserMessageAt !== null
          ? DateTime.toEpochMillis(shell.latestUserMessageAt)
          : 0;
      if (latestMs <= waiter.sinceMs) {
        continue;
      }
      const environment = yield* environments.resolve(waiter.ref.environmentId);
      const messages = callerMessages(
        (yield* environment.readThread(waiter.ref.threadId)).messages,
        waiter.sinceMs,
      );
      if (messages.length > 0) {
        yield* Deferred.succeed(waiter.done, { notices: [], messages, timedOut: false });
      }
    }
  }).pipe(
    Effect.catchTags({
      CompanionEnvironmentError: (error) =>
        Effect.logWarning("Companion could not read a waiting caller's messages").pipe(
          Effect.annotateLogs({ reason: error.message }),
        ),
      CompanionUnknownEnvironmentError: () => Effect.void,
    }),
  );

  const expireDue = Effect.fn("CompanionInbox.expireDue")(function* (
    undelivered: ReadonlyArray<InboxNoticeHeader>,
    nowMs: number,
  ) {
    const expiredIds: Array<string> = [];
    const remaining: Array<InboxNoticeHeader> = [];
    for (const record of undelivered) {
      if (record.expiresAt !== null && parseIsoMs(record.expiresAt) <= nowMs) {
        expiredIds.push(record.id);
      } else {
        remaining.push(record);
      }
    }
    if (expiredIds.length > 0) {
      yield* locked(repository.markExpired(expiredIds).pipe(logDatabaseError("expire notices in")));
    }
    return remaining;
  });

  const maybePruneTerminal = (nowMs: number) =>
    nowMs - lastPruneAtMs < pruneIntervalMs
      ? Effect.void
      : Effect.gen(function* () {
          lastPruneAtMs = nowMs;
          const cutoff = iso(nowMs - terminalNoticeRetentionMs);
          yield* repository
            .pruneTerminal(cutoff)
            .pipe(logDatabaseError("prune terminal notices in"));
        });

  const readRecipientFresh = (recipient: ThreadRef, nowMs: number) =>
    repository.listUndeliveredHeadersForRecipient(recipient).pipe(
      Effect.map((records) =>
        records.filter(
          (record) => record.expiresAt === null || parseIsoMs(record.expiresAt) > nowMs,
        ),
      ),
      Effect.catchTag("DatabaseError", (error) =>
        Effect.logWarning("Could not read companion inbox for recipient").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as<ReadonlyArray<InboxNoticeHeader>>([]),
        ),
      ),
    );

  const tick = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* maybePruneTerminal(nowMs);

    const loaded = yield* repository.listUndeliveredHeaders.pipe(
      Effect.catchTag("DatabaseError", (error) =>
        Effect.logWarning("Could not load companion inbox notices").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as<ReadonlyArray<InboxNoticeHeader>>([]),
        ),
      ),
    );
    const active = yield* expireDue(loaded, nowMs);

    const recipients = new Map<string, ThreadRef>();
    for (const record of active) {
      const key = threadRefKey(record.recipient);
      if (!recipients.has(key)) {
        recipients.set(key, record.recipient);
      }
    }

    for (const key of retryAt.keys()) {
      if (!recipients.has(key)) {
        retryAt.delete(key);
      }
    }

    for (const [key, recipient] of recipients) {
      // Phase 1: under lock, re-read fresh recipient state and hand directly to a waiter if yielding.
      const decision = yield* locked(
        Effect.gen(function* () {
          const currentNowMs = yield* Clock.currentTimeMillis;
          const records = yield* readRecipientFresh(recipient, currentNowMs);
          const ready = selectReadyNotices(records, currentNowMs);
          if (ready.length === 0) {
            return { kind: "skip" as const };
          }
          const hasOutstandingWake = records.some((record) => record.deliveryState === "woken");
          const shell = seen.get(key);
          const waiter = waiters.get(key);
          const route = deliveryRoute({
            yielding: waiter !== undefined,
            inTurn: shell !== undefined && inTurn(shell, currentNowMs),
            coolingDown: hasOutstandingWake || (retryAt.get(key) ?? 0) > currentNowMs,
          });
          if (route === "hold") {
            return { kind: "skip" as const };
          }
          if (route === "yield" && waiter !== undefined) {
            yield* handToYieldLocked(waiter, ready, currentNowMs);
            return { kind: "done" as const };
          }
          return { kind: "check_wake" as const, shell };
        }),
      );

      if (decision.kind !== "check_wake") {
        continue;
      }

      // Phase 2: network check outside lock.
      if (yield* awaitsUser(recipient, decision.shell)) {
        continue;
      }

      // Phase 3: re-read fresh state under lock right before sending wake so drained notices never trigger a spurious wake.
      const toWake = yield* locked(
        Effect.gen(function* () {
          const currentNowMs = yield* Clock.currentTimeMillis;
          const records = yield* readRecipientFresh(recipient, currentNowMs);
          const ready = selectReadyNotices(records, currentNowMs);
          if (ready.length === 0) {
            return null;
          }
          const hasOutstandingWake = records.some((record) => record.deliveryState === "woken");
          const shell = seen.get(key);
          const waiter = waiters.get(key);
          const route = deliveryRoute({
            yielding: waiter !== undefined,
            inTurn: shell !== undefined && inTurn(shell, currentNowMs),
            coolingDown: hasOutstandingWake || (retryAt.get(key) ?? 0) > currentNowMs,
          });
          if (route === "yield" && waiter !== undefined) {
            yield* handToYieldLocked(waiter, ready, currentNowMs);
            return null;
          }
          if (route !== "send") {
            return null;
          }
          return { ready, nowMs: currentNowMs };
        }),
      );

      if (toWake === null) {
        continue;
      }

      const delivered = Effect.gen(function* () {
        const outcome = yield* sendWake(recipient, toWake.ready);
        if (outcome === "failed") {
          retryAt.set(key, toWake.nowMs + Duration.toMillis(retryDelay));
        } else if (outcome !== "nothing") {
          retryAt.delete(key);
          yield* locked(
            repository
              .markWoken(toWake.ready.map((record) => record.id))
              .pipe(logDatabaseError("mark woken in")),
          );
          yield* Effect.logInfo(`Companion woke ${key} for ${toWake.ready.length} notices`);
        }
      });
      yield* delivered.pipe(
        // Disabled or temporarily unavailable environments wait to return; notices stay queued.
        Effect.catchTag("CompanionUnknownEnvironmentError", () => Effect.void),
      );
    }

    yield* wakeOnMessages;
  });

  const yieldFor = Effect.fn("CompanionInbox.yield")(function* (
    recipient: ThreadRef,
    seconds: number,
  ) {
    const key = threadRefKey(recipient);
    const nowMs = yield* Clock.currentTimeMillis;

    const immediate = yield* locked(
      Effect.gen(function* () {
        const previous = waiters.get(key);
        if (previous !== undefined) {
          yield* Deferred.succeed(previous.done, emptyYield(false));
          waiters.delete(key);
        }
        const active = yield* readRecipientFresh(recipient, nowMs);
        const ready = selectReadyNotices(active, nowMs);
        if (ready.length > 0) {
          const valid = yield* loadValidPayloads(ready).pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("Could not load companion inbox payloads during yield").pipe(
                Effect.annotateLogs({ reason: error.message }),
                Effect.as<ReadonlyArray<{ readonly id: string; readonly payload: NoticePayload }>>(
                  [],
                ),
              ),
            ),
          );
          if (valid.length > 0) {
            const claimedIds = yield* repository
              .markDelivered(
                valid.map((entry) => entry.id),
                iso(nowMs),
              )
              .pipe(
                Effect.catchTag("DatabaseError", (error) =>
                  Effect.logWarning("Could not mark delivered during yield").pipe(
                    Effect.annotateLogs({ reason: error.message }),
                    Effect.as<ReadonlyArray<string>>([]),
                  ),
                ),
              );
            if (claimedIds.length > 0) {
              const claimedSet = new Set(claimedIds);
              const payloads = valid
                .filter((entry) => claimedSet.has(entry.id))
                .map((entry) => entry.payload);
              retryAt.delete(key);
              return {
                kind: "immediate" as const,
                result: { notices: payloads, messages: [], timedOut: false } satisfies YieldResult,
              };
            }
          }
        }
        const done = yield* Deferred.make<YieldResult>();
        waiters.set(key, { ref: recipient, sinceMs: nowMs, done });
        return { kind: "waiting" as const, done };
      }),
    );

    if (immediate.kind === "immediate") {
      return immediate.result;
    }

    return yield* Deferred.await(immediate.done).pipe(
      Effect.timeoutOption(Duration.seconds(seconds)),
      Effect.map(Option.getOrElse(() => emptyYield(true))),
      Effect.ensuring(
        Effect.sync(() => {
          if (waiters.get(key)?.done === immediate.done) {
            waiters.delete(key);
          }
        }),
      ),
    );
  });

  const snapshot = Effect.fn("CompanionInbox.snapshot")(function* (
    environmentId: string,
    list: OrchestrationV2ThreadShellSnapshot,
  ) {
    yield* locked(
      Effect.gen(function* () {
        for (const shell of list.threads) {
          seen.set(threadRefKey({ environmentId, threadId: shell.id }), shell);
        }
        for (const shell of list.archivedThreads) {
          const ref = { environmentId, threadId: shell.id };
          clearRecipientMemory(threadRefKey(ref));
          yield* repository
            .deleteForRecipient(ref)
            .pipe(logDatabaseError("clear archived thread in"));
        }
        // The environment just connected or reconnected: drop retry backoff so queued notices wake promptly.
        const prefix = `${environmentId}|`;
        for (const key of retryAt.keys()) {
          if (key.startsWith(prefix)) {
            retryAt.delete(key);
          }
        }
      }),
    );
  });

  const ingest = (environmentId: string, shell: OrchestrationV2ThreadShell) =>
    locked(
      Effect.gen(function* () {
        const ref = { environmentId, threadId: shell.id };
        const key = threadRefKey(ref);
        if (shell.archivedAt !== null || shell.deletedAt !== null) {
          clearRecipientMemory(key);
          yield* repository
            .deleteForRecipient(ref)
            .pipe(logDatabaseError("clear archived thread in"));
          return;
        }
        seen.set(key, shell);
      }),
    );

  const forget = (environmentId: string, threadId: string) =>
    locked(
      Effect.gen(function* () {
        const ref = { environmentId, threadId };
        clearRecipientMemory(threadRefKey(ref));
        yield* repository.deleteForRecipient(ref).pipe(logDatabaseError("clear removed thread in"));
      }),
    );

  const dropSource = (recipient: ThreadRef, sourceId: string) =>
    locked(
      repository
        .deleteUndeliveredForSource(recipient, sourceId)
        .pipe(logDatabaseError("clear ended source notices in")),
    );

  const dropSourceKind = (
    recipient: ThreadRef,
    sourceId: string,
    kind: string,
    keepDedupeKey?: string | null,
  ) =>
    locked(
      repository
        .deleteUndeliveredForSourceKind(recipient, sourceId, kind, keepDedupeKey)
        .pipe(logDatabaseError("invalidate stale notices in")),
    );

  const updateSourceAccess = (recipient: ThreadRef, sourceId: string, access: McpAccess) =>
    locked(
      repository
        .updateAccessForSource(recipient, sourceId, access)
        .pipe(logDatabaseError("update source access in")),
    );

  const listUndeliveredSourceKinds = (source: InboxNoticeSource, kind: string) =>
    repository.listUndeliveredBySourceAndKind(source, kind);

  const forgetEnvironment = (environmentId: string) =>
    locked(
      Effect.gen(function* () {
        const prefix = `${environmentId}|`;
        for (const key of seen.keys()) {
          if (key.startsWith(prefix)) {
            seen.delete(key);
          }
        }
        for (const key of retryAt.keys()) {
          if (key.startsWith(prefix)) {
            retryAt.delete(key);
          }
        }
        for (const key of askedUser.keys()) {
          if (key.startsWith(prefix)) {
            askedUser.delete(key);
          }
        }
        yield* repository
          .deleteForEnvironment(environmentId)
          .pipe(logDatabaseError("clear removed environment in"));
      }),
    );

  const environmentIds = Effect.gen(function* () {
    const dbIds = yield* repository.listUndeliveredEnvironmentIds.pipe(
      Effect.catchTag("DatabaseError", (error) =>
        Effect.logWarning("Could not list companion inbox environments").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as<ReadonlyArray<string>>([]),
        ),
      ),
    );
    const ids = new Set<string>(dbIds);
    for (const waiter of waiters.values()) {
      ids.add(waiter.ref.environmentId);
    }
    return ids as ReadonlySet<string>;
  });

  const run = tick.pipe(
    Effect.timeout(tickTimeout),
    Effect.catchCause((cause) => Effect.logWarning("Companion inbox check failed", cause)),
    Effect.andThen(Effect.sleep(tickInterval)),
    Effect.forever,
  );

  return CompanionInbox.of({
    enqueue,
    yield: yieldFor,
    snapshot,
    ingest,
    forget,
    dropSource,
    dropSourceKind,
    updateSourceAccess,
    listUndeliveredSourceKinds,
    forgetEnvironment,
    environmentIds,
    tick,
    run,
  });
});

export const layer = Layer.effect(CompanionInbox, make);
