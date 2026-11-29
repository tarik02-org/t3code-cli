import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CompanionStoreError } from "./error.ts";

export const ThreadRef = Schema.Struct({
  /** The canonical t3cli environment name. */
  environment: Schema.String,
  threadId: Schema.String,
});
export type ThreadRef = typeof ThreadRef.Type;

export const Follow = Schema.Struct({
  follower: ThreadRef,
  target: ThreadRef,
  followedAt: Schema.String,
  lastRunId: Schema.NullOr(Schema.String),
  lastRequestId: Schema.NullOr(Schema.String),
  /**
   * A delivery begun but not confirmed, with the follower's messages that already carried its
   * text then: any other copy is the delivery.
   */
  pending: Schema.NullOr(
    Schema.Struct({ requestId: Schema.String, earlier: Schema.Array(Schema.String) }),
  ),
});
export type Follow = typeof Follow.Type;

const FollowsFile = Schema.fromJsonString(Schema.Struct({ follows: Schema.Array(Follow) }));
const decodeFollowsFile = Schema.decodeUnknownEffect(FollowsFile);
const encodeFollowsFile = Schema.encodeEffect(FollowsFile);

export const threadRefKey = (ref: ThreadRef) => `${ref.environment}|${ref.threadId}`;
export const followKey = (follow: Pick<Follow, "follower" | "target">) =>
  `${threadRefKey(follow.follower)}>${threadRefKey(follow.target)}`;

const storeError = (message: string) => (cause: unknown) =>
  new CompanionStoreError({ message, cause });

/** Reads the follows a previous run saved; none when the file does not exist yet. */
export const loadFollows = Effect.fn("loadFollows")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file).pipe(Effect.mapError(storeError(`failed to read ${file}`))))) {
    return [] as ReadonlyArray<Follow>;
  }
  const raw = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(storeError(`failed to read ${file}`)));
  return (yield* decodeFollowsFile(raw).pipe(Effect.mapError(storeError(`${file} is malformed`))))
    .follows;
});

/** Writes through a temporary file, so a crash mid-write leaves the previous file intact. */
export const saveFollows = Effect.fn("saveFollows")(function* (
  file: string,
  follows: ReadonlyArray<Follow>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temporary = `${file}.tmp`;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(temporary, yield* encodeFollowsFile({ follows }));
    yield* fs.rename(temporary, file);
  }).pipe(Effect.mapError(storeError(`failed to write ${file}`)));
});
