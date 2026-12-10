import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Str from "effect/String";

import { GatewayRuntimeConfig } from "../config.ts";
import { DatabaseError, openErrors, reasonFromPlatformError } from "./errors.ts";
import { GatewayMigratorLive } from "./migrator.ts";

const ensureDatabaseDirectoryForPath = Effect.fn("database.ensureDirectory")(function* (
  databasePath: string,
) {
  if (databasePath === ":memory:") {
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const databaseDirectory = path.dirname(databasePath);

  yield* fs.makeDirectory(databaseDirectory, { recursive: true }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.fail(
          new DatabaseError({
            operation: "ensureDirectory",
            reason: reasonFromPlatformError(error),
            path: databaseDirectory,
            cause: error,
          }),
        ),
    }),
  );
});

export const makeGatewaySqlClient = Effect.fn("makeGatewaySqlClient")(function* () {
  const config = yield* GatewayRuntimeConfig;
  yield* ensureDatabaseDirectoryForPath(config.databasePath);

  // `SqliteClient.make` enables WAL mode and configures busy_timeout by default.
  const client = yield* SqliteClient.make({
    filename: config.databasePath,
    busyTimeout: Duration.seconds(5),
    transformQueryNames: Str.camelToSnake,
    transformResultNames: Str.snakeToCamel,
  }).pipe(Effect.catchTags(openErrors(config.databasePath)));

  yield* client`PRAGMA foreign_keys = ON`.withoutTransform.pipe(
    Effect.asVoid,
    Effect.catchTags(openErrors(config.databasePath)),
  );

  return client;
});

export const GatewaySqlClientLive = Layer.effectContext(
  Effect.map(makeGatewaySqlClient(), (client) =>
    Context.make(SqliteClient.SqliteClient, client).pipe(Context.add(SqlClient.SqlClient, client)),
  ),
).pipe(Layer.provide(Reactivity.layer));

// Migrations run while building this layer so no store can read tables before they exist.
export const GatewayDatabaseLive = GatewayMigratorLive.pipe(
  Layer.provideMerge(GatewaySqlClientLive),
);
