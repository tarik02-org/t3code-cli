import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@tarik02/t3code-client/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { CompanionFollowRepository } from "../db/companion-follow-repository.ts";
import type { DatabaseError } from "../db/errors.ts";
import { CompanionEnvironments } from "./environments.ts";
import {
  type CompanionEnvironmentError,
  CompanionInvalidRequestError,
  type CompanionUnknownEnvironmentError,
} from "./error.ts";
import { type Follow, followKey, type ThreadRef, threadRefKey } from "./follow.ts";
import { latestAssistantMessage, noticeRequest, runAnswer, threadLastError } from "./projection.ts";
import {
  awaitsUserReply,
  batchRequestId,
  batchWindowMs,
  buildNotice,
  currentNotice,
  dueNotice,
  initialMemory,
  inTurn,
  type Notice,
  type NoticePayload,
  noticeRequestId,
  observeProjection,
  observeThread,
  rememberNotice,
  type ThreadObservation,
} from "./turn.ts";
import {
  callerMessages,
  deliveryRoute,
  emptyYield,
  wakeMessage,
  type YieldResult,
} from "./yield.ts";

const tickInterval = Duration.seconds(2);
/** The longest one round of checks and deliveries may take. */
const tickTimeout = Duration.seconds(60);
const readTimeout = Duration.seconds(30);
/** How long a delivery that failed waits before it is tried again. */
const retryDelay = Duration.seconds(30);
const deliveryTimeout = Duration.seconds(30);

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

const outcomeWords = {
  skipped: "skipped, no message of its own,",
  yielded: "returned by yield",
} as const;

interface Waiter {
  readonly ref: ThreadRef;
  readonly sinceMs: number;
  readonly done: Deferred.Deferred<YieldResult>;
}

interface DueItem {
  readonly follow: Follow;
  readonly notice: Notice;
}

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
    /** Delivers due notices until interrupted. */
    readonly run: Effect.Effect<never>;
  }
>()("@t3code-gateway/server/companion/follows/CompanionFollows") {}

export const make = Effect.gen(function* () {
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
  // By follower thread ref key: when a failed wake is tried again, when its oldest due notice
  // became due, and the followers woken for what is due now, until a `yield` takes it.
  const retryAt = new Map<string, number>();
  const firstDueAt = new Map<string, number>();
  const woken = new Set<string>();
  /** Whether a follower's latest message asks the user, by the row version it was read at. */
  const askedUser = new Map<string, { readonly version: number; readonly awaits: boolean }>();
  /** Followed threads being read because the shell stream left them out. */
  const leftOut = new Set<string>();
  const background = yield* FiberSet.make();
  const waiters = new Map<string, Waiter>();

  yield* Effect.logInfo(`${follows.size} companion follows loaded`);

  /** Ends the follows matching `drop`. */
  const dropFollows = Effect.fn("CompanionFollows.dropFollows")(function* (
    drop: (follow: Follow) => boolean,
    reason: string,
  ) {
    const ended = [...follows.values()].filter(drop);
    for (const follow of ended) {
      follows.delete(followKey(follow));
      yield* repository.remove(follow).pipe(logDatabaseError("remove"));
      yield* Effect.logInfo(`Companion follow ${followKey(follow)} ended: ${reason}`);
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
        answer: notice.key.field === "run" ? runAnswer(projection, notice.key.id)?.text : undefined,
        lastMessage: latestAssistantMessage(projection)?.text,
        error: failed ? threadLastError(projection) : null,
        request: notice.key.field === "request" ? noticeRequest(projection, notice.key.id) : null,
      },
      mode,
    );
  });

  /** Records a notice as told, however it ended. */
  const settle = Effect.fn("CompanionFollows.settle")(function* (
    item: DueItem,
    outcome: keyof typeof outcomeWords,
  ) {
    const key = followKey(item.follow);
    yield* locked(
      Effect.gen(function* () {
        const current = follows.get(key);
        if (current === undefined) {
          return;
        }
        const next = { ...current, ...rememberNotice(current, item.notice) };
        follows.set(key, next);
        yield* repository.save(next).pipe(logDatabaseError("save"));
      }),
    );
    yield* Effect.logInfo(
      `Companion ${outcomeWords[outcome]} ${item.notice.key.field} ${item.notice.key.id} for ${key}`,
    );
  });

  /**
   * Renders a follower's due notices. A turn without an answer of its own is settled here, as
   * nothing worth telling.
   */
  const renderDue = Effect.fn("CompanionFollows.renderDue")(function* (
    items: ReadonlyArray<DueItem>,
  ) {
    const rendered: Array<{ readonly item: DueItem; readonly payload: NoticePayload }> = [];
    for (const item of items) {
      const payload = yield* render(item.follow.target, item.notice, "delivery");
      if (payload === null) {
        yield* settle(item, "skipped");
      } else {
        rendered.push({ item, payload });
      }
    }
    return rendered;
  });

  /** Returns a follower's notices from its waiting `yield`; only then are they told. */
  const handToYield = Effect.fn("CompanionFollows.handToYield")(function* (
    waiter: Waiter,
    items: ReadonlyArray<DueItem>,
  ) {
    const rendered = yield* renderDue(items);
    if (rendered.length === 0) {
      return;
    }
    // False when the call ended meanwhile: the notices stay due for the next `yield`.
    const taken = yield* Deferred.succeed(waiter.done, {
      notices: rendered.map((entry) => entry.payload),
      messages: [],
      timedOut: false,
    });
    if (taken) {
      for (const entry of rendered) {
        yield* settle(entry.item, "yielded");
      }
    }
  });

  /**
   * Tells a follower outside `yield` that notices wait, with one static message that carries
   * none of them: they come only as the result of its next `yield`.
   */
  const wake = Effect.fn("CompanionFollows.wake")(function* (
    follower: ThreadRef,
    items: ReadonlyArray<DueItem>,
  ) {
    const rendered = yield* renderDue(items);
    const first = rendered[0];
    if (first === undefined) {
      return "nothing" as const;
    }
    const requestId = batchRequestId(
      rendered.map((entry) =>
        noticeRequestId(entry.item.follow.follower, entry.item.follow.target, entry.item.notice),
      ),
    );
    const environment = yield* environments.resolve(follower.environmentId);
    return yield* environment
      .sendAgentMessage({
        threadId: follower.threadId,
        message: wakeMessage,
        requestId,
        access: first.item.follow.access,
      })
      .pipe(
        Effect.timeout(deliveryTimeout),
        Effect.as("sent" as const),
        Effect.catchTags({
          // T3 Code said no, such as to a deleted follower: trying again changes nothing.
          CompanionSendError: (error) =>
            Effect.logWarning(`Companion could not wake ${threadRefKey(follower)}`).pipe(
              Effect.annotateLogs({ reason: error.message }),
              Effect.as(error.refused ? ("refused" as const) : ("failed" as const)),
            ),
          TimeoutError: () =>
            Effect.logWarning(`Companion wake of ${threadRefKey(follower)} timed out`).pipe(
              Effect.as("failed" as const),
            ),
        }),
      );
  });

  /**
   * Whether the follower ended its turn asking the user something in plain words, with no answer
   * yet: a wake would start a turn over the user's reply, so it waits for that reply. Read once
   * per change of the follower's row.
   */
  const awaitsUser = Effect.fn("CompanionFollows.awaitsUser")(function* (
    follower: ThreadRef,
    entry: Seen | undefined,
  ) {
    const key = threadRefKey(follower);
    const version =
      entry !== undefined && "shell" in entry
        ? DateTime.toEpochMillis(entry.shell.updatedAt)
        : null;
    const cached = askedUser.get(key);
    if (version !== null && cached?.version === version) {
      return cached.awaits;
    }
    const awaits = yield* environments.resolve(follower.environmentId).pipe(
      Effect.flatMap((environment) => environment.readThread(follower.threadId)),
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

  /** Ends a waiting `yield` whose thread got a message: the caller should answer it. */
  const wakeOnMessages = Effect.gen(function* () {
    for (const [key, waiter] of waiters) {
      const entry = seen.get(key);
      const latestMs =
        entry !== undefined && "shell" in entry && entry.shell.latestUserMessageAt !== null
          ? DateTime.toEpochMillis(entry.shell.latestUserMessageAt)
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

  const tick = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const batches = yield* locked(
      Effect.sync(() => {
        const byFollower = new Map<string, { follower: ThreadRef; items: Array<DueItem> }>();
        for (const follow of follows.values()) {
          const entry = seen.get(threadRefKey(follow.target));
          const notice = entry === undefined ? null : dueNotice(follow, observe(entry, nowMs));
          if (notice === null) {
            continue;
          }
          const key = threadRefKey(follow.follower);
          const batch = byFollower.get(key) ?? { follower: follow.follower, items: [] };
          batch.items.push({ follow, notice });
          byFollower.set(key, batch);
        }
        return byFollower;
      }),
    );
    for (const key of firstDueAt.keys()) {
      if (!batches.has(key)) {
        firstDueAt.delete(key);
        woken.delete(key);
      }
    }
    for (const [key, batch] of batches) {
      const firstMs = firstDueAt.get(key) ?? nowMs;
      firstDueAt.set(key, firstMs);
      if (nowMs - firstMs < batchWindowMs) {
        continue;
      }
      const follower = seen.get(key);
      const waiter = waiters.get(key);
      const route = deliveryRoute({
        yielding: waiter !== undefined,
        inTurn: follower !== undefined && "shell" in follower && inTurn(follower.shell, nowMs),
        // One wake per batch: no second one while the first is unanswered.
        coolingDown: woken.has(key) || (retryAt.get(key) ?? 0) > nowMs,
      });
      if (route === "hold") {
        continue;
      }
      const delivered = Effect.gen(function* () {
        if (route === "yield" && waiter !== undefined) {
          yield* handToYield(waiter, batch.items);
          return;
        }
        if (yield* awaitsUser(batch.follower, follower)) {
          return;
        }
        const outcome = yield* wake(batch.follower, batch.items);
        if (outcome === "failed") {
          retryAt.set(key, nowMs + Duration.toMillis(retryDelay));
        } else if (outcome !== "nothing") {
          retryAt.delete(key);
          woken.add(key);
          yield* Effect.logInfo(`Companion woke ${key} for ${batch.items.length} notices`);
        }
      });
      yield* delivered.pipe(
        Effect.catchTags({
          CompanionEnvironmentError: (error) =>
            Effect.logWarning(`Companion could not deliver to ${key}`).pipe(
              Effect.annotateLogs({ reason: error.message }),
              Effect.andThen(
                Effect.sync(() => retryAt.set(key, nowMs + Duration.toMillis(retryDelay))),
              ),
            ),
          // The watcher ends follows on removed environments; a disabled one waits to return.
          CompanionUnknownEnvironmentError: () => Effect.void,
        }),
      );
    }
    yield* wakeOnMessages;
  });

  const yieldFor = Effect.fn("CompanionFollows.yield")(function* (
    follower: ThreadRef,
    seconds: number,
  ) {
    const key = threadRefKey(follower);
    const done = yield* Deferred.make<YieldResult>();
    const previous = waiters.get(key);
    if (previous !== undefined) {
      yield* Deferred.succeed(previous.done, emptyYield(false));
    }
    waiters.set(key, { ref: follower, sinceMs: yield* Clock.currentTimeMillis, done });
    // Whatever is due now comes as this call's result; anything later earns a new wake.
    woken.delete(key);
    return yield* Deferred.await(done).pipe(
      Effect.timeoutOption(Duration.seconds(seconds)),
      Effect.map(Option.getOrElse(() => emptyYield(true))),
      // Also on a cancelled call: its notices then go out as a queued message.
      Effect.ensuring(
        Effect.sync(() => {
          if (waiters.get(key)?.done === done) {
            waiters.delete(key);
          }
        }),
      ),
    );
  });

  const follow = Effect.fn("CompanionFollows.follow")(function* (input: {
    readonly follower: ThreadRef;
    readonly target: ThreadRef;
    readonly access: McpAccess;
  }) {
    const follower = yield* checkThreadId(input.follower);
    const target = yield* checkThreadId(input.target);
    if (threadRefKey(follower) === threadRefKey(target)) {
      return yield* new CompanionInvalidRequestError({ message: "A thread cannot follow itself" });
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
        // Following again keeps what was told, at the access of the newer call.
        const next: Follow =
          existing === undefined
            ? {
                follower,
                target,
                access: input.access,
                followedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
                ...initialMemory(observation),
              }
            : { ...existing, access: input.access };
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
    const nowMs = yield* Clock.currentTimeMillis;
    const toRead = yield* locked(
      Effect.gen(function* () {
        const listed = new Set<string>(list.threads.map((shell) => shell.id));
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
    locked(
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

  const forget = (environmentId: string, threadId: string) =>
    locked(
      Effect.gen(function* () {
        const ref = { environmentId, threadId };
        seen.delete(threadRefKey(ref));
        yield* dropFollows(involves(ref), `thread ${threadId} was removed`);
      }),
    );

  const forgetEnvironment = (environmentId: string) =>
    locked(
      dropFollows(
        (follow) =>
          follow.follower.environmentId === environmentId ||
          follow.target.environmentId === environmentId,
        `environment ${environmentId} was removed`,
      ).pipe(Effect.asVoid),
    );

  const environmentIds = Effect.sync(
    (): ReadonlySet<string> =>
      new Set(
        [...follows.values()].flatMap((follow) => [
          follow.follower.environmentId,
          follow.target.environmentId,
        ]),
      ),
  );

  const run = tick.pipe(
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

export const layer = Layer.effect(CompanionFollows, make);
