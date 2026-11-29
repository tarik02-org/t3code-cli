import type { OrchestrationV2ShellStreamItem } from "@t3tools/contracts";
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

const reconnectDelay = Duration.seconds(5);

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

    return environment.orchestration.watchShell().pipe(
      Stream.runForEach(handleItem),
      Effect.scoped,
      Effect.catchCause((cause) =>
        Effect.logWarning(`environment ${environment.name} stream failed`, cause),
      ),
      Effect.andThen(Effect.logInfo(`environment ${environment.name} stream ended; reconnecting`)),
      Effect.andThen(Effect.sleep(reconnectDelay)),
      Effect.forever,
    );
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
