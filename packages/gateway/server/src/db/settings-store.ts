import {
  T3CodeWebChannel,
  type T3CodeWebChannel as T3CodeWebChannelType,
} from "@t3code-gateway/contracts/schemas";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { DatabaseError, storeErrors } from "./errors.ts";

const UPDATE_CHANNEL_KEY = "t3code.web.updateChannel";
const AUTO_UPDATE_KEY = "t3code.web.autoUpdate";
const AUTO_GC_KEY = "t3code.web.autoGc";
const PINNED_VERSION_KEYS = {
  stable: "t3code.web.pinned.stable",
  nightly: "t3code.web.pinned.nightly",
} as const;
const GITHUB_TOKEN_KEY = "t3code.web.githubToken";
// Stored as base64 AES-256-GCM ciphertext (see SecretEncryption) or "" when unset.
const KEEP_RECENT_KEYS = {
  stable: "t3code.web.keepRecent.stable",
  nightly: "t3code.web.keepRecent.nightly",
} as const;

const StoredGatewaySettingSchema = Schema.Struct({
  key: Schema.String,
  value: Schema.String,
  updatedAt: Schema.String,
});
type StoredGatewaySetting = typeof StoredGatewaySettingSchema.Type;

const StoredBooleanString = Schema.Literals(["true", "false"]);

const DecodedSettingsValuesSchema = Schema.Struct({
  channel: T3CodeWebChannel,
  autoUpdate: StoredBooleanString,
  autoGc: StoredBooleanString,
  stableKeepRecent: Schema.NumberFromString,
  nightlyKeepRecent: Schema.NumberFromString,
});

const decodeSettingsValues = Schema.decodeUnknownEffect(DecodedSettingsValuesSchema);

export interface GatewaySettings {
  readonly updateChannel: T3CodeWebChannelType;
  readonly autoUpdate: boolean;
  readonly autoGc: boolean;
  readonly keepRecent: {
    readonly stable: number;
    readonly nightly: number;
  };
  readonly pinnedVersions: {
    readonly stable: string | null;
    readonly nightly: string | null;
  };
  readonly githubToken: string | null;
  readonly updatedAt: string;
}

export type UpdateGatewaySettingsInput = Partial<
  Pick<GatewaySettings, "updateChannel" | "autoUpdate" | "autoGc">
> & {
  readonly updatedAt: string;
  readonly pinnedVersions?: Partial<GatewaySettings["pinnedVersions"]>;
  readonly keepRecent?: Partial<GatewaySettings["keepRecent"]>;
  readonly githubToken?: string | null;
};

const invalidSettings = (cause?: Schema.SchemaError) =>
  Effect.fail(
    new DatabaseError({
      operation: "settings",
      reason: "invalidData",
      ...(cause === undefined ? {} : { cause }),
    }),
  );

const decodeGatewaySettings = Effect.fn("SettingsStore.decodeGatewaySettings")(function* (
  settings: ReadonlyArray<StoredGatewaySetting>,
) {
  const updateChannel = settings.find((setting) => setting.key === UPDATE_CHANNEL_KEY);
  const autoUpdate = settings.find((setting) => setting.key === AUTO_UPDATE_KEY);
  const autoGc = settings.find((setting) => setting.key === AUTO_GC_KEY);
  const stablePin = settings.find((setting) => setting.key === PINNED_VERSION_KEYS.stable);
  const nightlyPin = settings.find((setting) => setting.key === PINNED_VERSION_KEYS.nightly);
  const stableKeepRecent = settings.find((setting) => setting.key === KEEP_RECENT_KEYS.stable);
  const nightlyKeepRecent = settings.find((setting) => setting.key === KEEP_RECENT_KEYS.nightly);
  const githubToken = settings.find((setting) => setting.key === GITHUB_TOKEN_KEY);

  if (
    updateChannel === undefined ||
    autoUpdate === undefined ||
    autoGc === undefined ||
    stablePin === undefined ||
    nightlyPin === undefined ||
    stableKeepRecent === undefined ||
    nightlyKeepRecent === undefined
  ) {
    return yield* invalidSettings();
  }

  const decoded = yield* decodeSettingsValues({
    channel: updateChannel.value,
    autoUpdate: autoUpdate.value,
    autoGc: autoGc.value,
    stableKeepRecent: stableKeepRecent.value,
    nightlyKeepRecent: nightlyKeepRecent.value,
  }).pipe(Effect.catchTag("SchemaError", invalidSettings));

  if (
    decoded.stableKeepRecent < 0 ||
    !Number.isInteger(decoded.stableKeepRecent) ||
    decoded.nightlyKeepRecent < 0 ||
    !Number.isInteger(decoded.nightlyKeepRecent)
  ) {
    return yield* invalidSettings();
  }

  return {
    updateChannel: decoded.channel,
    autoUpdate: decoded.autoUpdate === "true",
    autoGc: decoded.autoGc === "true",
    keepRecent: {
      stable: decoded.stableKeepRecent,
      nightly: decoded.nightlyKeepRecent,
    },
    pinnedVersions: {
      stable: stablePin.value === "" ? null : stablePin.value,
      nightly: nightlyPin.value === "" ? null : nightlyPin.value,
    },
    githubToken: githubToken === undefined || githubToken.value === "" ? null : githubToken.value,
    updatedAt:
      updateChannel.updatedAt > autoUpdate.updatedAt
        ? updateChannel.updatedAt
        : autoUpdate.updatedAt,
  } satisfies GatewaySettings;
});

const buildUpsertRows = (
  input: UpdateGatewaySettingsInput,
): ReadonlyArray<StoredGatewaySetting> => [
  ...(input.updateChannel === undefined
    ? []
    : [{ key: UPDATE_CHANNEL_KEY, value: input.updateChannel, updatedAt: input.updatedAt }]),
  ...(input.autoUpdate === undefined
    ? []
    : [{ key: AUTO_UPDATE_KEY, value: String(input.autoUpdate), updatedAt: input.updatedAt }]),
  ...(input.autoGc === undefined
    ? []
    : [{ key: AUTO_GC_KEY, value: String(input.autoGc), updatedAt: input.updatedAt }]),
  ...(input.pinnedVersions?.stable === undefined
    ? []
    : [
        {
          key: PINNED_VERSION_KEYS.stable,
          value: input.pinnedVersions.stable ?? "",
          updatedAt: input.updatedAt,
        },
      ]),
  ...(input.pinnedVersions?.nightly === undefined
    ? []
    : [
        {
          key: PINNED_VERSION_KEYS.nightly,
          value: input.pinnedVersions.nightly ?? "",
          updatedAt: input.updatedAt,
        },
      ]),
  ...(input.keepRecent?.stable === undefined
    ? []
    : [
        {
          key: KEEP_RECENT_KEYS.stable,
          value: String(input.keepRecent.stable),
          updatedAt: input.updatedAt,
        },
      ]),
  ...(input.keepRecent?.nightly === undefined
    ? []
    : [
        {
          key: KEEP_RECENT_KEYS.nightly,
          value: String(input.keepRecent.nightly),
          updatedAt: input.updatedAt,
        },
      ]),
  ...(input.githubToken === undefined
    ? []
    : [
        {
          key: GITHUB_TOKEN_KEY,
          value: input.githubToken ?? "",
          updatedAt: input.updatedAt,
        },
      ]),
];

export class SettingsStore extends Context.Service<
  SettingsStore,
  {
    readonly get: Effect.Effect<GatewaySettings, DatabaseError>;
    readonly update: (
      input: UpdateGatewaySettingsInput,
    ) => Effect.Effect<GatewaySettings, DatabaseError>;
  }
>()("@t3code-gateway/server/db/settings-store/SettingsStore") {}

export const makeSettingsStore = Effect.fn("makeSettingsStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listSettingsQuery = SqlSchema.findAll({
    Request: Schema.Void,
    Result: StoredGatewaySettingSchema,
    execute: () => sql`SELECT key, value, updated_at FROM gateway_settings`,
  });

  const upsertSettingsQuery = SqlSchema.void({
    Request: Schema.NonEmptyArray(StoredGatewaySettingSchema),
    execute: (rows) => sql`
      INSERT INTO gateway_settings ${sql.insert(rows)}
      ON CONFLICT (key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `,
  });

  const read = listSettingsQuery(undefined).pipe(
    Effect.catchTags(storeErrors("settings")),
    Effect.flatMap(decodeGatewaySettings),
  );

  const update = Effect.fn("SettingsStore.update")(function* (input: UpdateGatewaySettingsInput) {
    const values = buildUpsertRows(input);
    if (!Arr.isReadonlyArrayNonEmpty(values)) {
      return yield* read;
    }
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* upsertSettingsQuery(values);
          return yield* listSettingsQuery(undefined);
        }),
      )
      .pipe(Effect.catchTags(storeErrors("settings")), Effect.flatMap(decodeGatewaySettings));
  });

  return SettingsStore.of({ get: read, update });
});

export const SettingsStoreLive = Layer.effect(SettingsStore, makeSettingsStore());
