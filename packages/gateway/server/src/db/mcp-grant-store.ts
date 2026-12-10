import { McpAccess, McpGrantKind } from "@t3code-gateway/contracts/schemas";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { McpTokenKind } from "./codecs.ts";
import { type DatabaseError, storeErrors } from "./errors.ts";

const McpGrantRowSchema = Schema.Struct({
  grantId: Schema.String,
  kind: McpGrantKind,
  label: Schema.String,
  access: McpAccess,
  environmentIdsJson: Schema.NullOr(Schema.String),
  clientId: Schema.NullOr(Schema.String),
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
});
export type McpGrantRow = typeof McpGrantRowSchema.Type;
export type CreateMcpGrantInput = McpGrantRow;

const CreateMcpTokenInputSchema = Schema.Struct({
  tokenHash: Schema.String,
  grantId: Schema.String,
  kind: McpTokenKind,
  expiresAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type CreateMcpTokenInput = typeof CreateMcpTokenInputSchema.Type;

const GrantIdRowSchema = Schema.Struct({
  grantId: Schema.String,
});

const FindGrantByTokenRequestSchema = Schema.Struct({
  tokenHash: Schema.String,
  kind: McpTokenKind,
  now: Schema.String,
});

const TouchGrantRequestSchema = Schema.Struct({
  grantId: Schema.String,
  usedAt: Schema.String,
});

export class McpGrantStore extends Context.Service<
  McpGrantStore,
  {
    readonly listGrants: Effect.Effect<ReadonlyArray<McpGrantRow>, DatabaseError>;
    readonly findGrant: (grantId: string) => Effect.Effect<McpGrantRow | undefined, DatabaseError>;
    readonly createGrant: (
      grant: CreateMcpGrantInput,
      tokens: ReadonlyArray<CreateMcpTokenInput>,
    ) => Effect.Effect<void, DatabaseError>;
    /** The grant a refresh token belongs to, when neither has expired. */
    readonly findGrantByRefreshTokenHash: (
      tokenHash: string,
      now: string,
    ) => Effect.Effect<McpGrantRow | undefined, DatabaseError>;
    readonly addToken: (token: CreateMcpTokenInput) => Effect.Effect<void, DatabaseError>;
    readonly deleteToken: (tokenHash: string) => Effect.Effect<void, DatabaseError>;
    readonly deleteGrant: (grantId: string) => Effect.Effect<boolean, DatabaseError>;
    /** The grant an access token hash belongs to, when neither has expired. */
    readonly findGrantByTokenHash: (
      tokenHash: string,
      now: string,
    ) => Effect.Effect<McpGrantRow | undefined, DatabaseError>;
    readonly touchGrant: (grantId: string, usedAt: string) => Effect.Effect<void, DatabaseError>;
    readonly deleteExpired: (now: string) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/mcp-grant-store/McpGrantStore") {}

export const makeMcpGrantStore = Effect.fn("makeMcpGrantStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const grantErrors = storeErrors("mcpGrant");

  const listGrantsQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: McpGrantRowSchema,
    execute: () => sql`SELECT * FROM mcp_grants`,
  });

  const findGrantQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: McpGrantRowSchema,
    execute: (grantId) => sql`
      SELECT * FROM mcp_grants
      WHERE grant_id = ${grantId}
      LIMIT 1
    `,
  });

  const insertGrantQuery = SqlSchema.void({
    Request: McpGrantRowSchema,
    execute: (grant) => sql`INSERT INTO mcp_grants ${sql.insert(grant)}`,
  });

  const insertTokensQuery = SqlSchema.void({
    Request: Schema.NonEmptyArray(CreateMcpTokenInputSchema),
    execute: (tokens) => sql`INSERT INTO mcp_tokens ${sql.insert(tokens)}`,
  });

  const findGrantByTokenQuery = SqlSchema.findOneOption({
    Request: FindGrantByTokenRequestSchema,
    Result: McpGrantRowSchema,
    execute: (req) => sql`
      SELECT
        g.grant_id,
        g.kind,
        g.label,
        g.access,
        g.environment_ids_json,
        g.client_id,
        g.created_by_user_id,
        g.created_at,
        g.last_used_at,
        g.expires_at
      FROM mcp_tokens t
      INNER JOIN mcp_grants g ON g.grant_id = t.grant_id
      WHERE t.token_hash = ${req.tokenHash}
        AND t.kind = ${req.kind}
        AND (t.expires_at IS NULL OR t.expires_at > ${req.now})
        AND (g.expires_at IS NULL OR g.expires_at > ${req.now})
      LIMIT 1
    `,
  });

  const insertTokenQuery = SqlSchema.void({
    Request: CreateMcpTokenInputSchema,
    execute: (token) => sql`INSERT INTO mcp_tokens ${sql.insert(token)}`,
  });

  const deleteTokenQuery = SqlSchema.void({
    Request: Schema.String,
    execute: (tokenHash) => sql`DELETE FROM mcp_tokens WHERE token_hash = ${tokenHash}`,
  });

  const deleteGrantQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: GrantIdRowSchema,
    execute: (grantId) => sql`
      DELETE FROM mcp_grants
      WHERE grant_id = ${grantId}
      RETURNING grant_id
    `,
  });

  const touchGrantQuery = SqlSchema.void({
    Request: TouchGrantRequestSchema,
    execute: (req) => sql`
      UPDATE mcp_grants
      SET last_used_at = ${req.usedAt}
      WHERE grant_id = ${req.grantId}
    `,
  });

  const deleteExpiredTokensQuery = SqlSchema.void({
    Request: Schema.String,
    execute: (now) => sql`DELETE FROM mcp_tokens WHERE expires_at <= ${now}`,
  });

  const deleteExpiredGrantsQuery = SqlSchema.void({
    Request: Schema.String,
    execute: (now) => sql`DELETE FROM mcp_grants WHERE expires_at <= ${now}`,
  });

  const deleteOrphanGrantsQuery = SqlSchema.void({
    Request: Schema.Void,
    execute: () => sql`
      DELETE FROM mcp_grants
      WHERE NOT EXISTS (
        SELECT 1 FROM mcp_tokens WHERE mcp_tokens.grant_id = mcp_grants.grant_id
      )
    `,
  });

  const listGrants = listGrantsQuery(undefined).pipe(Effect.catchTags(grantErrors));

  const findGrant = Effect.fn("McpGrantStore.findGrant")(function* (grantId: string) {
    const found = yield* findGrantQuery(grantId).pipe(Effect.catchTags(grantErrors));
    return Option.getOrUndefined(found);
  });

  const createGrant = Effect.fn("McpGrantStore.createGrant")(function* (
    grant: CreateMcpGrantInput,
    tokens: ReadonlyArray<CreateMcpTokenInput>,
  ) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* insertGrantQuery(grant);
          if (Arr.isReadonlyArrayNonEmpty(tokens)) {
            yield* insertTokensQuery(tokens);
          }
        }),
      )
      .pipe(Effect.catchTags(grantErrors));
  });

  const findGrantByRefreshTokenHash = Effect.fn("McpGrantStore.findGrantByRefreshTokenHash")(
    function* (tokenHash: string, now: string) {
      const found = yield* findGrantByTokenQuery({
        tokenHash,
        kind: "refresh",
        now,
      }).pipe(Effect.catchTags(grantErrors));
      return Option.getOrUndefined(found);
    },
  );

  const addToken = Effect.fn("McpGrantStore.addToken")(function* (token: CreateMcpTokenInput) {
    yield* insertTokenQuery(token).pipe(Effect.catchTags(grantErrors));
  });

  const deleteToken = Effect.fn("McpGrantStore.deleteToken")(function* (tokenHash: string) {
    yield* deleteTokenQuery(tokenHash).pipe(Effect.catchTags(grantErrors));
  });

  const deleteGrant = Effect.fn("McpGrantStore.deleteGrant")(function* (grantId: string) {
    const deleted = yield* deleteGrantQuery(grantId).pipe(Effect.catchTags(grantErrors));
    return Option.isSome(deleted);
  });

  const findGrantByTokenHash = Effect.fn("McpGrantStore.findGrantByTokenHash")(function* (
    tokenHash: string,
    now: string,
  ) {
    const found = yield* findGrantByTokenQuery({
      tokenHash,
      kind: "access",
      now,
    }).pipe(Effect.catchTags(grantErrors));
    return Option.getOrUndefined(found);
  });

  const touchGrant = Effect.fn("McpGrantStore.touchGrant")(function* (
    grantId: string,
    usedAt: string,
  ) {
    yield* touchGrantQuery({ grantId, usedAt }).pipe(Effect.catchTags(grantErrors));
  });

  const deleteExpired = Effect.fn("McpGrantStore.deleteExpired")(function* (now: string) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* deleteExpiredTokensQuery(now);
          yield* deleteExpiredGrantsQuery(now);
          // A grant without tokens (lapsed refresh token, or revoked through /oauth/revoke) can never be used again.
          yield* deleteOrphanGrantsQuery(undefined);
        }),
      )
      .pipe(Effect.catchTags(grantErrors));
  });

  return McpGrantStore.of({
    listGrants,
    findGrant,
    createGrant,
    findGrantByRefreshTokenHash,
    addToken,
    deleteToken,
    deleteGrant,
    findGrantByTokenHash,
    touchGrant,
    deleteExpired,
  });
});

export const McpGrantStoreLive = Layer.effect(McpGrantStore, makeMcpGrantStore());
