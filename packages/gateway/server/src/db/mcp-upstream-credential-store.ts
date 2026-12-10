import { McpAccess } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { SqliteBuffer, SqliteNullableBuffer } from "./codecs.ts";
import { type DatabaseError, storeErrors } from "./errors.ts";

const McpUpstreamCredentialRowSchema = Schema.Struct({
  environmentId: Schema.String,
  access: McpAccess,
  tokenEncrypted: SqliteNullableBuffer,
  sessionId: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  lastAttemptAt: Schema.NullOr(Schema.String),
  lastFailure: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type McpUpstreamCredentialRow = typeof McpUpstreamCredentialRowSchema.Type;

export interface SaveMcpUpstreamTokenInput {
  readonly tokenEncrypted: Buffer;
  readonly sessionId: string;
  readonly expiresAt: string;
  readonly attemptedAt: string;
}

export interface RecordMcpUpstreamFailureInput {
  readonly message: string;
  readonly attemptedAt: string;
}

const CredentialKeySchema = Schema.Struct({
  environmentId: Schema.String,
  access: McpAccess,
});

const SaveTokenRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  access: McpAccess,
  tokenEncrypted: SqliteBuffer,
  sessionId: Schema.String,
  expiresAt: Schema.String,
  lastAttemptAt: Schema.String,
  lastFailure: Schema.Null,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const ClearTokenRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  access: McpAccess,
  sessionId: Schema.String,
});

const RecordFailureRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  access: McpAccess,
  lastAttemptAt: Schema.String,
  lastFailure: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export class McpUpstreamCredentialStore extends Context.Service<
  McpUpstreamCredentialStore,
  {
    readonly listCredentials: Effect.Effect<ReadonlyArray<McpUpstreamCredentialRow>, DatabaseError>;
    readonly listEnvironmentCredentials: (
      environmentId: string,
    ) => Effect.Effect<ReadonlyArray<McpUpstreamCredentialRow>, DatabaseError>;
    readonly findCredential: (
      environmentId: string,
      access: McpAccess,
    ) => Effect.Effect<McpUpstreamCredentialRow | undefined, DatabaseError>;
    readonly saveToken: (
      environmentId: string,
      access: McpAccess,
      input: SaveMcpUpstreamTokenInput,
    ) => Effect.Effect<void, DatabaseError>;
    /** Forgets a token the environment no longer accepts, unless it was already replaced. */
    readonly clearToken: (
      environmentId: string,
      access: McpAccess,
      sessionId: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly deleteCredential: (
      environmentId: string,
      access: McpAccess,
    ) => Effect.Effect<void, DatabaseError>;
    readonly recordFailure: (
      environmentId: string,
      access: McpAccess,
      input: RecordMcpUpstreamFailureInput,
    ) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/mcp-upstream-credential-store/McpUpstreamCredentialStore") {}

export const makeMcpUpstreamCredentialStore = Effect.fn("makeMcpUpstreamCredentialStore")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const credentialErrors = storeErrors("mcpCredential");

    const listCredentialsQuery = SqlSchema.findAll({
      Request: Schema.Void,
      Result: McpUpstreamCredentialRowSchema,
      execute: () => sql`SELECT * FROM mcp_upstream_credentials`,
    });

    const listEnvironmentCredentialsQuery = SqlSchema.findAll({
      Request: Schema.String,
      Result: McpUpstreamCredentialRowSchema,
      execute: (environmentId) => sql`
        SELECT * FROM mcp_upstream_credentials
        WHERE environment_id = ${environmentId}
      `,
    });

    const findCredentialQuery = SqlSchema.findOneOption({
      Request: CredentialKeySchema,
      Result: McpUpstreamCredentialRowSchema,
      execute: (key) => sql`
        SELECT * FROM mcp_upstream_credentials
        WHERE environment_id = ${key.environmentId}
          AND access = ${key.access}
        LIMIT 1
      `,
    });

    const saveTokenQuery = SqlSchema.void({
      Request: SaveTokenRequestSchema,
      execute: (row) => sql`
        INSERT INTO mcp_upstream_credentials ${sql.insert(row)}
        ON CONFLICT (environment_id, access) DO UPDATE SET
          token_encrypted = excluded.token_encrypted,
          session_id = excluded.session_id,
          expires_at = excluded.expires_at,
          last_attempt_at = excluded.last_attempt_at,
          last_failure = excluded.last_failure,
          updated_at = excluded.updated_at
      `,
    });

    const clearTokenQuery = SqlSchema.void({
      Request: ClearTokenRequestSchema,
      execute: (req) => sql`
        UPDATE mcp_upstream_credentials
        SET token_encrypted = NULL, session_id = NULL, expires_at = NULL
        WHERE environment_id = ${req.environmentId}
          AND access = ${req.access}
          AND session_id = ${req.sessionId}
      `,
    });

    const deleteCredentialQuery = SqlSchema.void({
      Request: CredentialKeySchema,
      execute: (key) => sql`
        DELETE FROM mcp_upstream_credentials
        WHERE environment_id = ${key.environmentId}
          AND access = ${key.access}
      `,
    });

    // A failure keeps the current token: it stays usable until it expires.
    const recordFailureQuery = SqlSchema.void({
      Request: RecordFailureRequestSchema,
      execute: (row) => sql`
        INSERT INTO mcp_upstream_credentials ${sql.insert(row)}
        ON CONFLICT (environment_id, access) DO UPDATE SET
          last_attempt_at = excluded.last_attempt_at,
          last_failure = excluded.last_failure,
          updated_at = excluded.updated_at
      `,
    });

    const listCredentials = listCredentialsQuery(undefined).pipe(
      Effect.catchTags(credentialErrors),
    );

    const listEnvironmentCredentials = Effect.fn(
      "McpUpstreamCredentialStore.listEnvironmentCredentials",
    )(function* (environmentId: string) {
      return yield* listEnvironmentCredentialsQuery(environmentId).pipe(
        Effect.catchTags(credentialErrors),
      );
    });

    const findCredential = Effect.fn("McpUpstreamCredentialStore.findCredential")(function* (
      environmentId: string,
      access: McpAccess,
    ) {
      const found = yield* findCredentialQuery({ environmentId, access }).pipe(
        Effect.catchTags(credentialErrors),
      );
      return Option.getOrUndefined(found);
    });

    const saveToken = Effect.fn("McpUpstreamCredentialStore.saveToken")(function* (
      environmentId: string,
      access: McpAccess,
      input: SaveMcpUpstreamTokenInput,
    ) {
      yield* saveTokenQuery({
        environmentId,
        access,
        tokenEncrypted: input.tokenEncrypted,
        sessionId: input.sessionId,
        expiresAt: input.expiresAt,
        lastAttemptAt: input.attemptedAt,
        lastFailure: null,
        createdAt: input.attemptedAt,
        updatedAt: input.attemptedAt,
      }).pipe(Effect.catchTags(credentialErrors));
    });

    const clearToken = Effect.fn("McpUpstreamCredentialStore.clearToken")(function* (
      environmentId: string,
      access: McpAccess,
      sessionId: string,
    ) {
      yield* clearTokenQuery({ environmentId, access, sessionId }).pipe(
        Effect.catchTags(credentialErrors),
      );
    });

    const deleteCredential = Effect.fn("McpUpstreamCredentialStore.deleteCredential")(function* (
      environmentId: string,
      access: McpAccess,
    ) {
      yield* deleteCredentialQuery({ environmentId, access }).pipe(
        Effect.catchTags(credentialErrors),
      );
    });

    const recordFailure = Effect.fn("McpUpstreamCredentialStore.recordFailure")(function* (
      environmentId: string,
      access: McpAccess,
      input: RecordMcpUpstreamFailureInput,
    ) {
      yield* recordFailureQuery({
        environmentId,
        access,
        lastAttemptAt: input.attemptedAt,
        lastFailure: input.message,
        createdAt: input.attemptedAt,
        updatedAt: input.attemptedAt,
      }).pipe(Effect.catchTags(credentialErrors));
    });

    return McpUpstreamCredentialStore.of({
      listCredentials,
      listEnvironmentCredentials,
      findCredential,
      saveToken,
      clearToken,
      deleteCredential,
      recordFailure,
    });
  },
);

export const McpUpstreamCredentialStoreLive = Layer.effect(
  McpUpstreamCredentialStore,
  makeMcpUpstreamCredentialStore(),
);
