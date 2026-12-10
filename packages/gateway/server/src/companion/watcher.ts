import type { OrchestrationV2ShellStreamItem } from "@tarik02/t3code-client/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { CompanionEnvironments } from "./environments.ts";
import { CompanionEnvironmentError } from "./error.ts";
import { CompanionFollows } from "./follows.ts";
import { CompanionInbox } from "./inbox.ts";
import { CompanionWebhooks } from "./webhooks.ts";

/** The first retry after a stream ends; each failed attempt doubles it, up to `maxReconnectDelay`. */
const minReconnectDelay = Duration.seconds(5);
const maxReconnectDelay = Duration.minutes(2);
/** A stream that lived this long was healthy: the next drop retries at the shortest delay again. */
const healthyAfter = Duration.minutes(1);
/** A subscription that sends no thread list this soon is stuck, and is retried. */
const firstSnapshotTimeout = Duration.seconds(30);
/** How often the set of watched environments follows the follows. */
const reconcileInterval = Duration.seconds(2);

/** The delay before the next attempt, given the last one and whether that stream was healthy. */
export const nextReconnectDelay = (previousMs: number, healthy: boolean) =>
  healthy
    ? Duration.toMillis(minReconnectDelay)
    : Math.min(previousMs * 2, Duration.toMillis(maxReconnectDelay));

/**
 * Whether a snapshot item is the server's list of threads. It also sends project-metadata
 * refreshes as snapshots, marked by `resolvedRepositoryIdentityRoots` and with no threads in
 * them, which the web client merges into its projects only; read as a thread list, one would
 * forget every thread.
 */
export const isThreadListSnapshot = (
  item: Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>,
) => item.resolvedRepositoryIdentityRoots === undefined;

/**
 * Keeps a shell stream open to every environment a follow has a thread on, handing each thread
 * row to the follows, until interrupted. A (re)connect starts with a full snapshot, which brings
 * every thread up to date, so a turn that ended while the stream was down is seen then.
 */
export const runCompanionWatcher = Effect.gen(function* () {
  const environments = yield* CompanionEnvironments;
  const follows = yield* CompanionFollows;
  const inbox = yield* CompanionInbox;
  const webhooks = yield* CompanionWebhooks;

  const watchEnvironment = (environmentId: string) => {
    const handleItem = (item: OrchestrationV2ShellStreamItem) => {
      switch (item.kind) {
        case "snapshot":
          return isThreadListSnapshot(item)
            ? inbox
                .snapshot(environmentId, item.snapshot)
                .pipe(
                  Effect.andThen(follows.snapshot(environmentId, item.snapshot)),
                  Effect.andThen(webhooks.snapshot(environmentId, item.snapshot)),
                )
            : Effect.void;
        case "thread.updated":
          return inbox
            .ingest(environmentId, item.thread)
            .pipe(
              Effect.andThen(follows.ingest(environmentId, item.thread)),
              Effect.andThen(webhooks.ingestShell(environmentId, item.thread)),
            );
        case "thread.removed":
          return inbox
            .forget(environmentId, item.threadId)
            .pipe(
              Effect.andThen(follows.forget(environmentId, item.threadId)),
              Effect.andThen(webhooks.forget(environmentId, item.threadId)),
            );
        default:
          return Effect.void;
      }
    };

    return Effect.gen(function* () {
      let delayMs = Duration.toMillis(minReconnectDelay);
      // Set while the environment is down, so a run of failed attempts logs once.
      let downSinceMs: number | null = null;
      while (true) {
        const startedMs = yield* Clock.currentTimeMillis;
        let syncedAtMs: number | null = null;
        const synced = Effect.gen(function* () {
          syncedAtMs = yield* Clock.currentTimeMillis;
          if (downSinceMs !== null) {
            yield* Effect.logInfo("Companion shell stream is back").pipe(
              Effect.annotateLogs({
                environmentId,
                downForSeconds: Math.round((syncedAtMs - downSinceMs) / 1000),
              }),
            );
            downSinceMs = null;
          }
        });
        const environment = yield* environments.resolve(environmentId);
        const consume = environment.watchShell.pipe(
          Stream.runForEach((item) =>
            item.kind === "snapshot" && isThreadListSnapshot(item) && syncedAtMs === null
              ? synced.pipe(Effect.andThen(handleItem(item)))
              : handleItem(item),
          ),
        );
        const watchdog = Effect.sleep(firstSnapshotTimeout).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              syncedAtMs === null
                ? Effect.fail(
                    new CompanionEnvironmentError({
                      message: `No thread list within ${Duration.toSeconds(firstSnapshotTimeout)}s`,
                      environmentId,
                    }),
                  )
                : Effect.never,
            ),
          ),
        );
        const reason = yield* Effect.raceFirst(consume, watchdog).pipe(
          Effect.as("the stream ended"),
          Effect.catchTag("CompanionEnvironmentError", (error) => Effect.succeed(error.message)),
        );
        const endedMs = yield* Clock.currentTimeMillis;
        const healthy =
          syncedAtMs !== null && endedMs - startedMs >= Duration.toMillis(healthyAfter);
        delayMs = nextReconnectDelay(delayMs, healthy);
        if (downSinceMs === null) {
          downSinceMs = endedMs;
          yield* Effect.logWarning("Companion shell stream is down; retrying with backoff").pipe(
            Effect.annotateLogs({ environmentId, reason }),
          );
        }
        yield* Effect.sleep(Duration.millis(delayMs));
      }
    }).pipe(
      Effect.catchTag("CompanionUnknownEnvironmentError", (error) =>
        error.removed
          ? inbox
              .forgetEnvironment(environmentId)
              .pipe(
                Effect.andThen(follows.forgetEnvironment(environmentId)),
                Effect.andThen(webhooks.forgetEnvironment(environmentId)),
              )
          : Effect.void,
      ),
    );
  };

  const watching = yield* FiberMap.make<string>();
  // Only this fiber touches it: the environments a watch was started for.
  let active: ReadonlySet<string> = new Set();
  return yield* Effect.gen(function* () {
    const wanted = new Set<string>([
      ...(yield* follows.environmentIds),
      ...(yield* inbox.environmentIds),
      ...(yield* webhooks.environmentIds),
    ]);
    for (const environmentId of active) {
      if (!wanted.has(environmentId)) {
        yield* FiberMap.remove(watching, environmentId);
      }
    }
    active = wanted;
    for (const environmentId of wanted) {
      // A watch that ended on a disabled environment starts again here once it is back.
      yield* FiberMap.run(watching, environmentId, watchEnvironment(environmentId), {
        onlyIfMissing: true,
      });
    }
  }).pipe(Effect.repeat(Schedule.spaced(reconcileInterval)), Effect.andThen(Effect.never));
});
