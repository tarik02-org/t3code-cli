import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { SqliteBoolean, SqliteBuffer } from "./codecs.ts";
import { type DatabaseError, storeErrors } from "./errors.ts";

const EnvironmentRowSchema = Schema.Struct({
  environmentId: Schema.String,
  slug: Schema.String,
  label: Schema.String,
  enabled: SqliteBoolean,
  mcpEnabled: SqliteBoolean,
  endpoint: Schema.String,
  descriptorJson: Schema.NullOr(Schema.String),
  browserTokenScopesJson: Schema.String,
  adminTokenEncrypted: SqliteBuffer,
  adminTokenExpiresAt: Schema.NullOr(Schema.String),
  adminTokenLastCheckedAt: Schema.NullOr(Schema.String),
  adminTokenFailureJson: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type EnvironmentRow = typeof EnvironmentRowSchema.Type;

const CreateEnvironmentInputSchema = Schema.Struct({
  environmentId: Schema.String,
  slug: Schema.String,
  label: Schema.String,
  enabled: SqliteBoolean,
  mcpEnabled: SqliteBoolean,
  endpoint: Schema.String,
  descriptorJson: Schema.String,
  browserTokenScopesJson: Schema.String,
  adminTokenEncrypted: SqliteBuffer,
  adminTokenExpiresAt: Schema.NullOr(Schema.String),
  adminTokenLastCheckedAt: Schema.NullOr(Schema.String),
  adminTokenFailureJson: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type CreateEnvironmentInput = typeof CreateEnvironmentInputSchema.Type;

const EnvironmentIdRowSchema = Schema.Struct({
  environmentId: Schema.String,
});

interface UpdateEnvironmentFields {
  readonly slug: string;
  readonly label: string;
  readonly endpoint: string;
  readonly descriptorJson: string;
  readonly browserTokenScopesJson: string;
  readonly enabled: boolean;
  readonly mcpEnabled: boolean;
  readonly updatedAt: string;
}

export type UpdateEnvironmentInput =
  | (UpdateEnvironmentFields & { readonly _tag: "KeepAdminToken" })
  | (UpdateEnvironmentFields & {
      readonly _tag: "ReplaceAdminToken";
      readonly currentTokenEncrypted: Buffer;
      readonly adminTokenEncrypted: Buffer;
      readonly adminTokenExpiresAt: string | null;
      readonly adminTokenLastCheckedAt: string | null;
      readonly adminTokenFailureJson: string | null;
    });

export interface UpdateEnvironmentAdminTokenStateInput {
  readonly currentTokenEncrypted: Buffer;
  readonly expiresAt: string | null;
  readonly lastCheckedAt: string;
  readonly failureJson: string | null;
}

export interface ReplaceEnvironmentAdminTokenInput extends UpdateEnvironmentAdminTokenStateInput {
  readonly nextTokenEncrypted: Buffer;
}

const KeepAdminTokenUpdateRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  fields: Schema.Struct({
    slug: Schema.String,
    label: Schema.String,
    endpoint: Schema.String,
    descriptorJson: Schema.String,
    browserTokenScopesJson: Schema.String,
    enabled: SqliteBoolean,
    mcpEnabled: SqliteBoolean,
    updatedAt: Schema.String,
  }),
});

const ReplaceAdminTokenUpdateRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  currentTokenEncrypted: SqliteBuffer,
  fields: Schema.Struct({
    slug: Schema.String,
    label: Schema.String,
    endpoint: Schema.String,
    descriptorJson: Schema.String,
    browserTokenScopesJson: Schema.String,
    adminTokenEncrypted: SqliteBuffer,
    adminTokenExpiresAt: Schema.NullOr(Schema.String),
    adminTokenLastCheckedAt: Schema.NullOr(Schema.String),
    adminTokenFailureJson: Schema.NullOr(Schema.String),
    enabled: SqliteBoolean,
    mcpEnabled: SqliteBoolean,
    updatedAt: Schema.String,
  }),
});

const UpdateAdminTokenStateRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  currentTokenEncrypted: SqliteBuffer,
  fields: Schema.Struct({
    adminTokenExpiresAt: Schema.NullOr(Schema.String),
    adminTokenLastCheckedAt: Schema.String,
    adminTokenFailureJson: Schema.NullOr(Schema.String),
  }),
});

const ReplaceAdminTokenRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  currentTokenEncrypted: SqliteBuffer,
  fields: Schema.Struct({
    adminTokenEncrypted: SqliteBuffer,
    adminTokenExpiresAt: Schema.NullOr(Schema.String),
    adminTokenLastCheckedAt: Schema.String,
    adminTokenFailureJson: Schema.NullOr(Schema.String),
  }),
});

const FindConflictingRequestSchema = Schema.Struct({
  environmentId: Schema.String,
  excludeEnvironmentId: Schema.UndefinedOr(Schema.String),
});

export class EnvironmentStore extends Context.Service<
  EnvironmentStore,
  {
    readonly listEnvironments: Effect.Effect<ReadonlyArray<EnvironmentRow>, DatabaseError>;
    readonly findEnvironment: (
      environmentId: string,
    ) => Effect.Effect<EnvironmentRow | undefined, DatabaseError>;
    readonly createEnvironment: (
      input: CreateEnvironmentInput,
    ) => Effect.Effect<void, DatabaseError>;
    readonly updateEnvironment: (
      environmentId: string,
      input: UpdateEnvironmentInput,
    ) => Effect.Effect<boolean, DatabaseError>;
    readonly updateEnvironmentAdminTokenState: (
      environmentId: string,
      input: UpdateEnvironmentAdminTokenStateInput,
    ) => Effect.Effect<boolean, DatabaseError>;
    readonly replaceEnvironmentAdminToken: (
      environmentId: string,
      input: ReplaceEnvironmentAdminTokenInput,
    ) => Effect.Effect<boolean, DatabaseError>;
    readonly deleteEnvironment: (environmentId: string) => Effect.Effect<void, DatabaseError>;
    readonly findEnvironmentIdBySlug: (
      slug: string,
    ) => Effect.Effect<string | undefined, DatabaseError>;
    readonly findConflictingEnvironmentId: (
      environmentId: string,
      excludeEnvironmentId: string | undefined,
    ) => Effect.Effect<string | undefined, DatabaseError>;
  }
>()("@t3code-gateway/server/db/environment-store/EnvironmentStore") {}

export const makeEnvironmentStore = Effect.fn("makeEnvironmentStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listEnvironmentsQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: EnvironmentRowSchema,
    execute: () => sql`SELECT * FROM environments`,
  });

  const findEnvironmentQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: EnvironmentRowSchema,
    execute: (environmentId) => sql`
      SELECT * FROM environments
      WHERE environment_id = ${environmentId}
      LIMIT 1
    `,
  });

  const createEnvironmentQuery = SqlSchema.void({
    Request: CreateEnvironmentInputSchema,
    execute: (input) => sql`INSERT INTO environments ${sql.insert(input)}`,
  });

  const updateKeepTokenQuery = SqlSchema.findOneOption({
    Request: KeepAdminTokenUpdateRequestSchema,
    Result: EnvironmentIdRowSchema,
    execute: (req) => sql`
      UPDATE environments
      SET ${sql.update(req.fields)}
      WHERE environment_id = ${req.environmentId}
      RETURNING environment_id
    `,
  });

  const updateReplaceTokenQuery = SqlSchema.findOneOption({
    Request: ReplaceAdminTokenUpdateRequestSchema,
    Result: EnvironmentIdRowSchema,
    execute: (req) => sql`
      UPDATE environments
      SET ${sql.update(req.fields)}
      WHERE environment_id = ${req.environmentId}
        AND admin_token_encrypted = ${req.currentTokenEncrypted}
      RETURNING environment_id
    `,
  });

  const updateAdminTokenStateQuery = SqlSchema.findOneOption({
    Request: UpdateAdminTokenStateRequestSchema,
    Result: EnvironmentIdRowSchema,
    execute: (req) => sql`
      UPDATE environments
      SET ${sql.update(req.fields)}
      WHERE environment_id = ${req.environmentId}
        AND admin_token_encrypted = ${req.currentTokenEncrypted}
      RETURNING environment_id
    `,
  });

  const replaceAdminTokenQuery = SqlSchema.findOneOption({
    Request: ReplaceAdminTokenRequestSchema,
    Result: EnvironmentIdRowSchema,
    execute: (req) => sql`
      UPDATE environments
      SET ${sql.update(req.fields)}
      WHERE environment_id = ${req.environmentId}
        AND admin_token_encrypted = ${req.currentTokenEncrypted}
      RETURNING environment_id
    `,
  });

  const deleteEnvironmentQuery = SqlSchema.void({
    Request: Schema.String,
    execute: (environmentId) =>
      sql`DELETE FROM environments WHERE environment_id = ${environmentId}`,
  });

  const findEnvironmentIdBySlugQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: EnvironmentIdRowSchema,
    execute: (slug) => sql`
      SELECT environment_id
      FROM environments
      WHERE slug = ${slug}
      LIMIT 1
    `,
  });

  const findConflictingEnvironmentIdQuery = SqlSchema.findOneOption({
    Request: FindConflictingRequestSchema,
    Result: EnvironmentIdRowSchema,
    execute: (req) =>
      req.excludeEnvironmentId === undefined
        ? sql`
            SELECT environment_id
            FROM environments
            WHERE environment_id = ${req.environmentId}
            LIMIT 1
          `
        : sql`
            SELECT environment_id
            FROM environments
            WHERE environment_id = ${req.environmentId}
              AND environment_id != ${req.excludeEnvironmentId}
            LIMIT 1
          `,
  });

  const listEnvironments = listEnvironmentsQuery(undefined).pipe(
    Effect.catchTags(storeErrors("environment")),
  );

  const findEnvironment = Effect.fn("EnvironmentStore.findEnvironment")(function* (
    environmentId: string,
  ) {
    const found = yield* findEnvironmentQuery(environmentId).pipe(
      Effect.catchTags(storeErrors("environment")),
    );
    return Option.getOrUndefined(found);
  });

  const createEnvironment = Effect.fn("EnvironmentStore.createEnvironment")(function* (
    input: CreateEnvironmentInput,
  ) {
    yield* createEnvironmentQuery(input).pipe(Effect.catchTags(storeErrors("environment")));
  });

  const updateEnvironment = Effect.fn("EnvironmentStore.updateEnvironment")(function* (
    environmentId: string,
    input: UpdateEnvironmentInput,
  ) {
    if (input["_tag"] === "KeepAdminToken") {
      const updated = yield* updateKeepTokenQuery({
        environmentId,
        fields: {
          slug: input.slug,
          label: input.label,
          endpoint: input.endpoint,
          descriptorJson: input.descriptorJson,
          browserTokenScopesJson: input.browserTokenScopesJson,
          enabled: input.enabled,
          mcpEnabled: input.mcpEnabled,
          updatedAt: input.updatedAt,
        },
      }).pipe(Effect.catchTags(storeErrors("environment")));
      return Option.isSome(updated);
    }
    const updated = yield* updateReplaceTokenQuery({
      environmentId,
      currentTokenEncrypted: input.currentTokenEncrypted,
      fields: {
        slug: input.slug,
        label: input.label,
        endpoint: input.endpoint,
        descriptorJson: input.descriptorJson,
        browserTokenScopesJson: input.browserTokenScopesJson,
        adminTokenEncrypted: input.adminTokenEncrypted,
        adminTokenExpiresAt: input.adminTokenExpiresAt,
        adminTokenLastCheckedAt: input.adminTokenLastCheckedAt,
        adminTokenFailureJson: input.adminTokenFailureJson,
        enabled: input.enabled,
        mcpEnabled: input.mcpEnabled,
        updatedAt: input.updatedAt,
      },
    }).pipe(Effect.catchTags(storeErrors("environment")));
    return Option.isSome(updated);
  });

  const updateEnvironmentAdminTokenState = Effect.fn(
    "EnvironmentStore.updateEnvironmentAdminTokenState",
  )(function* (environmentId: string, input: UpdateEnvironmentAdminTokenStateInput) {
    const updated = yield* updateAdminTokenStateQuery({
      environmentId,
      currentTokenEncrypted: input.currentTokenEncrypted,
      fields: {
        adminTokenExpiresAt: input.expiresAt,
        adminTokenLastCheckedAt: input.lastCheckedAt,
        adminTokenFailureJson: input.failureJson,
      },
    }).pipe(Effect.catchTags(storeErrors("environment")));
    return Option.isSome(updated);
  });

  const replaceEnvironmentAdminToken = Effect.fn("EnvironmentStore.replaceEnvironmentAdminToken")(
    function* (environmentId: string, input: ReplaceEnvironmentAdminTokenInput) {
      const updated = yield* replaceAdminTokenQuery({
        environmentId,
        currentTokenEncrypted: input.currentTokenEncrypted,
        fields: {
          adminTokenEncrypted: input.nextTokenEncrypted,
          adminTokenExpiresAt: input.expiresAt,
          adminTokenLastCheckedAt: input.lastCheckedAt,
          adminTokenFailureJson: input.failureJson,
        },
      }).pipe(Effect.catchTags(storeErrors("environment")));
      return Option.isSome(updated);
    },
  );

  const deleteEnvironment = Effect.fn("EnvironmentStore.deleteEnvironment")(function* (
    environmentId: string,
  ) {
    yield* deleteEnvironmentQuery(environmentId).pipe(Effect.catchTags(storeErrors("environment")));
  });

  const findEnvironmentIdBySlug = Effect.fn("EnvironmentStore.findEnvironmentIdBySlug")(function* (
    slug: string,
  ) {
    const found = yield* findEnvironmentIdBySlugQuery(slug).pipe(
      Effect.catchTags(storeErrors("environment")),
    );
    return Option.getOrUndefined(Option.map(found, (row) => row.environmentId));
  });

  const findConflictingEnvironmentId = Effect.fn("EnvironmentStore.findConflictingEnvironmentId")(
    function* (environmentId: string, excludeEnvironmentId: string | undefined) {
      const found = yield* findConflictingEnvironmentIdQuery({
        environmentId,
        excludeEnvironmentId,
      }).pipe(Effect.catchTags(storeErrors("environment")));
      return Option.getOrUndefined(Option.map(found, (row) => row.environmentId));
    },
  );

  return EnvironmentStore.of({
    listEnvironments,
    findEnvironment,
    createEnvironment,
    updateEnvironment,
    updateEnvironmentAdminTokenState,
    replaceEnvironmentAdminToken,
    deleteEnvironment,
    findEnvironmentIdBySlug,
    findConflictingEnvironmentId,
  });
});

export const EnvironmentStoreLive = Layer.effect(EnvironmentStore, makeEnvironmentStore());
