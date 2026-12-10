import { McpAccess } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PeerLinkStatus } from "./codecs.ts";
import { type DatabaseError, storeErrors } from "./errors.ts";

const EnvironmentPeerLinkPairRowSchema = Schema.Struct({
  sourceEnvironmentId: Schema.String,
  targetEnvironmentId: Schema.String,
  access: McpAccess,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type EnvironmentPeerLinkPairRow = typeof EnvironmentPeerLinkPairRowSchema.Type;

const EnvironmentPeerLinkStateRowSchema = Schema.Struct({
  sourceEnvironmentId: Schema.String,
  targetEnvironmentId: Schema.String,
  access: Schema.NullOr(McpAccess),
  linkedUrl: Schema.NullOr(Schema.String),
  linkedAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  peerStatus: Schema.NullOr(PeerLinkStatus),
  lastAttemptAt: Schema.NullOr(Schema.String),
  lastFailure: Schema.NullOr(Schema.String),
});
export type EnvironmentPeerLinkStateRow = typeof EnvironmentPeerLinkStateRowSchema.Type;

const PeerLinkKeySchema = Schema.Struct({
  sourceEnvironmentId: Schema.String,
  targetEnvironmentId: Schema.String,
});

export class EnvironmentPeerLinkStore extends Context.Service<
  EnvironmentPeerLinkStore,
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
>()("@t3code-gateway/server/db/environment-peer-link-store/EnvironmentPeerLinkStore") {}

export const makeEnvironmentPeerLinkStore = Effect.fn("makeEnvironmentPeerLinkStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const peerLinkErrors = storeErrors("environmentPeerLinks");

  const listPairsQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: EnvironmentPeerLinkPairRowSchema,
    execute: () => sql`
      SELECT source_environment_id, target_environment_id, access, created_at, updated_at
      FROM environment_peer_link_pairs
    `,
  });

  const savePairQuery = SqlSchema.void({
    Request: EnvironmentPeerLinkPairRowSchema,
    execute: (row) => sql`
      INSERT INTO environment_peer_link_pairs ${sql.insert(row)}
      ON CONFLICT (source_environment_id, target_environment_id) DO UPDATE SET
        access = excluded.access,
        updated_at = excluded.updated_at
    `,
  });

  const deletePairQuery = SqlSchema.void({
    Request: PeerLinkKeySchema,
    execute: (key) => sql`
      DELETE FROM environment_peer_link_pairs
      WHERE source_environment_id = ${key.sourceEnvironmentId}
        AND target_environment_id = ${key.targetEnvironmentId}
    `,
  });

  const listStatesQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: EnvironmentPeerLinkStateRowSchema,
    execute: () => sql`
      SELECT
        source_environment_id,
        target_environment_id,
        access,
        linked_url,
        linked_at,
        expires_at,
        peer_status,
        last_attempt_at,
        last_failure
      FROM environment_peer_link_states
    `,
  });

  const saveStateQuery = SqlSchema.void({
    Request: EnvironmentPeerLinkStateRowSchema,
    execute: (row) => sql`
      INSERT INTO environment_peer_link_states ${sql.insert(row)}
      ON CONFLICT (source_environment_id, target_environment_id) DO UPDATE SET
        access = excluded.access,
        linked_url = excluded.linked_url,
        linked_at = excluded.linked_at,
        expires_at = excluded.expires_at,
        peer_status = excluded.peer_status,
        last_attempt_at = excluded.last_attempt_at,
        last_failure = excluded.last_failure
    `,
  });

  const deleteStateQuery = SqlSchema.void({
    Request: PeerLinkKeySchema,
    execute: (key) => sql`
      DELETE FROM environment_peer_link_states
      WHERE source_environment_id = ${key.sourceEnvironmentId}
        AND target_environment_id = ${key.targetEnvironmentId}
    `,
  });

  const listPairs = listPairsQuery(undefined).pipe(Effect.catchTags(peerLinkErrors));

  const savePair = Effect.fn("EnvironmentPeerLinkStore.savePair")(function* (
    row: EnvironmentPeerLinkPairRow,
  ) {
    yield* savePairQuery(row).pipe(Effect.catchTags(peerLinkErrors));
  });

  const deletePair = Effect.fn("EnvironmentPeerLinkStore.deletePair")(function* (
    sourceEnvironmentId: string,
    targetEnvironmentId: string,
  ) {
    yield* deletePairQuery({ sourceEnvironmentId, targetEnvironmentId }).pipe(
      Effect.catchTags(peerLinkErrors),
    );
  });

  const listStates = listStatesQuery(undefined).pipe(Effect.catchTags(peerLinkErrors));

  const saveState = Effect.fn("EnvironmentPeerLinkStore.saveState")(function* (
    row: EnvironmentPeerLinkStateRow,
  ) {
    yield* saveStateQuery(row).pipe(Effect.catchTags(peerLinkErrors));
  });

  const deleteState = Effect.fn("EnvironmentPeerLinkStore.deleteState")(function* (
    sourceEnvironmentId: string,
    targetEnvironmentId: string,
  ) {
    yield* deleteStateQuery({ sourceEnvironmentId, targetEnvironmentId }).pipe(
      Effect.catchTags(peerLinkErrors),
    );
  });

  return EnvironmentPeerLinkStore.of({
    listPairs,
    savePair,
    deletePair,
    listStates,
    saveState,
    deleteState,
  });
});

export const EnvironmentPeerLinkStoreLive = Layer.effect(
  EnvironmentPeerLinkStore,
  makeEnvironmentPeerLinkStore(),
);
