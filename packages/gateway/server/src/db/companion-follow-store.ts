import { McpAccess } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { Follow } from "../companion/follow.ts";
import { InboxWakeMode } from "../companion/schema.ts";
import { type DatabaseError, storeErrors } from "./errors.ts";

const CompanionFollowRowSchema = Schema.Struct({
  followerEnvironmentId: Schema.String,
  followerThreadId: Schema.String,
  targetEnvironmentId: Schema.String,
  targetThreadId: Schema.String,
  access: McpAccess,
  wakeMode: InboxWakeMode,
  followedAt: Schema.String,
  lastRunId: Schema.NullOr(Schema.String),
  lastRequestId: Schema.NullOr(Schema.String),
});
type CompanionFollowRow = typeof CompanionFollowRowSchema.Type;

const CompanionFollowKeySchema = Schema.Struct({
  followerEnvironmentId: Schema.String,
  followerThreadId: Schema.String,
  targetEnvironmentId: Schema.String,
  targetThreadId: Schema.String,
});

const toFollow = (row: CompanionFollowRow): Follow => ({
  follower: { environmentId: row.followerEnvironmentId, threadId: row.followerThreadId },
  target: { environmentId: row.targetEnvironmentId, threadId: row.targetThreadId },
  access: row.access,
  wakeMode: row.wakeMode,
  followedAt: row.followedAt,
  lastRunId: row.lastRunId,
  lastRequestId: row.lastRequestId,
});

export class CompanionFollowStore extends Context.Service<
  CompanionFollowStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<Follow>, DatabaseError>;
    /** Stores a follow, or the follow's new state when it is already stored. */
    readonly save: (follow: Follow) => Effect.Effect<void, DatabaseError>;
    readonly remove: (
      follow: Pick<Follow, "follower" | "target">,
    ) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/companion-follow-store/CompanionFollowStore") {}

export const makeCompanionFollowStore = Effect.fn("makeCompanionFollowStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const followErrors = storeErrors("companionFollows");

  const listQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: CompanionFollowRowSchema,
    execute: () => sql`
      SELECT
        follower_environment_id,
        follower_thread_id,
        target_environment_id,
        target_thread_id,
        access,
        wake_mode,
        followed_at,
        last_run_id,
        last_request_id
      FROM companion_follows
    `,
  });

  const saveQuery = SqlSchema.void({
    Request: CompanionFollowRowSchema,
    execute: (row) => sql`
      INSERT INTO companion_follows ${sql.insert(row)}
      ON CONFLICT (
        follower_environment_id,
        follower_thread_id,
        target_environment_id,
        target_thread_id
      ) DO UPDATE SET
        access = excluded.access,
        wake_mode = excluded.wake_mode,
        last_run_id = excluded.last_run_id,
        last_request_id = excluded.last_request_id
    `,
  });

  const removeQuery = SqlSchema.void({
    Request: CompanionFollowKeySchema,
    execute: (key) => sql`
      DELETE FROM companion_follows
      WHERE follower_environment_id = ${key.followerEnvironmentId}
        AND follower_thread_id = ${key.followerThreadId}
        AND target_environment_id = ${key.targetEnvironmentId}
        AND target_thread_id = ${key.targetThreadId}
    `,
  });

  const list = listQuery(undefined).pipe(
    Effect.map((rows) => rows.map(toFollow)),
    Effect.catchTags(followErrors),
  );

  const save = Effect.fn("CompanionFollowStore.save")(function* (follow: Follow) {
    yield* saveQuery({
      followerEnvironmentId: follow.follower.environmentId,
      followerThreadId: follow.follower.threadId,
      targetEnvironmentId: follow.target.environmentId,
      targetThreadId: follow.target.threadId,
      access: follow.access,
      wakeMode: follow.wakeMode,
      followedAt: follow.followedAt,
      lastRunId: follow.lastRunId,
      lastRequestId: follow.lastRequestId,
    }).pipe(Effect.catchTags(followErrors));
  });

  const remove = Effect.fn("CompanionFollowStore.remove")(function* (
    follow: Pick<Follow, "follower" | "target">,
  ) {
    yield* removeQuery({
      followerEnvironmentId: follow.follower.environmentId,
      followerThreadId: follow.follower.threadId,
      targetEnvironmentId: follow.target.environmentId,
      targetThreadId: follow.target.threadId,
    }).pipe(Effect.catchTags(followErrors));
  });

  return CompanionFollowStore.of({ list, save, remove });
});

export const CompanionFollowStoreLive = Layer.effect(
  CompanionFollowStore,
  makeCompanionFollowStore(),
);
