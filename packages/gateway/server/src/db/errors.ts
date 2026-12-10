import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlError from "effect/sql/SqlError";

const DatabaseOperation = Schema.Literals([
  "ensureDirectory",
  "open",
  "migrate",
  "bootstrapUser",
  "authSession",
  "authUser",
  "environment",
  "settings",
  "mcpCredential",
  "mcpGrant",
  "environmentClientSessions",
  "environmentPeerLinks",
  "companionFollows",
  "companionInbox",
  "companionWebhooks",
]);

export type DatabaseOperation = typeof DatabaseOperation.Type;

const DatabaseFailureReason = Schema.Literals([
  "alreadyExists",
  "badArgument",
  "busy",
  "connection",
  "constraint",
  "invalidData",
  "legacyMigrationRequired",
  "migrationInit",
  "notFound",
  "permissionDenied",
  "query",
  "timeout",
  "unknown",
]);

export type DatabaseFailureReason = typeof DatabaseFailureReason.Type;

const MigrationErrorSchema = Schema.instanceOf(Migrator.MigrationError);
const PlatformErrorSchema = Schema.instanceOf(PlatformError.PlatformError);
const BadArgumentSchema = Schema.instanceOf(PlatformError.BadArgument);
const SchemaErrorSchema = Schema.instanceOf(Schema.SchemaError);

const databaseMessage = (
  operation: DatabaseOperation,
  reason: DatabaseFailureReason,
  detail: string | undefined,
) => {
  if (operation === "ensureDirectory") {
    return `Database directory setup failed: ${reason}`;
  }
  if (operation === "open") {
    return `Opening the database failed: ${reason}`;
  }
  if (operation === "migrate") {
    if (detail !== undefined) {
      return `Database migration failed: ${detail}`;
    }
    return `Database migration failed: ${reason}`;
  }
  return `Database ${operation} operation failed: ${reason}`;
};

export class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {
  operation: DatabaseOperation,
  reason: DatabaseFailureReason,
  path: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(
    Schema.Union([
      SqlError.SqlError,
      MigrationErrorSchema,
      PlatformErrorSchema,
      BadArgumentSchema,
      SchemaErrorSchema,
    ]),
  ),
}) {
  override get message() {
    return databaseMessage(this.operation, this.reason, this.detail);
  }
}

export const reasonFromPlatformError = (
  error: PlatformError.PlatformError,
): DatabaseFailureReason => {
  const tag = error.reason["_tag"];
  if (tag === "AlreadyExists") {
    return "alreadyExists";
  }
  if (tag === "BadArgument" || tag === "BadResource") {
    return "badArgument";
  }
  if (tag === "Busy") {
    return "busy";
  }
  if (tag === "InvalidData") {
    return "invalidData";
  }
  if (tag === "NotFound") {
    return "notFound";
  }
  if (tag === "PermissionDenied") {
    return "permissionDenied";
  }
  if (tag === "TimedOut") {
    return "timeout";
  }
  return "unknown";
};

export const reasonFromSqlError = (error: SqlError.SqlError): DatabaseFailureReason => {
  const tag = error.reason["_tag"];
  if (tag === "ConnectionError") {
    return "connection";
  }
  if (tag === "ConstraintError" || tag === "UniqueViolation") {
    return "constraint";
  }
  if (tag === "LockTimeoutError" || tag === "StatementTimeoutError") {
    return "timeout";
  }
  return "query";
};

export const storeErrors = (operation: DatabaseOperation) => ({
  SqlError: (error: SqlError.SqlError) =>
    Effect.fail(
      new DatabaseError({
        operation,
        reason: reasonFromSqlError(error),
        cause: error,
      }),
    ),
  SchemaError: (error: Schema.SchemaError) =>
    Effect.fail(
      new DatabaseError({
        operation,
        reason: "invalidData",
        cause: error,
      }),
    ),
});

export const storeSingleErrors = (operation: DatabaseOperation) => ({
  ...storeErrors(operation),
  NoSuchElementError: (_error: Cause.NoSuchElementError) =>
    Effect.fail(
      new DatabaseError({
        operation,
        reason: "notFound",
      }),
    ),
});

export const migrationErrors = {
  MigrationError: (error: Migrator.MigrationError) =>
    Effect.fail(
      new DatabaseError({
        operation: "migrate",
        reason: "migrationInit",
        detail: error.message,
        cause: error,
      }),
    ),
  SqlError: (error: SqlError.SqlError) =>
    Effect.fail(
      new DatabaseError({
        operation: "migrate",
        reason: reasonFromSqlError(error),
        cause: error,
      }),
    ),
};

export const openErrors = (path: string) => ({
  SqlError: (error: SqlError.SqlError) =>
    Effect.fail(
      new DatabaseError({
        operation: "open",
        reason: reasonFromSqlError(error),
        path,
        cause: error,
      }),
    ),
});
