import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import type { EnvironmentRow } from "../db/environment-store.ts";
import type { McpCaller } from "../mcp/grants.ts";
import type { CompanionFollows } from "./follows.ts";
import {
  callCompanionTool,
  companionTools,
  FOLLOW_TOOL,
  UNFOLLOW_TOOL,
  WEBHOOK_CREATE_TOOL,
  WEBHOOK_DELETE_TOOL,
  WEBHOOK_LIST_TOOL,
  YIELD_TOOL,
} from "./tools.ts";
import type { CompanionWebhooks } from "./webhooks.ts";

const caller: McpCaller = {
  grantId: "grant-1",
  label: "agent",
  access: "approval-required",
  environmentIds: null,
};
const laptop = fromPartial<EnvironmentRow>({ environmentId: "env-a", slug: "laptop" });
const buildServer = fromPartial<EnvironmentRow>({ environmentId: "env-b", slug: "build-server" });

const recordingFollows = () => {
  const calls: Array<unknown> = [];
  const unfollowCalls: Array<unknown> = [];
  const yieldCalls: Array<unknown> = [];
  const follows = fromPartial<CompanionFollows["Service"]>({
    follow: (input: unknown) =>
      Effect.sync(() => {
        calls.push(input);
        return { link: "link", state: "busy" as const, current: null };
      }),
    unfollow: (input: unknown) =>
      Effect.sync(() => {
        unfollowCalls.push(input);
        return 1;
      }),
    yield: (recipient: unknown, seconds: number) =>
      Effect.sync(() => {
        yieldCalls.push({ recipient, seconds });
        return { notices: [], messages: [], timedOut: true };
      }),
  });
  return { calls, unfollowCalls, yieldCalls, follows };
};

const recordingWebhooks = () => {
  const calls: Array<unknown> = [];
  const webhooks = fromPartial<CompanionWebhooks["Service"]>({
    create: (input: unknown) =>
      Effect.sync(() => {
        calls.push({ op: "create", input });
        return { id: "hook-1", url: "https://gw.example/hooks/hook-1/tok", expiresAt: null };
      }),
    list: (recipient: unknown) =>
      Effect.sync(() => {
        calls.push({ op: "list", recipient });
        return [];
      }),
    delete: (recipient: unknown, id: string) =>
      Effect.sync(() => {
        calls.push({ op: "delete", recipient, id });
        return true;
      }),
  });
  return { calls, webhooks };
};

const followArguments = {
  followerEnvironment: "laptop",
  followerThreadId: "thread-follower",
  environment: "build-server",
  threadId: "thread-target",
};

describe(FOLLOW_TOOL, () => {
  it.effect("follows across environments at the caller's access", () =>
    Effect.gen(function* () {
      const { calls, follows } = recordingFollows();
      yield* callCompanionTool(
        follows,
        caller,
        [laptop, buildServer],
        FOLLOW_TOOL,
        followArguments,
      );
      assert.deepStrictEqual(calls, [
        {
          follower: { environmentId: "env-a", threadId: "thread-follower" },
          target: { environmentId: "env-b", threadId: "thread-target" },
          access: "approval-required",
        },
      ]);
    }),
  );

  it.effect("refuses a thread on an environment the caller does not reach", () =>
    Effect.gen(function* () {
      const { calls, follows } = recordingFollows();
      const error = yield* callCompanionTool(
        follows,
        caller,
        [laptop],
        FOLLOW_TOOL,
        followArguments,
      ).pipe(Effect.flip);
      assert.isTrue(Predicate.isTagged(error, "CompanionInvalidRequestError"));
      assert.deepStrictEqual(calls, []);
    }),
  );
});

describe(UNFOLLOW_TOOL, () => {
  it.effect("unfollows one target thread when environment and threadId are provided", () =>
    Effect.gen(function* () {
      const { unfollowCalls, follows } = recordingFollows();
      yield* callCompanionTool(follows, caller, [laptop, buildServer], UNFOLLOW_TOOL, {
        followerEnvironment: "laptop",
        followerThreadId: "thread-follower",
        environment: "build-server",
        threadId: "thread-target",
      });
      assert.deepStrictEqual(unfollowCalls, [
        {
          follower: { environmentId: "env-a", threadId: "thread-follower" },
          target: { environmentId: "env-b", threadId: "thread-target" },
        },
      ]);
    }),
  );

  it.effect("unfollows all threads only when all: true is explicitly passed", () =>
    Effect.gen(function* () {
      const { unfollowCalls, follows } = recordingFollows();
      yield* callCompanionTool(follows, caller, [laptop, buildServer], UNFOLLOW_TOOL, {
        followerEnvironment: "laptop",
        followerThreadId: "thread-follower",
        all: true,
      });
      assert.deepStrictEqual(unfollowCalls, [
        {
          follower: { environmentId: "env-a", threadId: "thread-follower" },
          target: undefined,
        },
      ]);
    }),
  );

  it.effect(
    "rejects omitted target without all: true, partial target, all: false, and all: true with target",
    () =>
      Effect.gen(function* () {
        const { unfollowCalls, follows } = recordingFollows();
        const badInputs: ReadonlyArray<Record<string, unknown>> = [
          { followerEnvironment: "laptop", followerThreadId: "thread-follower" },
          { followerEnvironment: "laptop", followerThreadId: "thread-follower", all: false },
          {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            environment: "build-server",
          },
          {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            threadId: "thread-target",
          },
          {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            all: true,
            environment: "build-server",
            threadId: "thread-target",
          },
          {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            all: true,
            environment: "build-server",
          },
        ];

        for (const args of badInputs) {
          const error = yield* callCompanionTool(
            follows,
            caller,
            [laptop, buildServer],
            UNFOLLOW_TOOL,
            args,
          ).pipe(Effect.flip);
          assert.isTrue(Predicate.isTagged(error, "CompanionInvalidRequestError"));
        }
        assert.deepStrictEqual(unfollowCalls, []);
      }),
  );

  it.effect("rejects misspelled target keys like targetEnvironment/targetThreadId", () =>
    Effect.gen(function* () {
      const { unfollowCalls, follows } = recordingFollows();
      const error = yield* callCompanionTool(
        follows,
        caller,
        [laptop, buildServer],
        UNFOLLOW_TOOL,
        {
          followerEnvironment: "laptop",
          followerThreadId: "thread-follower",
          targetEnvironment: "build-server",
          targetThreadId: "thread-target",
        },
      ).pipe(Effect.flip);
      assert.isTrue(Predicate.isTagged(error, "CompanionInvalidRequestError"));
      assert.include(error.message, "targetEnvironment");
      assert.deepStrictEqual(unfollowCalls, []);
    }),
  );
});

describe("companion tool strict argument decoding", () => {
  it.effect("rejects unexpected properties across all companion tools", () =>
    Effect.gen(function* () {
      const { calls, yieldCalls, follows } = recordingFollows();
      const { calls: webhookCalls, webhooks } = recordingWebhooks();
      const services = { webhooks, publicOrigin: "https://gw.example" };

      const cases: ReadonlyArray<{
        readonly tool: string;
        readonly args: Record<string, unknown>;
        readonly expectedKey: string;
      }> = [
        {
          tool: FOLLOW_TOOL,
          args: { ...followArguments, targetEnvironment: "build-server" },
          expectedKey: "targetEnvironment",
        },
        {
          tool: YIELD_TOOL,
          args: {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            timeout: 10,
          },
          expectedKey: "timeout",
        },
        {
          tool: WEBHOOK_CREATE_TOOL,
          args: {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            verify: "standard-webhooks",
            secret: "nope",
          },
          expectedKey: "secret",
        },
        {
          tool: WEBHOOK_CREATE_TOOL,
          args: {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            verify: "standard-webhooks",
            batch: { debounceSeconds: 5, extra: 1 },
          },
          expectedKey: "extra",
        },
        {
          tool: WEBHOOK_LIST_TOOL,
          args: {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            limit: 10,
          },
          expectedKey: "limit",
        },
        {
          tool: WEBHOOK_DELETE_TOOL,
          args: {
            followerEnvironment: "laptop",
            followerThreadId: "thread-follower",
            id: "hook-1",
            webhookId: "hook-1",
          },
          expectedKey: "webhookId",
        },
      ];

      for (const testCase of cases) {
        const error = yield* callCompanionTool(
          follows,
          caller,
          [laptop, buildServer],
          testCase.tool,
          testCase.args,
          services,
        ).pipe(Effect.flip);
        assert.isTrue(Predicate.isTagged(error, "CompanionInvalidRequestError"));
        assert.include(error.message, testCase.expectedKey);
      }

      assert.deepStrictEqual(calls, []);
      assert.deepStrictEqual(yieldCalls, []);
      assert.deepStrictEqual(webhookCalls, []);
    }),
  );

  it("advertises additionalProperties: false on every companion tool inputSchema", () => {
    for (const tool of companionTools) {
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    }
  });
});
