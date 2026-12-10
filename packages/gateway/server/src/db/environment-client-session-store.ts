import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type DatabaseError, storeErrors } from "./errors.ts";

const EnvironmentClientSessionsRowSchema = Schema.Struct({
  environmentId: Schema.String,
  sessionsJson: Schema.String,
  syncedAt: Schema.String,
});
export type EnvironmentClientSessionsRow = typeof EnvironmentClientSessionsRowSchema.Type;

export class EnvironmentClientSessionStore extends Context.Service<
  EnvironmentClientSessionStore,
  {
    readonly find: (
      environmentId: string,
    ) => Effect.Effect<EnvironmentClientSessionsRow | undefined, DatabaseError>;
    readonly save: (row: EnvironmentClientSessionsRow) => Effect.Effect<void, DatabaseError>;
  }
>()("@t3code-gateway/server/db/environment-client-session-store/EnvironmentClientSessionStore") {}

export const makeEnvironmentClientSessionStore = Effect.fn("makeEnvironmentClientSessionStore")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const findQuery = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: EnvironmentClientSessionsRowSchema,
      execute: (environmentId) => sql`
        SELECT environment_id, sessions_json, synced_at
        FROM environment_client_sessions
        WHERE environment_id = ${environmentId}
        LIMIT 1
      `,
    });

    const saveQuery = SqlSchema.void({
      Request: EnvironmentClientSessionsRowSchema,
      execute: (row) => sql`
        INSERT INTO environment_client_sessions ${sql.insert(row)}
        ON CONFLICT (environment_id) DO UPDATE SET
          sessions_json = excluded.sessions_json,
          synced_at = excluded.synced_at
      `,
    });

    const find = Effect.fn("EnvironmentClientSessionStore.find")(function* (environmentId: string) {
      const found = yield* findQuery(environmentId).pipe(
        Effect.catchTags(storeErrors("environmentClientSessions")),
      );
      return Option.getOrUndefined(found);
    });

    const save = Effect.fn("EnvironmentClientSessionStore.save")(function* (
      row: EnvironmentClientSessionsRow,
    ) {
      yield* saveQuery(row).pipe(Effect.catchTags(storeErrors("environmentClientSessions")));
    });

    return EnvironmentClientSessionStore.of({ find, save });
  },
);

export const EnvironmentClientSessionStoreLive = Layer.effect(
  EnvironmentClientSessionStore,
  makeEnvironmentClientSessionStore(),
);
