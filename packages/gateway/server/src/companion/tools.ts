import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { EnvironmentRow } from "../db/environment-repository.ts";
import type { McpCaller } from "../mcp/grants.ts";
import { CompanionInvalidRequestError } from "./error.ts";
import type { ThreadRef } from "./follow.ts";
import type { CompanionFollows } from "./follows.ts";
import { wakeMessage, yieldSeconds } from "./yield.ts";

export const FOLLOW_TOOL = "gateway_follow_thread";
export const UNFOLLOW_TOOL = "gateway_unfollow_thread";
export const YIELD_TOOL = "gateway_yield";

const followerProperties = {
  followerEnvironment: {
    type: "string",
    description:
      "Slug of the environment your own thread runs in. `gateway_list_environments` lists them.",
  },
  followerThreadId: {
    type: "string",
    description: "Your own T3 Code thread id (T3CODE_THREAD_ID).",
  },
} as const;

const targetProperties = {
  environment: {
    type: "string",
    description: "Slug of the environment the followed thread runs in.",
  },
  threadId: { type: "string", description: "The thread to follow." },
} as const;

const noticeShape =
  "Each notice comes once: `kind` is done, failed, interrupted or asks, with the thread (its environment slug, T3 Code environment id and link), its turn's own `message`, and for asks the open `request`. Act on a notice as its `next` says. A question (`request.kind: question`) is answered with t3_pending_request { action: 'respond', environment, threadId, requestId, answers }, answers keyed by question id: never with t3_thread_send, which leaves it pending and the thread blocked. An approval only the user can grant.";

export const companionTools: ReadonlyArray<Tool> = [
  {
    name: FOLLOW_TOOL,
    title: "Follow a thread",
    description: `Follow a thread on any environment you reach, then call \`${YIELD_TOOL}\`: each time its turn ends, or it waits on a question or an approval, \`${YIELD_TOOL}\` returns a notice for it. Outside \`${YIELD_TOOL}\` your thread instead gets one queued message, \`${wakeMessage}\`; call \`${YIELD_TOOL}\` then. Your thread and the followed one may be on different environments. Following lasts until \`${UNFOLLOW_TOOL}\` or until either thread is archived. The result says where the thread stands now; if its turn already ended or a question is open, \`current\` carries that notice and no later notice repeats it. The wake is sent at this connection's access level, which must allow t3_thread_send.`,
    inputSchema: {
      type: "object",
      properties: { ...followerProperties, ...targetProperties },
      required: ["followerEnvironment", "followerThreadId", "environment", "threadId"],
    },
  },
  {
    name: UNFOLLOW_TOOL,
    title: "Stop following a thread",
    description:
      "Stop following a thread, or every thread your thread follows when `threadId` is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        ...followerProperties,
        environment: {
          ...targetProperties.environment,
          description: "Slug of the followed thread's environment; required with `threadId`.",
        },
        threadId: { type: "string", description: "The thread to stop following." },
      },
      required: ["followerEnvironment", "followerThreadId"],
    },
  },
  {
    name: YIELD_TOOL,
    title: "Receive notices of followed threads",
    description: `Receive what your thread follows: blocks until a followed thread's notices are due and returns them, or until a message reaches your thread (\`messages\`: the user or another agent queued or steered something; answer it). ${noticeShape} After \`timeoutSeconds\` (default 240, at most 270) it returns \`timedOut: true\` with nothing: end your turn then, and when something arrives a queued message wakes you; call \`${YIELD_TOOL}\` again.`,
    inputSchema: {
      type: "object",
      properties: {
        ...followerProperties,
        timeoutSeconds: {
          type: "number",
          description: "How long to wait at most (default 240, at most 270).",
        },
      },
      required: ["followerEnvironment", "followerThreadId"],
    },
  },
];

export const isCompanionTool = (name: string) =>
  name === FOLLOW_TOOL || name === UNFOLLOW_TOOL || name === YIELD_TOOL;

const Follower = {
  followerEnvironment: Schema.String,
  followerThreadId: Schema.String,
};

const FollowArguments = Schema.Struct({
  ...Follower,
  environment: Schema.String,
  threadId: Schema.String,
});
const UnfollowArguments = Schema.Struct({
  ...Follower,
  environment: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
});
const YieldArguments = Schema.Struct({
  ...Follower,
  timeoutSeconds: Schema.optional(Schema.Finite),
});
const decodeFollowArguments = Schema.decodeUnknownOption(FollowArguments);
const decodeUnfollowArguments = Schema.decodeUnknownOption(UnfollowArguments);
const decodeYieldArguments = Schema.decodeUnknownOption(YieldArguments);

const invalid = (message: string) => new CompanionInvalidRequestError({ message });

/**
 * A thread on an environment the caller reaches. The relay's own environment check: a follow
 * reads and wakes threads with the gateway's credentials, so it must stay within the caller's.
 */
export const reachableThread = (
  reachable: ReadonlyArray<EnvironmentRow>,
  slug: string,
  threadId: string,
): Effect.Effect<ThreadRef, CompanionInvalidRequestError> => {
  const environment = reachable.find((row) => row.slug === slug);
  return environment === undefined
    ? Effect.fail(
        invalid(
          `Unknown environment ${slug}; reachable environments: ${
            reachable.map((row) => row.slug).join(", ") || "none"
          }`,
        ),
      )
    : Effect.succeed({ environmentId: environment.environmentId, threadId });
};

const decoded = <A>(tool: string, value: Option.Option<A>) =>
  Effect.fromOption(value).pipe(
    Effect.catchTag("NoSuchElementError", () =>
      Effect.fail(invalid(`Invalid arguments for ${tool}`)),
    ),
  );

const result = (value: Record<string, unknown>): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
});

/** Runs one companion tool for `caller` over the environments it reaches. */
export const callCompanionTool = (
  follows: CompanionFollows["Service"],
  caller: McpCaller,
  reachable: ReadonlyArray<EnvironmentRow>,
  name: string,
  args: Record<string, unknown> | undefined,
) =>
  Effect.gen(function* () {
    if (name === FOLLOW_TOOL) {
      const input = yield* decoded(name, decodeFollowArguments(args));
      const followed = yield* follows.follow({
        follower: yield* reachableThread(
          reachable,
          input.followerEnvironment,
          input.followerThreadId,
        ),
        target: yield* reachableThread(reachable, input.environment, input.threadId),
        access: caller.access,
      });
      return result({ ...followed });
    }
    if (name === UNFOLLOW_TOOL) {
      const input = yield* decoded(name, decodeUnfollowArguments(args));
      if (input.threadId !== undefined && input.environment === undefined) {
        return yield* invalid("`environment` is required with `threadId`");
      }
      const ended = yield* follows.unfollow({
        follower: yield* reachableThread(
          reachable,
          input.followerEnvironment,
          input.followerThreadId,
        ),
        target:
          input.threadId === undefined || input.environment === undefined
            ? undefined
            : yield* reachableThread(reachable, input.environment, input.threadId),
      });
      return result({ ended });
    }
    const input = yield* decoded(name, decodeYieldArguments(args));
    const received = yield* follows.yield(
      yield* reachableThread(reachable, input.followerEnvironment, input.followerThreadId),
      yieldSeconds(input.timeoutSeconds),
    );
    return result({ ...received });
  });
