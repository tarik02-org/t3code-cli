import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { CountRow } from "./codecs.ts";
import { type DatabaseError, storeErrors, storeSingleErrors } from "./errors.ts";

const AuthenticatedUserRowSchema = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
});
export type AuthenticatedUserRow = typeof AuthenticatedUserRowSchema.Type;

const UserPasswordRowSchema = Schema.Struct({
  passwordHash: Schema.String,
});
export type UserPasswordRow = typeof UserPasswordRowSchema.Type;

const UserWithPasswordRowSchema = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  passwordHash: Schema.String,
});

const UserSessionRowSchema = Schema.Struct({
  sessionId: Schema.String,
  expiresAt: Schema.String,
  id: Schema.String,
  username: Schema.String,
});
export type UserSessionRow = typeof UserSessionRowSchema.Type;

const SessionIdRowSchema = Schema.Struct({
  sessionId: Schema.String,
});

const CreateUserInputSchema = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  passwordHash: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type CreateUserInput = typeof CreateUserInputSchema.Type;

const CreateSessionInputSchema = Schema.Struct({
  id: Schema.String,
  userId: Schema.String,
  sessionTokenHash: Schema.String,
  expiresAt: Schema.String,
  createdAt: Schema.String,
});
export type CreateSessionInput = typeof CreateSessionInputSchema.Type;

const UpdateUserPasswordInputSchema = Schema.Struct({
  userId: Schema.String,
  passwordHash: Schema.String,
  timestamp: Schema.String,
});

const DeleteOtherUserSessionsInputSchema = Schema.Struct({
  userId: Schema.String,
  sessionId: Schema.String,
});

export class AuthStore extends Context.Service<
  AuthStore,
  {
    readonly countUsers: Effect.Effect<number, DatabaseError>;
    readonly createUser: (input: CreateUserInput) => Effect.Effect<void, DatabaseError>;
    readonly createSession: (input: CreateSessionInput) => Effect.Effect<void, DatabaseError>;
    readonly findSessionUserByTokenHash: (
      sessionTokenHash: string,
    ) => Effect.Effect<UserSessionRow | undefined, DatabaseError>;
    readonly deleteSessionById: (sessionId: string) => Effect.Effect<void, DatabaseError>;
    readonly findUserByUsername: (
      username: string,
    ) => Effect.Effect<(AuthenticatedUserRow & UserPasswordRow) | undefined, DatabaseError>;
    readonly deleteSessionByTokenHash: (
      sessionTokenHash: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly findUserPasswordById: (
      userId: string,
    ) => Effect.Effect<UserPasswordRow | undefined, DatabaseError>;
    readonly updateUserPassword: (
      userId: string,
      passwordHash: string,
      timestamp: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly findSessionIdByTokenHash: (
      sessionTokenHash: string,
    ) => Effect.Effect<string | undefined, DatabaseError>;
    readonly deleteOtherUserSessions: (
      userId: string,
      sessionId: string,
    ) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/auth-store/AuthStore") {}

export const makeAuthStore = Effect.fn("makeAuthStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const countUsersQuery = SqlSchema.findOne({
    Request: Schema.Void,
    Result: CountRow,
    execute: () => sql`SELECT count(*) AS count FROM users`,
  });

  const insertUserQuery = SqlSchema.void({
    Request: CreateUserInputSchema,
    execute: (input) => sql`INSERT INTO users ${sql.insert(input)}`,
  });

  const insertSessionQuery = SqlSchema.void({
    Request: CreateSessionInputSchema,
    execute: (input) => sql`INSERT INTO user_sessions ${sql.insert(input)}`,
  });

  const findSessionUserQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: UserSessionRowSchema,
    execute: (sessionTokenHash) => sql`
      SELECT
        user_sessions.id AS session_id,
        user_sessions.expires_at,
        users.id,
        users.username
      FROM user_sessions
      INNER JOIN users ON user_sessions.user_id = users.id
      WHERE user_sessions.session_token_hash = ${sessionTokenHash}
      LIMIT 1
    `,
  });

  const deleteSessionByIdQuery = SqlSchema.void({
    Request: Schema.String,
    execute: (sessionId) => sql`DELETE FROM user_sessions WHERE id = ${sessionId}`,
  });

  const findUserByUsernameQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: UserWithPasswordRowSchema,
    execute: (username) => sql`
      SELECT id, username, password_hash
      FROM users
      WHERE username = ${username}
      LIMIT 1
    `,
  });

  const deleteSessionByTokenHashQuery = SqlSchema.void({
    Request: Schema.String,
    execute: (sessionTokenHash) =>
      sql`DELETE FROM user_sessions WHERE session_token_hash = ${sessionTokenHash}`,
  });

  const findUserPasswordByIdQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: UserPasswordRowSchema,
    execute: (userId) => sql`
      SELECT password_hash
      FROM users
      WHERE id = ${userId}
      LIMIT 1
    `,
  });

  const updateUserPasswordQuery = SqlSchema.void({
    Request: UpdateUserPasswordInputSchema,
    execute: (input) => sql`
      UPDATE users
      SET
        password_hash = ${input.passwordHash},
        updated_at = ${input.timestamp},
        password_changed_at = ${input.timestamp}
      WHERE id = ${input.userId}
    `,
  });

  const findSessionIdByTokenHashQuery = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SessionIdRowSchema,
    execute: (sessionTokenHash) => sql`
      SELECT id AS session_id
      FROM user_sessions
      WHERE session_token_hash = ${sessionTokenHash}
      LIMIT 1
    `,
  });

  const deleteOtherUserSessionsQuery = SqlSchema.void({
    Request: DeleteOtherUserSessionsInputSchema,
    execute: (input) => sql`
      DELETE FROM user_sessions
      WHERE user_id = ${input.userId}
        AND id != ${input.sessionId}
    `,
  });

  const countUsers = countUsersQuery(undefined).pipe(
    Effect.map((row) => row.count),
    Effect.catchTags(storeSingleErrors("bootstrapUser")),
  );

  const createUser = Effect.fn("AuthStore.createUser")(function* (input: CreateUserInput) {
    yield* insertUserQuery(input).pipe(Effect.catchTags(storeErrors("bootstrapUser")));
  });

  const createSession = Effect.fn("AuthStore.createSession")(function* (input: CreateSessionInput) {
    yield* insertSessionQuery(input).pipe(Effect.catchTags(storeErrors("authSession")));
  });

  const findSessionUserByTokenHash = Effect.fn("AuthStore.findSessionUserByTokenHash")(function* (
    sessionTokenHash: string,
  ) {
    const found = yield* findSessionUserQuery(sessionTokenHash).pipe(
      Effect.catchTags(storeErrors("authSession")),
    );
    return Option.getOrUndefined(found);
  });

  const deleteSessionById = Effect.fn("AuthStore.deleteSessionById")(function* (sessionId: string) {
    yield* deleteSessionByIdQuery(sessionId).pipe(Effect.catchTags(storeErrors("authSession")));
  });

  const findUserByUsername = Effect.fn("AuthStore.findUserByUsername")(function* (
    username: string,
  ) {
    const found = yield* findUserByUsernameQuery(username).pipe(
      Effect.catchTags(storeErrors("authUser")),
    );
    return Option.getOrUndefined(found);
  });

  const deleteSessionByTokenHash = Effect.fn("AuthStore.deleteSessionByTokenHash")(function* (
    sessionTokenHash: string,
  ) {
    yield* deleteSessionByTokenHashQuery(sessionTokenHash).pipe(
      Effect.catchTags(storeErrors("authSession")),
    );
  });

  const findUserPasswordById = Effect.fn("AuthStore.findUserPasswordById")(function* (
    userId: string,
  ) {
    const found = yield* findUserPasswordByIdQuery(userId).pipe(
      Effect.catchTags(storeErrors("authUser")),
    );
    return Option.getOrUndefined(found);
  });

  const updateUserPassword = Effect.fn("AuthStore.updateUserPassword")(function* (
    userId: string,
    passwordHash: string,
    timestamp: string,
  ) {
    yield* updateUserPasswordQuery({ userId, passwordHash, timestamp }).pipe(
      Effect.catchTags(storeErrors("authUser")),
    );
  });

  const findSessionIdByTokenHash = Effect.fn("AuthStore.findSessionIdByTokenHash")(function* (
    sessionTokenHash: string,
  ) {
    const found = yield* findSessionIdByTokenHashQuery(sessionTokenHash).pipe(
      Effect.catchTags(storeErrors("authSession")),
    );
    return Option.getOrUndefined(Option.map(found, (row) => row.sessionId));
  });

  const deleteOtherUserSessions = Effect.fn("AuthStore.deleteOtherUserSessions")(function* (
    userId: string,
    sessionId: string,
  ) {
    yield* deleteOtherUserSessionsQuery({ userId, sessionId }).pipe(
      Effect.catchTags(storeErrors("authSession")),
    );
  });

  return AuthStore.of({
    countUsers,
    createUser,
    createSession,
    findSessionUserByTokenHash,
    deleteSessionById,
    findUserByUsername,
    deleteSessionByTokenHash,
    findUserPasswordById,
    updateUserPassword,
    findSessionIdByTokenHash,
    deleteOtherUserSessions,
  });
});

export const AuthStoreLive = Layer.effect(AuthStore, makeAuthStore());
