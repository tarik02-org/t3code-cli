import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts";
import { CommandId } from "@t3tools/contracts";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";

import { makeMessageDispatchCommand } from "../application/thread-commands.ts";
import { latestAssistantMessage, runAnswer, threadLastError } from "../domain/thread-lifecycle.ts";
import { CompanionEnvironments } from "./environments.ts";
import { CompanionInvalidRequestError } from "./error.ts";
import { resolveFollowsFile } from "./paths.ts";
import {
  type Follow,
  followKey,
  loadFollows,
  saveFollows,
  type ThreadRef,
  threadRefKey,
} from "./store.ts";
import {
  awaitsUserReply,
  batchRequestId,
  batchWindowMs,
  currentNotice,
  dueNotice,
  inTurn,
  buildNotice,
  initialMemory,
  type Notice,
  type NoticePayload,
  type NoticeRequest,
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

export interface ThreadRefInput {
  readonly threadId: string;
  /** A stored t3cli environment name; the default environment when omitted. */
  readonly environment?: string | undefined;
}

export interface FollowResult {
  readonly target: ThreadRef;
  readonly link: string;
  /** Where the thread stands now: `busy` until its turn ends, which is when the notice comes. */
  readonly state: ThreadObservation["kind"];
  /** What stands now, when the turn already ended or a question is open: no notice repeats it. */
  readonly current: NoticePayload | null;
}

/** The open request a notice reports, as the web app reads it. */
const noticeRequest = (
  projection: Parameters<typeof derivePendingThreadRequests>[0],
  requestId: string,
): NoticeRequest | null => {
  const requests = derivePendingThreadRequests(projection);
  const input = requests.userInputs.find((candidate) => candidate.requestId === requestId);
  if (input !== undefined) {
    return {
      kind: "question",
      requestId,
      questions: input.questions.map((question) => ({
        id: question.id,
        header: question.header,
        question: question.question,
        multiSelect: question.multiSelect,
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
        })),
      })),
    };
  }
  const approval = requests.approvals.find((candidate) => candidate.requestId === requestId);
  return approval === undefined
    ? null
    : {
        kind: "approval",
        requestId,
        approvalKind: approval.requestKind,
        detail: approval.detail ?? null,
      };
};

/** A link T3 Code shows as a thread chip; the bare id when the server gave no id. */
const threadLink = (ref: ThreadRef, id: string | null) =>
  id === null ? `thread ${ref.threadId}` : `<t3-thread://v2/${id}/${ref.threadId}>`;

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

export const makeCompanionFollows = Effect.fn("makeCompanionFollows")(function* () {
  const environments = yield* CompanionEnvironments;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const file = yield* resolveFollowsFile();
  const lock = yield* Semaphore.make(1);
  const locked = Semaphore.withPermits(lock, 1);
  const withPlatform = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  // A saved name may since have become an alias of another stored name for the same server;
  // the watcher files rows under the canonical name.
  const canonicalName = (name: string) =>
    environments.resolve(name).pipe(
      Effect.map((environment) => environment.name),
      Effect.orElseSucceed(() => name),
    );
  const loaded = yield* Effect.forEach(yield* loadFollows(file), (saved) =>
    Effect.all({
      follower: canonicalName(saved.follower.environment),
      target: canonicalName(saved.target.environment),
    }).pipe(
      Effect.map((names): Follow => ({
        ...saved,
        follower: { ...saved.follower, environment: names.follower },
        target: { ...saved.target, environment: names.target },
      })),
    ),
  );
  const follows = new Map<string, Follow>(loaded.map((follow) => [followKey(follow), follow]));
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
  const environmentIds = new Map<string, string>();

  yield* Effect.logInfo(`${follows.size} follows loaded from ${file}`);

  const persist = Effect.suspend(() => saveFollows(file, [...follows.values()])).pipe(
    withPlatform,
    Effect.catchCause((cause) => Effect.logWarning("failed to save follows", cause)),
  );

  /** Ends the follows matching `drop`, saving once. */
  const dropFollows = Effect.fn("CompanionFollows.dropFollows")(function* (
    drop: (follow: Follow) => boolean,
    reason: string,
  ) {
    const ended = [...follows.values()].filter(drop);
    for (const follow of ended) {
      follows.delete(followKey(follow));
      yield* Effect.logInfo(`follow ${followKey(follow)} ended: ${reason}`);
    }
    if (ended.length > 0) {
      yield* persist;
    }
    return ended.length;
  });

  /** T3 Code's id of an environment, which its links and MCP tools use; null when unknown. */
  const environmentId = Effect.fn("CompanionFollows.environmentId")(function* (ref: ThreadRef) {
    let id = environmentIds.get(ref.environment);
    id ??= yield* environments.resolve(ref.environment).pipe(
      Effect.flatMap((environment) => environment.orchestration.getServerConfig()),
      Effect.map((config) => config.environment.environmentId as string),
      Effect.tap((found) => Effect.sync(() => environmentIds.set(ref.environment, found))),
      Effect.catchCause((cause) =>
        Effect.logWarning(`could not read the id of environment ${ref.environment}`, cause).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    return id ?? null;
  });

  /** The notice `yield` returns, or null when it is not worth telling; see {@link buildNotice}. */
  const render = Effect.fn("CompanionFollows.render")(function* (
    target: ThreadRef,
    notice: Notice,
    mode: "delivery" | "status",
  ) {
    const environment = yield* environments.resolve(target.environment);
    const projection = (yield* environment.orchestration.getThreadBoundedSnapshot(target.threadId))
      .projection;
    const id = yield* environmentId(target);
    const failed = notice.key.field === "run" && notice.key.status === "failed";
    return buildNotice(
      notice,
      {
        threadId: target.threadId,
        environment: target.environment,
        environmentId: id,
        link: threadLink(target, id),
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
        follows.set(key, { ...current, ...rememberNotice(current, item.notice) });
        yield* persist;
      }),
    );
    yield* Effect.logInfo(
      `${outcomeWords[outcome]} ${item.notice.key.field} ${item.notice.key.id} for ${key}`,
    );
  });

  const send = Effect.fn("CompanionFollows.send")(function* (
    follower: ThreadRef,
    message: string,
    requestId: string,
  ) {
    const environment = yield* environments.resolve(follower.environment);
    if (Option.isSome(environment.agentSender)) {
      yield* environment.agentSender.value.send({
        threadId: follower.threadId,
        message,
        requestId,
      });
      return;
    }
    // The server keeps a receipt per command id, so a repeated dispatch adds no second message.
    const command = yield* makeMessageDispatchCommand({
      threadId: follower.threadId,
      message,
      mode: "queue",
      author: { kind: "agent" },
    }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    yield* environment.orchestration.dispatch({ ...command, commandId: CommandId.make(requestId) });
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
   * none of them: they come only as the result of its next `yield`. False when the send failed.
   */
  const wake = Effect.fn("CompanionFollows.wake")(function* (
    follower: ThreadRef,
    items: ReadonlyArray<DueItem>,
  ) {
    const rendered = yield* renderDue(items);
    if (rendered.length === 0) {
      return "nothing" as const;
    }
    const requestId = batchRequestId(
      rendered.map((entry) =>
        noticeRequestId(entry.item.follow.follower, entry.item.follow.target, entry.item.notice),
      ),
    );
    return yield* send(follower, wakeMessage, requestId).pipe(
      Effect.timeout(deliveryTimeout),
      Effect.as("sent" as const),
      Effect.catch((error) =>
        Effect.logWarning(`could not wake ${threadRefKey(follower)}`, error).pipe(
          // T3 Code said no, such as to a deleted follower: trying again changes nothing.
          Effect.as(
            Predicate.isTagged(error, "CompanionAgentSendError") && error.refused
              ? ("refused" as const)
              : ("failed" as const),
          ),
        ),
      ),
    );
  });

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
      if (route === "yield" && waiter !== undefined) {
        yield* handToYield(waiter, batch.items).pipe(
          Effect.catch((error) => Effect.logWarning(`could not hand notices to ${key}`, error)),
        );
        continue;
      }
      if (yield* awaitsUser(batch.follower, follower)) {
        continue;
      }
      const outcome = yield* wake(batch.follower, batch.items).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`could not wake ${key}`, error).pipe(Effect.as("failed" as const)),
        ),
      );
      if (outcome === "failed") {
        retryAt.set(key, nowMs + Duration.toMillis(retryDelay));
      } else if (outcome !== "nothing") {
        retryAt.delete(key);
        woken.add(key);
        yield* Effect.logInfo(`woke ${key} for ${batch.items.length} notices`);
      }
    }
    yield* wakeOnMessages;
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
    const awaits = yield* environments.resolve(follower.environment).pipe(
      Effect.flatMap((environment) =>
        environment.orchestration.getThreadBoundedSnapshot(follower.threadId),
      ),
      Effect.map((snapshot) => awaitsUserReply(snapshot.projection.messages)),
      Effect.catchCause((cause) =>
        Effect.logWarning(`could not read the messages of ${key}`, cause).pipe(Effect.as(false)),
      ),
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
      const environment = yield* environments.resolve(waiter.ref.environment);
      const messages = callerMessages(
        (yield* environment.orchestration.getThreadBoundedSnapshot(waiter.ref.threadId)).projection
          .messages,
        waiter.sinceMs,
      );
      if (messages.length > 0) {
        yield* Deferred.succeed(waiter.done, { notices: [], messages, timedOut: false });
      }
    }
  }).pipe(
    Effect.catch((error) => Effect.logWarning("could not read a waiting caller's messages", error)),
  );

  /**
   * Blocks until the caller is owed notices or its thread gets a message, or `seconds` pass. A
   * newer `yield` of the same caller ends this one with an empty result.
   */
  const yieldFor = Effect.fn("CompanionFollows.yield")(function* (
    caller: ThreadRefInput,
    seconds: number,
  ) {
    const { ref } = yield* canonical(caller);
    const key = threadRefKey(ref);
    const done = yield* Deferred.make<YieldResult>();
    const previous = waiters.get(key);
    if (previous !== undefined) {
      yield* Deferred.succeed(previous.done, emptyYield(false));
    }
    waiters.set(key, { ref, sinceMs: yield* Clock.currentTimeMillis, done });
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

  const canonical = Effect.fn("CompanionFollows.canonical")(function* (input: ThreadRefInput) {
    const threadId = input.threadId.trim();
    if (threadId.length === 0) {
      return yield* new CompanionInvalidRequestError({ message: "a thread id is empty" });
    }
    const environment = yield* environments.resolve(input.environment);
    return { environment, ref: { environment: environment.name, threadId } };
  });

  const follow = Effect.fn("CompanionFollows.follow")(function* (input: {
    readonly follower: ThreadRefInput;
    readonly target: ThreadRefInput;
  }) {
    const follower = yield* canonical(input.follower);
    const target = yield* canonical(input.target);
    if (threadRefKey(follower.ref) === threadRefKey(target.ref)) {
      return yield* new CompanionInvalidRequestError({ message: "a thread cannot follow itself" });
    }
    const findThread = Effect.fn("CompanionFollows.findThread")(function* (
      side: typeof follower,
      role: string,
    ) {
      const projection = yield* side.environment.orchestration
        .getThreadProjection(side.ref.threadId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new CompanionInvalidRequestError({
                message: `${role} thread ${side.ref.threadId} was not found in environment ${side.ref.environment}: ${cause.message}`,
              }),
          ),
        );
      const observation = observeProjection(projection);
      if (observation.kind === "gone") {
        return yield* new CompanionInvalidRequestError({
          message: `${role} thread ${side.ref.threadId} is archived or deleted`,
        });
      }
      return observation;
    });
    yield* findThread(follower, "follower");
    const fromProjection = yield* findThread(target, "followed");
    const nowMs = yield* Clock.currentTimeMillis;
    const entry = seen.get(threadRefKey(target.ref));
    const observation = entry === undefined ? fromProjection : observe(entry, nowMs);
    const key = followKey({ follower: follower.ref, target: target.ref });

    yield* locked(
      Effect.gen(function* () {
        if (!seen.has(threadRefKey(target.ref))) {
          seen.set(threadRefKey(target.ref), { observation });
        }
        if (follows.has(key)) {
          return;
        }
        follows.set(key, {
          follower: follower.ref,
          target: target.ref,
          followedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
          ...initialMemory(observation),
        });
        yield* persist;
        yield* Effect.logInfo(`follow ${key} started`);
      }),
    );

    const known = currentNotice(observation);
    return {
      target: target.ref,
      link: threadLink(target.ref, yield* environmentId(target.ref)),
      state: observation.kind,
      current: known === null ? null : yield* render(target.ref, known, "status"),
    } satisfies FollowResult;
  });

  const unfollow = Effect.fn("CompanionFollows.unfollow")(function* (input: {
    readonly follower: ThreadRefInput;
    /** Without a target, ends every follow of the follower. */
    readonly target: ThreadRefInput | undefined;
  }) {
    const follower = (yield* canonical(input.follower)).ref;
    const target = input.target === undefined ? undefined : (yield* canonical(input.target)).ref;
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
    const environment = yield* environments.resolve(ref.environment);
    const observation = observeProjection(
      (yield* environment.orchestration.getThreadBoundedSnapshot(ref.threadId)).projection,
    );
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
    environment: string,
    list: OrchestrationV2ThreadShellSnapshot,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const toRead = yield* locked(
      Effect.gen(function* () {
        const listed = new Set<string>(list.threads.map((shell) => shell.id));
        for (const shell of list.threads) {
          seen.set(threadRefKey({ environment, threadId: shell.id }), { shell });
        }
        for (const shell of list.archivedThreads) {
          seen.delete(threadRefKey({ environment, threadId: shell.id }));
          yield* dropFollows(
            involves({ environment, threadId: shell.id }),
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
            candidate.target.environment === environment &&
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
            Effect.catchCause((cause) =>
              Effect.logWarning(`could not read followed thread ${threadRefKey(ref)}`, cause),
            ),
            Effect.ensuring(Effect.sync(() => leftOut.delete(threadRefKey(ref)))),
          ),
        { concurrency: 4, discard: true },
      ),
    );
  });

  const ingest = (environment: string, shell: OrchestrationV2ThreadShell) =>
    locked(
      Effect.gen(function* () {
        const ref = { environment, threadId: shell.id };
        if (shell.archivedAt !== null || shell.deletedAt !== null) {
          seen.delete(threadRefKey(ref));
          yield* dropFollows(involves(ref), `thread ${shell.id} was archived or deleted`);
          return;
        }
        seen.set(threadRefKey(ref), { shell });
      }),
    );

  const forget = (environment: string, threadId: string) =>
    locked(
      Effect.gen(function* () {
        const ref = { environment, threadId };
        seen.delete(threadRefKey(ref));
        yield* dropFollows(involves(ref), `thread ${threadId} was removed`);
      }),
    );

  const run = tick.pipe(
    // One call stuck on a dropped connection must not hold up every later delivery.
    Effect.timeout(tickTimeout),
    Effect.catchCause((cause) => Effect.logWarning("follow check failed", cause)),
    Effect.andThen(Effect.sleep(tickInterval)),
    Effect.forever,
  );

  return {
    follow,
    unfollow,
    /** Takes an environment's thread list, which leaves out older settled threads. */
    snapshot,
    ingest,
    forget,
    /** Delivers due notices until interrupted. */
    run,
    yield: yieldFor,
  };
});

export class CompanionFollows extends Context.Service<
  CompanionFollows,
  Effect.Success<ReturnType<typeof makeCompanionFollows>>
>()("t3cli/companion/CompanionFollows") {}

export const CompanionFollowsLive = Layer.effect(CompanionFollows, makeCompanionFollows());
