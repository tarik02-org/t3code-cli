import * as Duration from "effect/Duration";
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
    description: "Your own T3 Code thread id (T3CODE_THREAD_ID).",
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

const Notice = Schema.Struct({
  kind: Schema.Literals(["done", "failed", "interrupted", "asks"]),
  thread: Schema.Struct({
    threadId: Schema.String,
    environment: Schema.String.annotate({ description: "The t3cli environment name." }),
    environmentId: Schema.NullOr(Schema.String).annotate({
      description: "T3 Code's environment id, as its MCP tools take it.",
    }),
    link: Schema.String,
    title: Schema.NullOr(Schema.String),
  }),
  runId: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String).annotate({
    description: "The turn's own answer; for `asks`, the thread's latest message.",
  }),
  error: Schema.NullOr(Schema.String),
  request: Schema.NullOr(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("question"),
        requestId: Schema.String,
        questions: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            header: Schema.String,
            question: Schema.String,
            multiSelect: Schema.Boolean,
            options: Schema.Array(
              Schema.Struct({ label: Schema.String, description: Schema.String }),
            ),
          }),
        ),
      }),
      Schema.Struct({
        kind: Schema.Literal("approval"),
        requestId: Schema.String,
        approvalKind: Schema.String,
        detail: Schema.NullOr(Schema.String),
      }),
    ]),
  ),
  next: Schema.String.annotate({ description: "How to act on it with T3 Code's tools." }),
});

const FollowTool = Tool.make("follow", {
  description:
    "Follow a thread, then call yield: each time its turn ends, or it waits on a question or an approval, yield returns a notice for it. Outside yield you instead get one queued message, `Companion: something arrived; call `yield` to receive it.`; call yield then. Following lasts until unfollow or until either thread is archived. The result says where the thread stands now; if its turn already ended or a question is open, `current` carries that notice and no later notice repeats it.",
  parameters: Schema.Struct({ ...Caller, ...Target }),
  success: Schema.Struct({
    link: Schema.String,
    state: Schema.Literals(["busy", "idle", "ended", "asks", "gone"]),
    current: Schema.NullOr(Notice),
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
    "Receive what you follow: blocks until a followed thread's notices are due and returns them, or until a message reaches your thread (`messages`: the user or another agent queued or steered something; answer it). Each notice comes once, only here: `kind` is done, failed, interrupted or asks, with the thread, its turn's own `message`, and for asks the open `request`. Act on a notice as its `next` says. A question (`request.kind: question`) is answered with t3_pending_request { action: 'respond', threadId, environmentId, requestId, answers }, answers keyed by question id: never with t3_thread_send, which leaves it pending and the thread blocked. An approval only the user can grant. After `timeoutSeconds` (default 240, at most 270) it returns `timedOut: true` with nothing: end your turn then, and when something arrives a queued message `Companion: something arrived; call `yield` to receive it.` wakes you; call yield again.",
  parameters: Schema.Struct({
    ...Caller,
    timeoutSeconds: Schema.optional(Schema.Number).annotate({
      description: "How long to wait at most (default 240, at most 270).",
    }),
  }),
  success: Schema.Struct({
    notices: Schema.Array(Notice),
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

/**
 * Ends a tool call that waits on an unreachable environment with an error, well before the
 * client's idle limit. Not for `yield`, whose waiting is the point.
 */
const toolDeadline =
  (tool: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(30),
        orElse: () =>
          Effect.fail(
            new CompanionToolError({
              message: "timed out after 30s: a T3 Code environment it needs is unreachable",
              tool,
            }),
          ),
      }),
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
          toolDeadline("thread_disconnect"),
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
            toolDeadline("follow"),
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
            toolDeadline("unfollow"),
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
      "Tells you when a T3 Code thread you follow ends its turn, fails, or stops on a question or an approval, the way a delegated task's result does. Call follow with your thread id (T3CODE_THREAD_ID) and the thread to follow, then call yield: it returns structured notices, or a message the user sent you. If yield times out, end your turn; when something arrives, a queued message `Companion: something arrived; call `yield` to receive it.` starts your next turn: call yield then. Notices come only as yield's result. Answer a followed thread's question with t3_pending_request respond, not with a message; only the user can grant an approval. No polling or t3_thread_wait needed.",
    path: companionMcpPath,
    protocols: [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28],
    allowSessionTermination: true,
    registrations: McpServer.toolkit(CompanionToolkit).pipe(
      Layer.provide(CompanionToolkitHandlers),
    ),
  });
