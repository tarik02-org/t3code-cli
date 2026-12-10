import { and, eq } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { Follow } from "../companion/follow.ts";
import { GatewayDatabase } from "./database.ts";
import { DatabaseError, queryError } from "./errors.ts";
import { companionFollows } from "./schema.ts";

type Row = typeof companionFollows.$inferSelect;

const toFollow = (row: Row): Follow => ({
  follower: { environmentId: row.followerEnvironmentId, threadId: row.followerThreadId },
  target: { environmentId: row.targetEnvironmentId, threadId: row.targetThreadId },
  access: row.access,
  wakeMode: row.wakeMode,
  followedAt: row.followedAt,
  lastRunId: row.lastRunId,
  lastRequestId: row.lastRequestId,
});

const matches = (follow: Pick<Follow, "follower" | "target">) =>
  and(
    eq(companionFollows.followerEnvironmentId, follow.follower.environmentId),
    eq(companionFollows.followerThreadId, follow.follower.threadId),
    eq(companionFollows.targetEnvironmentId, follow.target.environmentId),
    eq(companionFollows.targetThreadId, follow.target.threadId),
  );

const catchQuery = <A>(effect: Effect.Effect<A, EffectDrizzleQueryError>) =>
  effect.pipe(
    Effect.catchTags({
      EffectDrizzleQueryError: (error) => queryError("companionFollows", error),
    }),
  );

export class CompanionFollowRepository extends Context.Service<
  CompanionFollowRepository,
  {
    readonly list: Effect.Effect<ReadonlyArray<Follow>, DatabaseError>;
    /** Stores a follow, or the follow's new state when it is already stored. */
    readonly save: (follow: Follow) => Effect.Effect<void, DatabaseError>;
    readonly remove: (
      follow: Pick<Follow, "follower" | "target">,
    ) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/companion-follow-repository/CompanionFollowRepository") {}

export const make = Effect.gen(function* () {
  const { db } = yield* GatewayDatabase;

  const list = catchQuery(
    db
      .select()
      .from(companionFollows)
      .all()
      .pipe(Effect.map((rows) => rows.map(toFollow))),
  );

  const save = (follow: Follow) =>
    catchQuery(
      db
        .insert(companionFollows)
        .values({
          followerEnvironmentId: follow.follower.environmentId,
          followerThreadId: follow.follower.threadId,
          targetEnvironmentId: follow.target.environmentId,
          targetThreadId: follow.target.threadId,
          access: follow.access,
          wakeMode: follow.wakeMode,
          followedAt: follow.followedAt,
          lastRunId: follow.lastRunId,
          lastRequestId: follow.lastRequestId,
        })
        .onConflictDoUpdate({
          target: [
            companionFollows.followerEnvironmentId,
            companionFollows.followerThreadId,
            companionFollows.targetEnvironmentId,
            companionFollows.targetThreadId,
          ],
          set: {
            access: follow.access,
            wakeMode: follow.wakeMode,
            lastRunId: follow.lastRunId,
            lastRequestId: follow.lastRequestId,
          },
        })
        .run()
        .pipe(Effect.asVoid),
    );

  const remove = (follow: Pick<Follow, "follower" | "target">) =>
    catchQuery(db.delete(companionFollows).where(matches(follow)).run().pipe(Effect.asVoid));

  return CompanionFollowRepository.of({ list, save, remove });
});

export const layer = Layer.effect(CompanionFollowRepository, make);
