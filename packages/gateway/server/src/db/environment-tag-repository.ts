import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import { and, eq, inArray, not } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlError from "effect/sql/SqlError";

import { GatewayDatabase } from "./database.ts";
import { DatabaseError, queryError } from "./errors.ts";
import { environmentTagAssignments, environmentTags } from "./schema.ts";

export interface EnvironmentTagRow {
  readonly name: string;
  readonly access: McpAccess;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnvironmentTagAssignmentRow {
  readonly environmentId: string;
  readonly tag: string;
}

export class EnvironmentTagRepository extends Context.Service<
  EnvironmentTagRepository,
  {
    readonly listTags: Effect.Effect<ReadonlyArray<EnvironmentTagRow>, DatabaseError>;
    readonly listAssignments: Effect.Effect<
      ReadonlyArray<EnvironmentTagAssignmentRow>,
      DatabaseError
    >;
    /**
     * Replaces the environment's tags, creating the tags not seen before at `newTagAccess`.
     */
    readonly setEnvironmentTags: (
      environmentId: string,
      tags: ReadonlyArray<string>,
      newTagAccess: McpAccess,
      timestamp: string,
    ) => Effect.Effect<void, DatabaseError>;
    /** Whether the tag was there to change. */
    readonly setTagAccess: (
      name: string,
      access: McpAccess,
      timestamp: string,
    ) => Effect.Effect<boolean, DatabaseError>;
    /** Removes the tag and takes it off every environment. */
    readonly deleteTag: (name: string) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/environment-tag-repository/EnvironmentTagRepository") {}

const catchQuery = <A, R>(
  effect: Effect.Effect<A, EffectDrizzleQueryError | SqlError.SqlError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      EffectDrizzleQueryError: (error) => queryError("environmentTags", error),
      SqlError: (error) =>
        Effect.fail(
          new DatabaseError({ operation: "environmentTags", reason: "query", cause: error }),
        ),
    }),
  );

export const make = Effect.gen(function* () {
  const { db } = yield* GatewayDatabase;

  const listTags = catchQuery(db.select().from(environmentTags).all());

  const listAssignments = catchQuery(db.select().from(environmentTagAssignments).all());

  const setEnvironmentTags = (
    environmentId: string,
    tags: ReadonlyArray<string>,
    newTagAccess: McpAccess,
    timestamp: string,
  ) =>
    catchQuery(
      db.transaction((tx) =>
        Effect.gen(function* () {
          if (tags.length > 0) {
            yield* tx
              .insert(environmentTags)
              .values(
                tags.map((name) => ({
                  name,
                  access: newTagAccess,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                })),
              )
              .onConflictDoNothing()
              .run();
          }
          yield* tx
            .delete(environmentTagAssignments)
            .where(
              and(
                eq(environmentTagAssignments.environmentId, environmentId),
                not(inArray(environmentTagAssignments.tag, [...tags])),
              ),
            )
            .run();
          if (tags.length > 0) {
            yield* tx
              .insert(environmentTagAssignments)
              .values(tags.map((tag) => ({ environmentId, tag })))
              .onConflictDoNothing()
              .run();
          }
        }),
      ),
    );

  const setTagAccess = (name: string, access: McpAccess, timestamp: string) =>
    catchQuery(
      db
        .update(environmentTags)
        .set({ access, updatedAt: timestamp })
        .where(eq(environmentTags.name, name))
        .run()
        .pipe(Effect.map((result) => result.changes > 0)),
    );

  // Foreign keys may not be enforced, so the assignments go explicitly rather than by cascade.
  const deleteTag = (name: string) =>
    catchQuery(
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx
            .delete(environmentTagAssignments)
            .where(eq(environmentTagAssignments.tag, name))
            .run();
          yield* tx.delete(environmentTags).where(eq(environmentTags.name, name)).run();
        }),
      ),
    );

  return EnvironmentTagRepository.of({
    listTags,
    listAssignments,
    setEnvironmentTags,
    setTagAccess,
    deleteTag,
  });
});

export const layer = Layer.effect(EnvironmentTagRepository, make);
