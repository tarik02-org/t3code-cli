import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const BufferSchema = Schema.instanceOf(Buffer);

export const SqliteBoolean = Schema.Literals([0, 1]).pipe(
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (value) => value === 1,
      encode: (value) => (value ? 1 : 0),
    }),
  ),
);

export const SqliteBuffer = Schema.Uint8Array.pipe(
  Schema.decodeTo(
    BufferSchema,
    SchemaTransformation.transform({
      decode: (bytes) =>
        Buffer.isBuffer(bytes)
          ? bytes
          : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      encode: (buffer) => buffer,
    }),
  ),
);

export const SqliteNullableBuffer = Schema.NullOr(SqliteBuffer);

export const CountRow = Schema.Struct({
  count: Schema.Number,
});

export const IdRow = Schema.Struct({
  id: Schema.String,
});

export const PeerLinkStatus = Schema.Literals(["reachable", "unreachable", "expired"]);
export type PeerLinkStatus = typeof PeerLinkStatus.Type;

export const McpTokenKind = Schema.Literals(["access", "refresh"]);
export type McpTokenKind = typeof McpTokenKind.Type;
