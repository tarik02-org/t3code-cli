import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import type { EnvironmentRow } from "../db/environment-repository.ts";
import type { McpCaller } from "../mcp/grants.ts";
import type { CompanionFollows } from "./follows.ts";
import { callCompanionTool, FOLLOW_TOOL } from "./tools.ts";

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
  const follows = fromPartial<CompanionFollows["Service"]>({
    follow: (input: unknown) =>
      Effect.sync(() => {
        calls.push(input);
        return { link: "link", state: "busy" as const, current: null };
      }),
  });
  return { calls, follows };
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
