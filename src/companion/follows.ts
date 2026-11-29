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
  batchRequestId,
  batchWindowMs,
  combineNotices,
  copiesOf,
  currentNotice,
  deliveredBefore,
  dueNotice,
  inTurn,
  formatNotice,
  noticeBody,
  initialMemory,
  type Notice,
  noticeRequestId,
  observeProjection,
  observeThread,
  rememberNotice,
  type ThreadObservation,
} from "./turn.ts";
import { callerMessages, deliveryRoute, emptyYield, type YieldResult } from "./yield.ts";

const tickInterval = Duration.seconds(2);
/** How long after a send a follower is left alone, until its row shows the turn it started. */
const sentCooldown = Duration.seconds(10);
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
  readonly current: string | null;
}

const questionText = (
  projection: Parameters<typeof derivePendingThreadRequests>[0],
  requestId: string,
) => {
  const requests = derivePendingThreadRequests(projection);
  const input = requests.userInputs.find((candidate) => candidate.requestId === requestId);
  if (input !== undefined) {
    return input.questions
      .map((question) => {
        const options = question.options.map((option) => option.label).join(" / ");
        return `${question.question}${options.length === 0 ? "" : ` [${options}]`}`;
      })
      .join("\n");
  }
  const approval = requests.approvals.find((candidate) => candidate.requestId === requestId);
  return approval === undefined
    ? null
    : `approve ${approval.requestKind}${approval.detail === undefined ? "" : `: ${approval.detail}`}`;
};

const involves = (ref: ThreadRef) => (follow: Follow) =>
  threadRefKey(follow.target) === threadRefKey(ref) ||
  threadRefKey(follow.follower) === threadRefKey(ref);

const outcomeWords = {
  sent: "sent",
  already: "found already delivered",
  skipped: "skipped, no message of its own,",
  yielded: "handed to the waiting yield",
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
  // By follower thread ref key: when a failed delivery is tried again, when its oldest held
  // notice became due, and when it was last sent a message.
  const retryAt = new Map<string, number>();
  const firstDueAt = new Map<string, number>();
  const sentAt = new Map<string, number>();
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

  /** A link T3 Code shows as a thread chip; the bare id when the server gave no id. */
  const threadLink = Effect.fn("CompanionFollows.threadLink")(function* (ref: ThreadRef) {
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
    return id === undefined ? `thread ${ref.threadId}` : `<t3-thread://v2/${id}/${ref.threadId}>`;
  });

  /** The notice's message, or null when it is not worth sending; see {@link noticeBody}. */
  const render = Effect.fn("CompanionFollows.render")(function* (
    target: ThreadRef,
    notice: Notice,
    mode: "delivery" | "status",
  ) {
    const environment = yield* environments.resolve(target.environment);
    const projection = (yield* environment.orchestration.getThreadBoundedSnapshot(target.threadId))
      .projection;
    const body = noticeBody(
      notice,
      {
        answer: notice.key.field === "run" ? runAnswer(projection, notice.key.id)?.text : undefined,
        lastMessage: latestAssistantMessage(projection)?.text,
        question: notice.key.field === "request" ? questionText(projection, notice.key.id) : null,
        error: notice.tag === "FAILED" ? threadLastError(projection) : null,
      },
      mode,
    );
    return body === null ? null : formatNotice(notice, yield* threadLink(target), body);
  });

  /** Marks the delivery as begun, so an attempt cut short is checked before it repeats. */
  const markPending = (key: string, pending: NonNullable<Follow["pending"]>) =>
    locked(
      Effect.gen(function* () {
        const current = follows.get(key);
        if (current !== undefined) {
          follows.set(key, { ...current, pending });
          yield* persist;
        }
      }),
    );

  /** Records a notice as told, however it ended. */
  const settle = Effect.fn("CompanionFollows.settle")(function* (
    item: DueItem,
    outcome: keyof typeof outcomeWords | "refused",
  ) {
    const key = followKey(item.follow);
    yield* locked(
      Effect.gen(function* () {
        const current = follows.get(key);
        if (current === undefined) {
          return;
        }
        follows.set(key, { ...current, ...rememberNotice(current, item.notice), pending: null });
        yield* persist;
      }),
    );
    if (outcome !== "refused") {
      yield* Effect.logInfo(`${outcomeWords[outcome]} ${item.notice.tag} for ${key}`);
    }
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
   * Hands a follower every notice it is owed as one message. Returns false when that failed and
   * should be tried again.
   */
  const deliverBatch = Effect.fn("CompanionFollows.deliverBatch")(function* (
    follower: ThreadRef,
    items: ReadonlyArray<DueItem>,
    /** The follower's waiting `yield`, which takes the batch instead of a queued message. */
    waiter: Waiter | undefined,
  ) {
    const environment = yield* environments.resolve(follower.environment);
    // The server dedups a request id only within one MCP session, and each run mints its own, so
    // an attempt cut short by a crash, a restart or a timeout is looked for in the follower.
    const messages = (yield* environment.orchestration.getThreadBoundedSnapshot(
      follower.threadId,
    )).projection.messages.map((message) => ({ id: message.id as string, text: message.text }));
    const toSend: Array<{ readonly item: DueItem; readonly block: string; readonly id: string }> =
      [];
    for (const item of items) {
      const block = yield* render(item.follow.target, item.notice, "delivery");
      if (block === null) {
        yield* settle(item, "skipped");
        continue;
      }
      const id = noticeRequestId(item.follow.follower, item.follow.target, item.notice);
      const copies = copiesOf(block, messages);
      const pending = item.follow.pending;
      if (pending?.requestId === id) {
        if (deliveredBefore(copies, pending.earlier)) {
          yield* settle(item, "already");
          continue;
        }
      } else {
        yield* markPending(followKey(item.follow), { requestId: id, earlier: copies });
      }
      toSend.push({ item, block, id });
    }
    if (toSend.length === 0) {
      return true;
    }
    const message = combineNotices(toSend.map((entry) => entry.block));
    if (waiter !== undefined) {
      // False when the call ended meanwhile; the next round sends a queued message instead.
      const taken = yield* Deferred.succeed(waiter.done, {
        notices: message,
        messages: [],
        timedOut: false,
      });
      if (!taken) {
        return false;
      }
      for (const entry of toSend) {
        yield* settle(entry.item, "yielded");
      }
      return true;
    }
    const outcome = yield* send(
      follower,
      message,
      batchRequestId(toSend.map((entry) => entry.id)),
    ).pipe(
      Effect.timeout(deliveryTimeout),
      Effect.as("sent" as const),
      Effect.catch((error) =>
        Effect.logWarning(`could not deliver to ${threadRefKey(follower)}`, error).pipe(
          // T3 Code said no, such as to a deleted follower: trying again changes nothing.
          Effect.as(
            Predicate.isTagged(error, "CompanionAgentSendError") && error.refused
              ? ("refused" as const)
              : ("failed" as const),
          ),
        ),
      ),
    );
    if (outcome === "failed") {
      return false;
    }
    for (const entry of toSend) {
      yield* settle(entry.item, outcome);
    }
    return true;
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
        coolingDown:
          (retryAt.get(key) ?? 0) > nowMs ||
          // Our last message may not show in the follower's row yet.
          nowMs - (sentAt.get(key) ?? 0) < Duration.toMillis(sentCooldown),
      });
      if (route === "hold") {
        continue;
      }
      const delivered = yield* deliverBatch(
        batch.follower,
        batch.items,
        route === "yield" ? waiter : undefined,
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`could not deliver to ${key}`, error).pipe(Effect.as(false)),
        ),
      );
      if (delivered) {
        retryAt.delete(key);
        firstDueAt.delete(key);
        if (route === "send") {
          sentAt.set(key, nowMs);
        }
      } else if (route === "send") {
        retryAt.set(key, nowMs + Duration.toMillis(retryDelay));
      }
    }
    yield* wakeOnMessages;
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
        yield* Deferred.succeed(waiter.done, { notices: null, messages, timedOut: false });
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
          pending: null,
        });
        yield* persist;
        yield* Effect.logInfo(`follow ${key} started`);
      }),
    );

    const known = currentNotice(observation);
    return {
      target: target.ref,
      link: yield* threadLink(target.ref),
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

  /** Reads a followed thread the shell stream left out. */
  const readLeftOut = Effect.fn("CompanionFollows.readLeftOut")(function* (ref: ThreadRef) {
    const environment = yield* environments.resolve(ref.environment);
    const observation = observeProjection(
      yield* environment.orchestration.getThreadProjection(ref.threadId),
    );
    yield* locked(
      Effect.gen(function* () {
        if (observation.kind === "gone") {
          yield* dropFollows(involves(ref), `thread ${ref.threadId} was archived or deleted`);
          return;
        }
        // A row that arrived meanwhile is newer.
        if (!seen.has(threadRefKey(ref))) {
          seen.set(threadRefKey(ref), { observation });
        }
      }),
    );
  });

  const snapshot = Effect.fn("CompanionFollows.snapshot")(function* (
    environment: string,
    list: OrchestrationV2ThreadShellSnapshot,
  ) {
    const leftOut = yield* locked(
      Effect.gen(function* () {
        for (const key of seen.keys()) {
          if (key.startsWith(`${environment}|`)) {
            seen.delete(key);
          }
        }
        for (const shell of list.threads) {
          seen.set(threadRefKey({ environment, threadId: shell.id }), { shell });
        }
        for (const shell of list.archivedThreads) {
          yield* dropFollows(
            involves({ environment, threadId: shell.id }),
            `thread ${shell.id} was archived`,
          );
        }
        return [...follows.values()]
          .map((candidate) => candidate.target)
          .filter((ref) => ref.environment === environment && !seen.has(threadRefKey(ref)));
      }),
    );
    yield* Effect.forEach(
      leftOut,
      (ref) =>
        readLeftOut(ref).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`could not read followed thread ${threadRefKey(ref)}`, cause),
          ),
        ),
      { discard: true },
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
