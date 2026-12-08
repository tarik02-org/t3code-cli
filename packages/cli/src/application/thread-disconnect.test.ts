import "vite-plus/test/config";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@tarik02/t3code-client/contracts";

import * as CliRuntime from "../cli/runtime/service.ts";
import { t3CliEnvConfigLayer } from "../config/env/env.test-utils.ts";
import { T3CodeOrchestration, type Orchestration } from "@tarik02/t3code-client/orchestration";
import { continueMessage, planDisconnect } from "./thread-disconnect.ts";
import { makeThreadApplication } from "./threads.ts";

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

interface TestRun {
  readonly id: string;
  readonly status: OrchestrationV2ThreadProjection["runs"][number]["status"];
}

const projection = (input: {
  readonly sessionStatus?: "ready" | "running" | "stopped";
  readonly runs: ReadonlyArray<TestRun>;
}) =>
  fromPartial<OrchestrationV2ThreadProjection>({
    thread: fromPartial({ id: "thread-1", activeProviderThreadId: null }),
    providerSessions:
      input.sessionStatus === undefined
        ? []
        : [fromPartial({ id: "session-1", status: input.sessionStatus })],
    providerThreads: [],
    providerTurns: [],
    runs: input.runs.map((run) =>
      fromPartial({ ...run, startedAt: run.status === "cancelled" ? null : at }),
    ),
  });

/** How a disconnect with --continue resumes a thread with a ready session and these runs. */
const followFor = (runs: ReadonlyArray<TestRun>) => {
  const plan = planDisconnect(projection({ sessionStatus: "ready", runs }));
  return plan.kind === "detach" ? plan.follow : null;
};

describe("planDisconnect", () => {
  it("does nothing without a live agent session", () => {
    assert.deepStrictEqual(planDisconnect(projection({ runs: [] })), { kind: "nothing" });
    assert.deepStrictEqual(planDisconnect(projection({ sessionStatus: "stopped", runs: [] })), {
      kind: "nothing",
    });
  });

  it("queues the follow-up behind a run in flight, which dies with the session", () => {
    assert.deepStrictEqual(
      planDisconnect(
        projection({ sessionStatus: "running", runs: [{ id: "run-1", status: "running" }] }),
      ),
      { kind: "detach", providerSessionIds: ["session-1"], follow: { kind: "queue" } },
    );
  });

  it("continues an interrupted last run, as Resume does", () => {
    assert.deepStrictEqual(
      followFor([
        { id: "run-1", status: "interrupted" },
        // Queued, then cancelled before it started: not the run that ran.
        { id: "run-2", status: "cancelled" },
      ]),
      { kind: "start", continuationOfRunId: "run-1" },
    );
    assert.deepStrictEqual(followFor([{ id: "run-1", status: "completed" }]), {
      kind: "start",
      continuationOfRunId: undefined,
    });
  });
});

const appWith = (
  thread: OrchestrationV2ThreadProjection,
  dispatched: Array<OrchestrationV2Command>,
) =>
  makeThreadApplication().pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          T3CodeOrchestration,
          fromPartial<Orchestration>({
            getThreadProjection: () => Effect.succeed(thread),
            dispatch: (command: OrchestrationV2Command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: dispatched.length });
            },
          }),
        ),
        CliRuntime.layer,
        t3CliEnvConfigLayer("/tmp/t3cli-test"),
      ),
    ),
  );

describe("disconnectThread", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("disconnectThread", (t) => {
    t.effect("detaches every provider session, as the web app's action does", () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2Command> = [];
        const app = yield* appWith(
          projection({ sessionStatus: "ready", runs: [{ id: "run-1", status: "completed" }] }),
          dispatched,
        );
        const result = yield* app.disconnectThread({ threadId: "thread-1" });
        assert.deepStrictEqual(result, {
          threadId: "thread-1",
          detachedProviderSessionIds: ["session-1"],
          continued: null,
        });
        assert.deepStrictEqual(
          dispatched.map((command) => command.type),
          ["provider-session.detach"],
        );
        const detach = dispatched[0];
        if (detach?.type === "provider-session.detach") {
          assert.equal(detach.providerSessionId, "session-1");
          assert.equal(detach.reason, "client-requested");
        }
      }),
    );

    t.effect("queues Resume before detaching a thread mid-run, such as the caller itself", () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2Command> = [];
        const app = yield* appWith(
          projection({ sessionStatus: "running", runs: [{ id: "run-1", status: "running" }] }),
          dispatched,
        );
        const result = yield* app.disconnectThread({ threadId: "thread-1", continue: true });
        assert.equal(result.continued, "queued");
        assert.deepStrictEqual(
          dispatched.map((command) => command.type),
          ["message.dispatch", "provider-session.detach"],
        );
        const resume = dispatched[0];
        if (resume?.type === "message.dispatch") {
          assert.equal(resume.text, continueMessage);
          assert.deepEqual(resume.dispatchMode, { type: "queue_after_active" });
          assert.equal(resume.manualContinuationOfRunId, undefined);
        }
      }),
    );

    t.effect("starts Resume after detaching an idle thread, continuing its interrupted run", () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2Command> = [];
        const app = yield* appWith(
          projection({ sessionStatus: "ready", runs: [{ id: "run-1", status: "interrupted" }] }),
          dispatched,
        );
        const result = yield* app.disconnectThread({ threadId: "thread-1", continue: true });
        assert.equal(result.continued, "started");
        assert.deepStrictEqual(
          dispatched.map((command) => command.type),
          ["provider-session.detach", "message.dispatch"],
        );
        const resume = dispatched[1];
        if (resume?.type === "message.dispatch") {
          assert.equal(resume.text, continueMessage);
          assert.equal(resume.manualContinuationOfRunId, "run-1");
          assert.deepEqual(resume.dispatchMode, { type: "start_immediately" });
        }
      }),
    );

    t.effect("does nothing for a thread without a live agent session", () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2Command> = [];
        const app = yield* appWith(projection({ runs: [] }), dispatched);
        const result = yield* app.disconnectThread({ threadId: "thread-1", continue: true });
        assert.deepStrictEqual(result.detachedProviderSessionIds, []);
        assert.equal(dispatched.length, 0);
      }),
    );
  });
});
