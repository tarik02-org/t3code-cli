import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { CompanionToolError } from "./error.ts";
import { CompanionEnvironments } from "./environments.ts";
import { CompanionFollows } from "./follows.ts";
import { yieldSeconds } from "./yield.ts";

const Caller = {
  callerThreadId: Schema.String.annotate({
    description: "Your own T3 Code thread id (T3CODE_THREAD_ID). Notices are sent to it.",
  }),
  callerEnvironment: Schema.optional(Schema.String).annotate({
    description:
      "The t3cli environment your thread lives in. Defaults to the companion's default environment.",
  }),
};

const Target = {
  threadId: Schema.String.annotate({ description: "The thread to follow." }),
  environment: Schema.optional(Schema.String).annotate({
    description:
      "The t3cli environment of `threadId`. Defaults to the companion's default environment.",
  }),
};

const FollowTool = Tool.make("follow", {
  description:
    "Follow a thread: each time its turn ends, or it waits on a question or an approval, you get one message `DONE|FAILED|ASKS <thread link>: <its last message>`, queued as your next turn. Following lasts until unfollow or until either thread is archived. The result says where the thread stands now; if its turn already ended or a question is open, `current` carries that and no message repeats it.",
  parameters: Schema.Struct({ ...Caller, ...Target }),
  success: Schema.Struct({
    link: Schema.String,
    state: Schema.Literals(["busy", "idle", "ended", "asks", "gone"]),
    current: Schema.NullOr(Schema.String),
  }),
  failure: CompanionToolError,
});

const UnfollowTool = Tool.make("unfollow", {
  description: "Stop following a thread, or every thread you follow when `threadId` is omitted.",
  parameters: Schema.Struct({
    ...Caller,
    threadId: Schema.optional(Schema.String),
    environment: Target.environment,
  }),
  success: Schema.Struct({ ended: Schema.Int }),
  failure: CompanionToolError,
});

const YieldTool = Tool.make("yield", {
  description:
    "Wait for what you follow without ending your turn: blocks until a followed thread's notices are due (`notices`, the same `DONE|FAILED|ASKS <thread link>: …` blocks, each told once: while you wait they come here instead of as a queued message) or a message reaches your thread (`messages`: the user or another agent queued or steered something; answer it). After `timeoutSeconds` (default 240, at most 270) it returns `timedOut: true` with nothing: then end your turn, and a queued message wakes you when something arrives.",
  parameters: Schema.Struct({
    ...Caller,
    timeoutSeconds: Schema.optional(Schema.Number).annotate({
      description: "How long to wait at most (default 240, at most 270).",
    }),
  }),
  success: Schema.Struct({
    notices: Schema.NullOr(Schema.String),
    messages: Schema.Array(Schema.Struct({ from: Schema.String, text: Schema.String })),
    timedOut: Schema.Boolean,
  }),
  failure: CompanionToolError,
});

const ThreadDisconnectTool = Tool.make("thread_disconnect", {
  description:
    "Disconnect a thread's agent session, as T3 Code's \"Disconnect agent session\" does: its next turn starts a fresh agent process, which loads MCP servers and tools anew, with its history kept. `continue: true` also sends T3 Code's Resume message, `Continue where you left off.`, so the thread goes on by itself; a run in flight ends with its session and the message is queued behind it, so a thread may disconnect itself this way.",
  parameters: Schema.Struct({
    threadId: Schema.String.annotate({ description: "The thread to disconnect." }),
    environment: Target.environment,
    continue: Schema.optional(Schema.Boolean).annotate({
      description: "Resume the thread on its fresh session.",
    }),
  }),
  success: Schema.Struct({
    detachedProviderSessionIds: Schema.Array(Schema.String),
    continued: Schema.NullOr(Schema.Literals(["queued", "started"])),
  }),
  failure: CompanionToolError,
});

export const CompanionToolkit = Toolkit.make(
  FollowTool,
  UnfollowTool,
  YieldTool,
  ThreadDisconnectTool,
);

/** Keeps the full cause in the daemon log and hands callers a stable message. */
const asToolError =
  (tool: string) =>
  <A, E extends { readonly message: string }, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.tapError((error) => Effect.logWarning(`tool ${tool} failed`, error)),
      Effect.mapError((error) => new CompanionToolError({ message: error.message, tool })),
    );

const callerRef = (input: {
  readonly callerThreadId: string;
  readonly callerEnvironment?: string | undefined;
}) => ({ threadId: input.callerThreadId, environment: input.callerEnvironment });

const CompanionToolkitHandlers = CompanionToolkit.toLayer(
  Effect.gen(function* () {
    const follows = yield* CompanionFollows;
    const environments = yield* CompanionEnvironments;
    return CompanionToolkit.of({
      thread_disconnect: (input) =>
        environments.resolve(input.environment).pipe(
          Effect.flatMap((environment) =>
            environment.application.disconnectThread({
              threadId: input.threadId,
              continue: input.continue === true,
            }),
          ),
          Effect.map(({ detachedProviderSessionIds, continued }) => ({
            detachedProviderSessionIds,
            continued,
          })),
          asToolError("thread_disconnect"),
        ),
      yield: (input) =>
        follows
          .yield(callerRef(input), yieldSeconds(input.timeoutSeconds))
          .pipe(asToolError("yield")),
      follow: (input) =>
        follows
          .follow({
            follower: callerRef(input),
            target: { threadId: input.threadId, environment: input.environment },
          })
          .pipe(
            Effect.map(({ link, state, current }) => ({ link, state, current })),
            asToolError("follow"),
          ),
      unfollow: (input) =>
        follows
          .unfollow({
            follower: callerRef(input),
            target:
              input.threadId === undefined
                ? undefined
                : { threadId: input.threadId, environment: input.environment },
          })
          .pipe(
            Effect.map((ended) => ({ ended })),
            asToolError("unfollow"),
          ),
    });
  }),
);

export const companionMcpPath = "/mcp";

export const CompanionMcpLive = (version: string) =>
  McpServer.layerHttp({
    name: "t3-companion",
    version,
    instructions:
      "Wakes you when a T3 Code thread you follow ends its turn, the way a delegated task's result does. Call follow with your thread id (T3CODE_THREAD_ID) and the thread to follow, then end your turn: when that thread's turn ends, fails, or stops on a question or an approval, one message `DONE|FAILED|ASKS <thread link>: <its last message>` starts your next turn, with the notices of several threads batched. Or call yield to wait inside your turn: it returns those notices, or a message the user sent you, as its result. No polling or t3_thread_wait needed.",
    path: companionMcpPath,
    protocols: [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28],
    allowSessionTermination: true,
    registrations: McpServer.toolkit(CompanionToolkit).pipe(
      Layer.provide(CompanionToolkitHandlers),
    ),
  });
