#!/usr/bin/env node

// Connects to a real T3 Code server through client-runtime on the Node host and reads from it:
// `T3CODE_URL=http://127.0.0.1:3774 T3CODE_TOKEN=... node scripts/smoke-node-host.ts`.
// Read-only: it sends no commands.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { WS_METHODS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as NodeHost from "../src/node/index.ts";
import { EnvironmentRegistry } from "../src/connection.ts";
import { request, subscribe } from "../src/rpc.ts";
import { followStreamInEnvironment } from "../src/state/runtime.ts";
import { makeEnvironmentShellState } from "../src/state/shell.ts";
import { makeEnvironmentThreadState } from "../src/state/threads.ts";

const smoke = Effect.gen(function* () {
  const startedAt = yield* Clock.currentTimeMillis;
  const elapsed = Clock.currentTimeMillis.pipe(Effect.map((now) => `${now - startedAt} ms`));
  const httpBaseUrl = yield* Config.String("T3CODE_URL");
  const token = yield* Config.Redacted("T3CODE_TOKEN");

  const environmentId = yield* NodeHost.registerBearerEnvironment({
    httpBaseUrl,
    token: Redacted.value(token),
  });
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const connected = yield* registry.stateChanges(environmentId).pipe(
    Stream.filter((state) => state.phase === "connected" || state.phase === "blocked"),
    Stream.runHead,
    Effect.timeout("30 seconds"),
  );
  if (Option.isNone(connected) || connected.value.phase !== "connected") {
    return yield* Effect.fail(
      new Error(`not connected: ${Option.getOrUndefined(connected)?.lastFailure?.message}`),
    );
  }
  yield* Console.log(`connected to ${environmentId} after ${yield* elapsed}`);

  // (a) a unary RPC request in the environment's session.
  const config = yield* registry.run(environmentId, request(WS_METHODS.serverGetConfig, {}));
  yield* Console.log(
    `server config: version ${config.environment.serverVersion}, ${config.providers.length} providers`,
  );

  // A subscription: the first server-config event.
  const firstEvent = yield* registry
    .runStream(environmentId, subscribe(WS_METHODS.subscribeServerConfig, {}))
    .pipe(Stream.runHead);
  yield* Console.log(
    `subscribeServerConfig first event: ${Option.map(firstEvent, (event) => event.type).pipe(Option.getOrElse(() => "none"))}`,
  );

  // (b) the shell, as the app's shell state holds it once live.
  const shell = yield* followStreamInEnvironment(
    environmentId,
    Stream.unwrap(makeEnvironmentShellState().pipe(Effect.map(SubscriptionRef.changes))),
  ).pipe(
    Stream.filter((state) => state.status === "live"),
    Stream.runHead,
    Effect.timeout("30 seconds"),
  );
  const snapshot = Option.flatMap(shell, (state) => state.snapshot);
  if (Option.isNone(snapshot)) {
    return yield* Effect.fail(new Error("no shell snapshot"));
  }
  yield* Console.log(
    `shell after ${yield* elapsed}: ${snapshot.value.projects.length} projects, ${snapshot.value.threads.length} threads`,
  );

  // (c) one thread's state.
  const thread = snapshot.value.threads[0];
  if (thread === undefined) {
    return yield* Console.log("no thread to read");
  }
  const threadState = yield* followStreamInEnvironment(
    environmentId,
    Stream.unwrap(makeEnvironmentThreadState(thread.id).pipe(Effect.map(SubscriptionRef.changes))),
  ).pipe(
    Stream.filter((state) => state.status === "live" || state.status === "deleted"),
    Stream.runHead,
    Effect.timeout("30 seconds"),
  );
  const projection = Option.flatMap(threadState, (state) => state.data);
  const threadElapsed = yield* elapsed;
  return yield* Console.log(
    Option.match(projection, {
      onNone: () => `thread ${thread.id}: no data`,
      onSome: (data) =>
        `thread ${thread.id} after ${threadElapsed}: ${data.messages.length} messages, ${data.runs.length} runs`,
    }),
  );
});

smoke.pipe(
  Effect.scoped,
  Effect.provide(
    NodeHost.layer({
      clientMetadata: {
        label: "client-runtime smoke test",
        deviceType: "bot",
        os: process.platform,
      },
    }),
  ),
  NodeRuntime.runMain,
);
