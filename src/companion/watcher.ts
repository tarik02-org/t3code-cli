import type { OrchestrationV2ShellStreamItem } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import {
  type CompanionEnvironment,
  CompanionEnvironments,
  environmentKey,
} from "./environments.ts";
import { CompanionFollows } from "./follows.ts";

/** The first retry after a stream ends; each failed attempt doubles it, up to `maxReconnectDelay`. */
const minReconnectDelay = Duration.seconds(5);
const maxReconnectDelay = Duration.minutes(2);
/** A stream that lived this long was healthy: the next drop retries at the shortest delay again. */
const healthyAfter = Duration.minutes(1);
/** A subscription that sends no thread list this soon is stuck, and is retried. */
const firstSnapshotTimeout = Duration.seconds(30);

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
 * Follows every environment's shell stream until interrupted, handing each thread row to the
 * follows. A (re)connect starts with a full snapshot, which brings every thread up to date, so a
 * turn that ended while the companion was away is seen then.
 */
export const runCompanionWatcher = Effect.fn("runCompanionWatcher")(function* () {
  const environments = yield* CompanionEnvironments;
  const follows = yield* CompanionFollows;

  const watchEnvironment = (environment: CompanionEnvironment) => {
    const handleItem = (item: OrchestrationV2ShellStreamItem) => {
      switch (item.kind) {
        case "snapshot":
          return isThreadListSnapshot(item)
            ? follows.snapshot(environment.name, item.snapshot)
            : Effect.void;
        case "thread.updated":
          return follows.ingest(environment.name, item.thread);
        case "thread.removed":
          return follows.forget(environment.name, item.threadId);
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
            const downForS = Math.round((syncedAtMs - downSinceMs) / 1000);
            yield* Effect.logInfo(`environment ${environment.name} is back after ${downForS}s`);
            downSinceMs = null;
          }
        });
        const consume = environment.orchestration.watchShell().pipe(
          Stream.runForEach((item) =>
            item.kind === "snapshot" && isThreadListSnapshot(item) && syncedAtMs === null
              ? synced.pipe(Effect.andThen(handleItem(item)))
              : handleItem(item),
          ),
          Effect.scoped,
        );
        const watchdog = Effect.sleep(firstSnapshotTimeout).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              syncedAtMs === null
                ? Effect.fail(
                    new Error(`no thread list within ${Duration.toSeconds(firstSnapshotTimeout)}s`),
                  )
                : Effect.never,
            ),
          ),
        );
        const reason = yield* Effect.raceFirst(consume, watchdog).pipe(
          Effect.as("the stream ended"),
          Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause).split("\n")[0] ?? "")),
        );
        const endedMs = yield* Clock.currentTimeMillis;
        const healthy =
          syncedAtMs !== null && endedMs - startedMs >= Duration.toMillis(healthyAfter);
        delayMs = nextReconnectDelay(delayMs, healthy);
        if (downSinceMs === null) {
          downSinceMs = endedMs;
          yield* Effect.logWarning(
            `environment ${environment.name} is down (${reason}); retrying with backoff`,
          );
        }
        yield* Effect.sleep(Duration.millis(delayMs));
      }
    });
  };

  const watching = yield* FiberMap.make<string>();
  // Only this fiber touches it: the keys of the environments being watched.
  let active = new Set<string>();
  return yield* environments.changes.pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (current) {
        const keys = new Set(current.map(environmentKey));
        for (const key of active) {
          if (!keys.has(key)) {
            yield* FiberMap.remove(watching, key);
          }
        }
        active = keys;
        for (const environment of current) {
          yield* FiberMap.run(
            watching,
            environmentKey(environment),
            watchEnvironment(environment),
            {
              onlyIfMissing: true,
            },
          );
        }
        yield* Effect.logInfo(
          `watching ${current.map((env) => `${env.name} (${env.url})`).join(", ")}`,
        );
      }),
    ),
  );
});
