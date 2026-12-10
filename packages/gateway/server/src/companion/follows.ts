import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@tarik02/t3code-client/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { CompanionFollowRepository } from "../db/companion-follow-repository.ts";
import {
  CompanionInboxRepository,
  make as makeCompanionInboxRepository,
} from "../db/companion-inbox-repository.ts";
import type { DatabaseError } from "../db/errors.ts";
import type { InboxWakeMode } from "../db/schema.ts";
import { CompanionEnvironments } from "./environments.ts";
import {
  type CompanionEnvironmentError,
  CompanionInvalidRequestError,
  type CompanionUnknownEnvironmentError,
} from "./error.ts";
import { type Follow, followKey, type ThreadRef, threadRefKey } from "./follow.ts";
import { CompanionInbox, isFollowNoticePayload, make as makeCompanionInbox } from "./inbox.ts";
import { latestAssistantMessage, noticeRequest, runAnswer, threadLastError } from "./projection.ts";
import {
  batchWindowMs,
  buildNotice,
  currentNotice,
  dueNotice,
  initialMemory,
  type Notice,
  type NoticePayload,
  noticeRequestId,
  observeProjection,
  observeThread,
  rememberNotice,
  type ThreadObservation,
} from "./turn.ts";
import type { YieldResult } from "./yield.ts";

const tickInterval = Duration.seconds(2);
/** The longest one round of follow checks may take. */
const tickTimeout = Duration.seconds(60);
const readTimeout = Duration.seconds(30);
/** How long a failed target read waits before it is tried again. */
const retryDelay = Duration.seconds(30);

export interface FollowResult {
  readonly link: string;
  /** Where the thread stands now: `busy` until its turn ends, which is when the notice comes. */
  readonly state: ThreadObservation["kind"];
  /** What stands now, when the turn already ended or a question is open: no notice repeats it. */
  readonly current: NoticePayload | null;
}

/** A link T3 Code shows as a thread chip. */
const threadLink = (ref: ThreadRef) => `<t3-thread://v2/${ref.environmentId}/${ref.threadId}>`;

const involves = (ref: ThreadRef) => (follow: Follow) =>
  threadRefKey(follow.target) === threadRefKey(ref) ||
  threadRefKey(follow.follower) === threadRefKey(ref);

const followNoticeDedupeKey = (target: ThreadRef, notice: Notice) =>
  `follow:${threadRefKey(target)}:${notice.key.field}:${notice.key.id}`;

type Seen =
  | { readonly shell: OrchestrationV2ThreadShell }
  | { readonly observation: ThreadObservation };

type CompanionError =
  | CompanionEnvironmentError
  | CompanionInvalidRequestError
  | CompanionUnknownEnvironmentError
  | DatabaseError;

// The follow stays in memory and is stored again with its next change.
const logDatabaseError = (operation: string) => (effect: Effect.Effect<void, DatabaseError>) =>
  effect.pipe(
    Effect.catchTag("DatabaseError", (error) =>
      Effect.logWarning(`Could not ${operation} a companion follow`).pipe(
        Effect.annotateLogs({ reason: error.message }),
      ),
    ),
  );

const checkThreadId = (ref: ThreadRef) =>
  ref.threadId.trim().length === 0
    ? Effect.fail(new CompanionInvalidRequestError({ message: "A thread id is empty" }))
    : Effect.succeed({ ...ref, threadId: ref.threadId.trim() });

export class CompanionFollows extends Context.Service<
  CompanionFollows,
  {
    readonly follow: (input: {
      readonly follower: ThreadRef;
      readonly target: ThreadRef;
      readonly access: McpAccess;
      readonly wake?: InboxWakeMode;
    }) => Effect.Effect<FollowResult, CompanionError>;
    /** Ends the follower's follow of `target`, or every follow of it without one. */
    readonly unfollow: (input: {
      readonly follower: ThreadRef;
      readonly target: ThreadRef | undefined;
    }) => Effect.Effect<number, CompanionError>;
    /**
     * Blocks until the caller is owed notices or its thread gets a message, or `seconds` pass. A
     * newer `yield` of the same caller ends this one with an empty result.
     */
    readonly yield: (follower: ThreadRef, seconds: number) => Effect.Effect<YieldResult>;
    /** Takes an environment's thread list, which leaves out older settled threads. */
    readonly snapshot: (
      environmentId: string,
      list: OrchestrationV2ThreadShellSnapshot,
    ) => Effect.Effect<void>;
    readonly ingest: (
      environmentId: string,
      shell: OrchestrationV2ThreadShell,
    ) => Effect.Effect<void>;
    readonly forget: (environmentId: string, threadId: string) => Effect.Effect<void>;
    /** Ends every follow on a side of an environment the gateway no longer has. */
    readonly forgetEnvironment: (environmentId: string) => Effect.Effect<void>;
    /** The environments some follow has a thread on, which the watcher keeps a stream open to. */
    readonly environmentIds: Effect.Effect<ReadonlySet<string>>;
    /** Checks followed threads and enqueues due notices into the inbox until interrupted. */
    readonly run: Effect.Effect<never>;
  }
>()("@t3code-gateway/server/companion/follows/CompanionFollows") {}

const makeService = (inbox: CompanionInbox["Service"], ownsInbox: boolean) =>
  Effect.gen(function* () {
    const environments = yield* CompanionEnvironments;
    const repository = yield* CompanionFollowRepository;
    const lock = yield* Semaphore.make(1);
    const locked = Semaphore.withPermits(lock, 1);

    const follows = new Map<string, Follow>(
      (yield* repository.list).map((follow) => [followKey(follow), follow]),
    );
    /**
     * What is known of each thread, by thread ref key: its latest row, or for a thread the shell
     * stream left out, what its projection showed.
     */
    const seen = new Map<string, Seen>();
    const observe = (entry: Seen, nowMs: number) =>
      "shell" in entry ? observeThread(entry.shell, nowMs) : entry.observation;
    /** By follow key: when a failed target read is tried again. */
    const targetRetryAt = new Map<string, number>();
    /** Followed threads being read because the shell stream left them out. */
    const leftOut = new Set<string>();
    const background = yield* FiberSet.make();

    yield* Effect.logInfo(`${follows.size} companion follows loaded`);

    /** Ends the follows matching `drop`. */
    const dropFollows = Effect.fn("CompanionFollows.dropFollows")(function* (
      drop: (follow: Follow) => boolean,
      reason: string,
    ) {
      const ended = [...follows.values()].filter(drop);
      for (const follow of ended) {
        const key = followKey(follow);
        follows.delete(key);
        targetRetryAt.delete(key);
        yield* inbox.dropSource(follow.follower, threadRefKey(follow.target));
        yield* repository.remove(follow).pipe(logDatabaseError("remove"));
        yield* Effect.logInfo(`Companion follow ${key} ended: ${reason}`);
      }
      return ended.length;
    });

    /** The notice `yield` returns, or null when it is not worth telling; see {@link buildNotice}. */
    const render = Effect.fn("CompanionFollows.render")(function* (
      target: ThreadRef,
      notice: Notice,
      mode: "delivery" | "status",
    ) {
      const environment = yield* environments.resolve(target.environmentId);
      const projection = yield* environment.readThread(target.threadId);
      const failed = notice.key.field === "run" && notice.key.status === "failed";
      return buildNotice(
        notice,
        {
          threadId: target.threadId,
          environment: environment.slug,
          environmentId: target.environmentId,
          link: threadLink(target),
          title: projection.thread.title,
          answer:
            notice.key.field === "run" ? runAnswer(projection, notice.key.id)?.text : undefined,
          lastMessage: latestAssistantMessage(projection)?.text,
          error: failed ? threadLastError(projection) : null,
          request: notice.key.field === "request" ? noticeRequest(projection, notice.key.id) : null,
        },
        mode,
      );
    });

    const recordRemembered = Effect.fn("CompanionFollows.recordRemembered")(function* (
      follow: Follow,
      notice: Notice,
      outcome: "skipped" | "enqueued",
    ) {
      const key = followKey(follow);
      yield* locked(
        Effect.gen(function* () {
          const current = follows.get(key);
          if (current === undefined) {
            return;
          }
          const next = { ...current, ...rememberNotice(current, notice) };
          follows.set(key, next);
          yield* repository.save(next).pipe(logDatabaseError("save"));
        }),
      );
      yield* Effect.logInfo(
        `Companion ${outcome === "skipped" ? "skipped, no message of its own," : "enqueued"} ${notice.key.field} ${notice.key.id} for ${key}`,
      );
    });

    const tick = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const { due, staleAsks } = yield* locked(
        Effect.sync(() => {
          const items: Array<{ readonly follow: Follow; readonly notice: Notice }> = [];
          const invalidate: Array<{
            readonly recipient: ThreadRef;
            readonly sourceId: string;
            readonly keepDedupeKey: string | null;
          }> = [];
          for (const follow of follows.values()) {
            const key = followKey(follow);
            const entry = seen.get(threadRefKey(follow.target));
            if (entry === undefined) {
              continue;
            }
            const observation = observe(entry, nowMs);
            // If a previously queued `asks` request is no longer pending, drop its stale notice.
            if (follow.lastRequestId !== null) {
              const activeRequestKey =
                observation.kind === "asks"
                  ? followNoticeDedupeKey(follow.target, {
                      key: { field: "request", id: observation.requestId },
                    })
                  : null;
              if (observation.kind !== "asks" || observation.requestId !== follow.lastRequestId) {
                invalidate.push({
                  recipient: follow.follower,
                  sourceId: threadRefKey(follow.target),
                  keepDedupeKey: activeRequestKey,
                });
              }
            }
            if ((targetRetryAt.get(key) ?? 0) > nowMs) {
              continue;
            }
            const notice = dueNotice(follow, observation);
            if (notice !== null) {
              items.push({ follow, notice });
            }
          }
          return { due: items, staleAsks: invalidate };
        }),
      );

      for (const entry of staleAsks) {
        yield* inbox.dropSourceKind(entry.recipient, entry.sourceId, "asks", entry.keepDedupeKey);
      }

      for (const item of due) {
        const key = followKey(item.follow);
        yield* Effect.gen(function* () {
          const payload = yield* render(item.follow.target, item.notice, "delivery");
          if (payload === null) {
            yield* recordRemembered(item.follow, item.notice, "skipped");
            targetRetryAt.delete(key);
            return;
          }
          yield* inbox.enqueue({
            recipient: item.follow.follower,
            source: "follow",
            sourceId: threadRefKey(item.follow.target),
            kind: payload.kind,
            dedupeKey: followNoticeDedupeKey(item.follow.target, item.notice),
            payload,
            access: item.follow.access,
            wakeMode: item.follow.wakeMode,
            onSettled: "deliver",
            requestId: noticeRequestId(item.follow.follower, item.follow.target, item.notice),
            availableAtMs: nowMs + batchWindowMs,
            expiresAtMs: null,
          });
          yield* recordRemembered(item.follow, item.notice, "enqueued");
          targetRetryAt.delete(key);
        }).pipe(
          Effect.catchTags({
            CompanionEnvironmentError: (error) =>
              Effect.logWarning(`Companion could not read followed thread for ${key}`).pipe(
                Effect.annotateLogs({ reason: error.message }),
                Effect.andThen(
                  Effect.sync(() => targetRetryAt.set(key, nowMs + Duration.toMillis(retryDelay))),
                ),
              ),
            CompanionUnknownEnvironmentError: () => Effect.void,
            DatabaseError: (error) =>
              Effect.logWarning(`Companion could not enqueue notice for ${key}`).pipe(
                Effect.annotateLogs({ reason: error.message }),
              ),
          }),
        );
      }
    });

    const yieldFor = Effect.fn("CompanionFollows.yield")(function* (
      follower: ThreadRef,
      seconds: number,
    ) {
      const received = yield* inbox.yield(follower, seconds);
      return {
        ...received,
        notices: received.notices.filter(isFollowNoticePayload),
      };
    });

    const follow = Effect.fn("CompanionFollows.follow")(function* (input: {
      readonly follower: ThreadRef;
      readonly target: ThreadRef;
      readonly access: McpAccess;
      readonly wake?: InboxWakeMode;
    }) {
      const follower = yield* checkThreadId(input.follower);
      const target = yield* checkThreadId(input.target);
      if (threadRefKey(follower) === threadRefKey(target)) {
        return yield* new CompanionInvalidRequestError({
          message: "A thread cannot follow itself",
        });
      }
      const findThread = Effect.fn("CompanionFollows.findThread")(function* (
        ref: ThreadRef,
        role: string,
      ) {
        const environment = yield* environments.resolve(ref.environmentId);
        const projection = yield* environment.readThread(ref.threadId).pipe(
          Effect.catchTag("CompanionEnvironmentError", (error) =>
            Effect.fail(
              new CompanionInvalidRequestError({
                message: `The ${role} thread ${ref.threadId} was not found in environment ${environment.slug}: ${error.message}`,
                cause: error,
              }),
            ),
          ),
        );
        const observation = observeProjection(projection);
        if (observation.kind === "gone") {
          return yield* new CompanionInvalidRequestError({
            message: `The ${role} thread ${ref.threadId} is archived or deleted`,
          });
        }
        return observation;
      });
      yield* findThread(follower, "follower");
      const fromProjection = yield* findThread(target, "followed");
      const nowMs = yield* Clock.currentTimeMillis;
      const entry = seen.get(threadRefKey(target));
      const observation = entry === undefined ? fromProjection : observe(entry, nowMs);
      const key = followKey({ follower, target });

      yield* locked(
        Effect.gen(function* () {
          if (!seen.has(threadRefKey(target))) {
            seen.set(threadRefKey(target), { observation });
          }
          const existing = follows.get(key);
          const wakeMode: InboxWakeMode = input.wake ?? existing?.wakeMode ?? "queue";
          // Following again keeps what was told, at the access and wake mode of the newer call.
          const next: Follow =
            existing === undefined
              ? {
                  follower,
                  target,
                  access: input.access,
                  wakeMode,
                  followedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
                  ...initialMemory(observation),
                }
              : { ...existing, access: input.access, wakeMode };
          yield* repository.save(next);
          follows.set(key, next);
          if (existing === undefined) {
            yield* Effect.logInfo(`Companion follow ${key} started`);
          }
        }),
      );

      const known = currentNotice(observation);
      return {
        link: threadLink(target),
        state: observation.kind,
        current: known === null ? null : yield* render(target, known, "status"),
      } satisfies FollowResult;
    });

    const unfollow = Effect.fn("CompanionFollows.unfollow")(function* (input: {
      readonly follower: ThreadRef;
      readonly target: ThreadRef | undefined;
    }) {
      const follower = yield* checkThreadId(input.follower);
      const target = input.target === undefined ? undefined : yield* checkThreadId(input.target);
      return yield* locked(
        dropFollows(
          (candidate) =>
            threadRefKey(candidate.follower) === threadRefKey(follower) &&
            (target === undefined || threadRefKey(candidate.target) === threadRefKey(target)),
          "unfollowed",
        ),
      );
    });

    /**
     * Reads a followed thread the shell stream left out. A bounded snapshot carries the thread,
     * its runs and its requests, which is all an observation needs, without its whole history.
     */
    const readLeftOut = Effect.fn("CompanionFollows.readLeftOut")(function* (ref: ThreadRef) {
      const environment = yield* environments.resolve(ref.environmentId);
      const observation = observeProjection(yield* environment.readThread(ref.threadId));
      yield* locked(
        Effect.gen(function* () {
          if (observation.kind === "gone") {
            yield* dropFollows(involves(ref), `thread ${ref.threadId} was archived or deleted`);
            return;
          }
          // A row that arrived meanwhile is newer.
          const entry = seen.get(threadRefKey(ref));
          if (entry === undefined || "observation" in entry || leftOut.has(threadRefKey(ref))) {
            seen.set(threadRefKey(ref), { observation });
          }
        }),
      );
    });

    /**
     * Takes an environment's thread list. The server leaves its older settled threads out, and a
     * settled thread changes only with a row the stream sends, so what is known of a thread the
     * list lacks still holds and is kept. Only followed threads never seen, or seen mid-turn and
     * gone quiet since, are read, and in the background: the stream waits for this handler, and a
     * subscriber that stops reading is dropped by the server.
     */
    const snapshot = Effect.fn("CompanionFollows.snapshot")(function* (
      environmentId: string,
      list: OrchestrationV2ThreadShellSnapshot,
    ) {
      if (ownsInbox) {
        yield* inbox.snapshot(environmentId, list);
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const toRead = yield* locked(
        Effect.gen(function* () {
          for (const shell of list.threads) {
            seen.set(threadRefKey({ environmentId, threadId: shell.id }), { shell });
          }
          for (const shell of list.archivedThreads) {
            seen.delete(threadRefKey({ environmentId, threadId: shell.id }));
            yield* dropFollows(
              involves({ environmentId, threadId: shell.id }),
              `thread ${shell.id} was archived`,
            );
          }
          for (const follow of follows.values()) {
            if (follow.target.environmentId === environmentId) {
              targetRetryAt.delete(followKey(follow));
            }
          }
          const listed = new Set<string>(list.threads.map((shell) => shell.id));
          const stale = (ref: ThreadRef) => {
            const entry = seen.get(threadRefKey(ref));
            if (entry === undefined) {
              return true;
            }
            // Settled since the stream last spoke of it, perhaps while it was down.
            return (
              "shell" in entry &&
              !listed.has(ref.threadId) &&
              observeThread(entry.shell, nowMs).kind === "busy"
            );
          };
          const refs = new Map<string, ThreadRef>();
          for (const candidate of follows.values()) {
            const key = threadRefKey(candidate.target);
            if (
              candidate.target.environmentId === environmentId &&
              !leftOut.has(key) &&
              stale(candidate.target)
            ) {
              refs.set(key, candidate.target);
            }
          }
          for (const key of refs.keys()) {
            leftOut.add(key);
          }
          return [...refs.values()];
        }),
      );
      if (toRead.length === 0) {
        return;
      }
      yield* FiberSet.run(
        background,
        Effect.forEach(
          toRead,
          (ref) =>
            readLeftOut(ref).pipe(
              Effect.timeout(readTimeout),
              Effect.catchTags({
                CompanionEnvironmentError: (error) =>
                  Effect.logWarning(
                    `Companion could not read followed thread ${threadRefKey(ref)}`,
                  ).pipe(Effect.annotateLogs({ reason: error.message })),
                CompanionUnknownEnvironmentError: () => Effect.void,
                TimeoutError: () =>
                  Effect.logWarning(
                    `Companion read of followed thread ${threadRefKey(ref)} timed out`,
                  ),
              }),
              Effect.ensuring(Effect.sync(() => leftOut.delete(threadRefKey(ref)))),
            ),
          { concurrency: 4, discard: true },
        ),
      );
    });

    const ingest = (environmentId: string, shell: OrchestrationV2ThreadShell) =>
      Effect.gen(function* () {
        if (ownsInbox) {
          yield* inbox.ingest(environmentId, shell);
        }
        yield* locked(
          Effect.gen(function* () {
            const ref = { environmentId, threadId: shell.id };
            if (shell.archivedAt !== null || shell.deletedAt !== null) {
              seen.delete(threadRefKey(ref));
              yield* dropFollows(involves(ref), `thread ${shell.id} was archived or deleted`);
              return;
            }
            seen.set(threadRefKey(ref), { shell });
          }),
        );
      });

    const forget = (environmentId: string, threadId: string) =>
      Effect.gen(function* () {
        if (ownsInbox) {
          yield* inbox.forget(environmentId, threadId);
        }
        yield* locked(
          Effect.gen(function* () {
            const ref = { environmentId, threadId };
            seen.delete(threadRefKey(ref));
            yield* dropFollows(involves(ref), `thread ${threadId} was removed`);
          }),
        );
      });

    const forgetEnvironment = (environmentId: string) =>
      Effect.gen(function* () {
        if (ownsInbox) {
          yield* inbox.forgetEnvironment(environmentId);
        }
        yield* locked(
          dropFollows(
            (follow) =>
              follow.follower.environmentId === environmentId ||
              follow.target.environmentId === environmentId,
            `environment ${environmentId} was removed`,
          ).pipe(Effect.asVoid),
        );
      });

    const environmentIds = Effect.gen(function* () {
      const ids = new Set(
        [...follows.values()].flatMap((follow) => [
          follow.follower.environmentId,
          follow.target.environmentId,
        ]),
      );
      if (ownsInbox) {
        for (const id of yield* inbox.environmentIds) {
          ids.add(id);
        }
      }
      return ids as ReadonlySet<string>;
    });

    const run = (ownsInbox ? tick.pipe(Effect.andThen(inbox.tick)) : tick).pipe(
      // One call stuck on a dropped connection must not hold up every later delivery.
      Effect.timeout(tickTimeout),
      // The loop outlives any one round: a defect in a round is logged, not fatal to deliveries.
      Effect.catchCause((cause) => Effect.logWarning("Companion follow check failed", cause)),
      Effect.andThen(Effect.sleep(tickInterval)),
      Effect.forever,
    );

    return CompanionFollows.of({
      follow,
      unfollow,
      yield: yieldFor,
      snapshot,
      ingest,
      forget,
      forgetEnvironment,
      environmentIds,
      run,
    });
  });

/** Builds `CompanionFollows` using the provided `CompanionInbox`, or a local database-backed inbox. */
export const make = Effect.gen(function* () {
  const existing = yield* Effect.serviceOption(CompanionInbox);
  if (Option.isSome(existing)) {
    return yield* makeService(existing.value, false);
  }
  // Allows direct construction with only `GatewayDatabase` + `CompanionFollowRepository` in tests.
  const inboxRepository = yield* makeCompanionInboxRepository;
  const inbox = yield* makeCompanionInbox.pipe(
    Effect.provideService(CompanionInboxRepository, inboxRepository),
  );
  return yield* makeService(inbox, true);
});

const makeWithInbox = Effect.gen(function* () {
  const inbox = yield* CompanionInbox;
  return yield* makeService(inbox, false);
});

export const layer = Layer.effect(CompanionFollows, makeWithInbox);
