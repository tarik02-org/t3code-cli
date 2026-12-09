import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import { and, eq } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { GatewayDatabase } from "./database.ts";
import { DatabaseError, queryError } from "./errors.ts";
import { environmentPeerLinkPairs, environmentPeerLinkStates } from "./schema.ts";

/** A pair set by hand; `access` null keeps it from linking whatever tags the two share. */
export interface EnvironmentPeerLinkPairRow {
  readonly sourceEnvironmentId: string;
  readonly targetEnvironmentId: string;
  readonly access: McpAccess | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnvironmentPeerLinkStateRow {
  readonly sourceEnvironmentId: string;
  readonly targetEnvironmentId: string;
  readonly access: McpAccess | null;
  readonly linkedUrl: string | null;
  readonly linkedAt: string | null;
  readonly expiresAt: string | null;
  readonly peerStatus: "reachable" | "unreachable" | "expired" | null;
  readonly lastAttemptAt: string | null;
  readonly lastFailure: string | null;
}

export class EnvironmentPeerLinkRepository extends Context.Service<
  EnvironmentPeerLinkRepository,
  {
    readonly listPairs: Effect.Effect<ReadonlyArray<EnvironmentPeerLinkPairRow>, DatabaseError>;
    readonly savePair: (row: EnvironmentPeerLinkPairRow) => Effect.Effect<void, DatabaseError>;
    readonly deletePair: (
      sourceEnvironmentId: string,
      targetEnvironmentId: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly listStates: Effect.Effect<ReadonlyArray<EnvironmentPeerLinkStateRow>, DatabaseError>;
    readonly saveState: (row: EnvironmentPeerLinkStateRow) => Effect.Effect<void, DatabaseError>;
    readonly deleteState: (
      sourceEnvironmentId: string,
      targetEnvironmentId: string,
    ) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/environment-peer-link-repository/EnvironmentPeerLinkRepository") {}

const peerLinkErrors = {
  EffectDrizzleQueryError: (error: Parameters<typeof queryError>[1]) =>
    queryError("environmentPeerLinks", error),
};

export const make = Effect.gen(function* () {
  const { db } = yield* GatewayDatabase;

  const listPairs = db
    .select()
    .from(environmentPeerLinkPairs)
    .all()
    .pipe(Effect.catchTags(peerLinkErrors));

  const savePair = (row: EnvironmentPeerLinkPairRow) =>
    db
      .insert(environmentPeerLinkPairs)
      .values(row)
      .onConflictDoUpdate({
        target: [
          environmentPeerLinkPairs.sourceEnvironmentId,
          environmentPeerLinkPairs.targetEnvironmentId,
        ],
        set: { access: row.access, updatedAt: row.updatedAt },
      })
      .run()
      .pipe(Effect.asVoid, Effect.catchTags(peerLinkErrors));

  const deletePair = (sourceEnvironmentId: string, targetEnvironmentId: string) =>
    db
      .delete(environmentPeerLinkPairs)
      .where(
        and(
          eq(environmentPeerLinkPairs.sourceEnvironmentId, sourceEnvironmentId),
          eq(environmentPeerLinkPairs.targetEnvironmentId, targetEnvironmentId),
        ),
      )
      .run()
      .pipe(Effect.asVoid, Effect.catchTags(peerLinkErrors));

  const listStates = db
    .select()
    .from(environmentPeerLinkStates)
    .all()
    .pipe(Effect.catchTags(peerLinkErrors));

  const saveState = (row: EnvironmentPeerLinkStateRow) => {
    const { sourceEnvironmentId: _source, targetEnvironmentId: _target, ...fields } = row;
    return db
      .insert(environmentPeerLinkStates)
      .values(row)
      .onConflictDoUpdate({
        target: [
          environmentPeerLinkStates.sourceEnvironmentId,
          environmentPeerLinkStates.targetEnvironmentId,
        ],
        set: fields,
      })
      .run()
      .pipe(Effect.asVoid, Effect.catchTags(peerLinkErrors));
  };

  const deleteState = (sourceEnvironmentId: string, targetEnvironmentId: string) =>
    db
      .delete(environmentPeerLinkStates)
      .where(
        and(
          eq(environmentPeerLinkStates.sourceEnvironmentId, sourceEnvironmentId),
          eq(environmentPeerLinkStates.targetEnvironmentId, targetEnvironmentId),
        ),
      )
      .run()
      .pipe(Effect.asVoid, Effect.catchTags(peerLinkErrors));

  return EnvironmentPeerLinkRepository.of({
    listPairs,
    savePair,
    deletePair,
    listStates,
    saveState,
    deleteState,
  });
});

export const layer = Layer.effect(EnvironmentPeerLinkRepository, make);
