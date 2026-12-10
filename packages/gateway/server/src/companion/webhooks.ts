import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@tarik02/t3code-client/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as CryptoError from "effect/crypto/CryptoError";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { SecretEncryption, type SecretEncryptionError } from "../crypto/secret-encryption.ts";
import {
  CompanionWebhookStore,
  type CompanionWebhookRow,
  type WebhookBatchConfig,
} from "../db/companion-webhook-store.ts";
import type { DatabaseError } from "../db/errors.ts";
import type { InboxOnSettled, InboxWakeMode, WebhookVerifyMode } from "./schema.ts";
import { CompanionEnvironments } from "./environments.ts";
import {
  type CompanionEnvironmentError,
  CompanionInvalidRequestError,
  type CompanionUnknownEnvironmentError,
  type InboxPayloadCodecError,
} from "./error.ts";
import type { ThreadRef } from "./follow.ts";
import {
  CompanionInbox,
  MAX_UNDELIVERED_EVENTS_PER_HOOK,
  WEBHOOK_UNTRUSTED_WARNING,
  type WebhookNoticePayload,
} from "./inbox.ts";
import { observeProjection } from "./turn.ts";

export const WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
export const WEBHOOK_NOTICE_PAYLOAD_LIMIT = 16 * 1024;
export const DEFAULT_RETENTION_SECONDS = 7 * 24 * 60 * 60;
export const MAX_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const MAX_VERIFY_NONE_TTL_SECONDS = 24 * 60 * 60;
export const MAX_BATCH_DEBOUNCE_SECONDS = 300;
export const DEFAULT_BATCH_MAX = 50;
export const MAX_BATCH_MAX = 500;
export const WEBHOOK_RATE_LIMIT_MAX = 30;
export const WEBHOOK_FAILED_AUTH_RATE_LIMIT_MAX = 120;
export const WEBHOOK_RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_WEBHOOKS_PER_THREAD = 50;
export const STANDARD_WEBHOOK_TOLERANCE_SECONDS = 300;

const MAX_HEADER_VALUE_LENGTH = 512;
const MAX_NAME_LENGTH = 100;
const MAX_COALESCE_PATH_LENGTH = 200;

const DURATION_PATTERN = /^(\d+)\s*(s|m|h|d)$/i;
const HMAC_HEADER_PATTERN = /^sha256=([0-9a-f]{64})$/i;
const BEARER_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;
const STANDARD_WEBHOOK_SECRET_PREFIX = "whsec_";
const STANDARD_WEBHOOK_SIGNATURE_VERSION = "v1,";
const STANDARD_WEBHOOK_TIMESTAMP_PATTERN = /^\d+$/;
const PATH_SEGMENT_PATTERN = /^([A-Za-z0-9_-]+)(?:\[(\d+)\])?$/;
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

const SELECTED_HEADER_NAMES = new Set([
  "content-type",
  "user-agent",
  "webhook-id",
  "webhook-timestamp",
  "x-github-event",
  "x-github-delivery",
  "x-gitlab-event",
  "x-gitlab-event-uuid",
  "x-event-type",
  "x-webhook-event",
  "ce-type",
  "ce-source",
  "ce-id",
]);

const SENSITIVE_HEADER_SUBSTRINGS = ["auth", "cookie", "secret", "signature", "token", "key"];

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownJson);

export type PathStep =
  | { readonly kind: "property"; readonly key: string }
  | { readonly kind: "index"; readonly index: number };

/**
 * Parses a simple JSON path such as `$.workflow_run.id` or `$.commits[0].id`.
 * Returns `null` when invalid.
 */
export function parseCoalescePath(path: string): ReadonlyArray<PathStep> | null {
  const trimmed = path.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_COALESCE_PATH_LENGTH ||
    !trimmed.startsWith("$.")
  ) {
    return null;
  }
  const rawSegments = trimmed.slice(2).split(".");
  if (rawSegments.length === 0 || rawSegments.some((segment) => segment.length === 0)) {
    return null;
  }
  const steps: Array<PathStep> = [];
  for (const segment of rawSegments) {
    if (/^\d+$/.test(segment)) {
      steps.push({ kind: "index", index: Number(segment) });
      continue;
    }
    const match = PATH_SEGMENT_PATTERN.exec(segment);
    if (match === null) {
      return null;
    }
    const key = match[1];
    if (key === undefined || FORBIDDEN_PATH_SEGMENTS.has(key)) {
      return null;
    }
    steps.push({ kind: "property", key });
    if (match[2] !== undefined) {
      steps.push({ kind: "index", index: Number(match[2]) });
    }
  }
  return steps;
}

/** Evaluates a validated JSON path against a parsed JSON value, returning a primitive key or null. */
export function evaluateCoalescePath(value: unknown, path: string): string | null {
  const steps = parseCoalescePath(path);
  if (steps === null) {
    return null;
  }
  let current: unknown = value;
  for (const step of steps) {
    if (current === null || current === undefined) {
      return null;
    }
    if (step.kind === "index") {
      if (!Array.isArray(current) || step.index < 0 || step.index >= current.length) {
        return null;
      }
      current = current[step.index];
    } else {
      if (typeof current !== "object" || Array.isArray(current)) {
        return null;
      }
      if (!Object.hasOwn(current, step.key)) {
        return null;
      }
      current = (current as Record<string, unknown>)[step.key];
    }
  }
  if (typeof current === "string") {
    return current.length > 0 ? current : null;
  }
  if (typeof current === "number" && Number.isFinite(current)) {
    return String(current);
  }
  if (typeof current === "boolean") {
    return String(current);
  }
  return null;
}

/** Parses a duration given as seconds (number) or a string like `"30m"`, `"24h"`, `"7d"`. */
export function parseDurationSeconds(value: number | string): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  }
  const match = DURATION_PATTERN.exec(value.trim());
  if (match === null) {
    return null;
  }
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  switch (unit) {
    case "s":
      return amount;
    case "m":
      return amount * 60;
    case "h":
      return amount * 60 * 60;
    case "d":
      return amount * 24 * 60 * 60;
    default:
      return null;
  }
}

/** Keeps safe event/content headers for the inbox notice while stripping credentials and signatures. */
export function selectWebhookHeaders(
  headers: Record<string, string | undefined>,
): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) {
      continue;
    }
    const key = rawKey.toLowerCase();
    if (SENSITIVE_HEADER_SUBSTRINGS.some((needle) => key.includes(needle))) {
      continue;
    }
    const isEventHeader = key.startsWith("x-") && key.endsWith("-event");
    if (!SELECTED_HEADER_NAMES.has(key) && !isEventHeader) {
      continue;
    }
    selected[key] =
      rawValue.length <= MAX_HEADER_VALUE_LENGTH
        ? rawValue
        : `${rawValue.slice(0, MAX_HEADER_VALUE_LENGTH)}…`;
  }
  return selected;
}

const isJsonContentType = (contentType: string | undefined): boolean => {
  if (contentType === undefined) {
    return false;
  }
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "application/json" || mime.endsWith("+json");
};

const truncateText = (
  text: string,
  limit: number,
): { readonly text: string; readonly truncated: boolean } =>
  text.length <= limit
    ? { text, truncated: false }
    : { text: `${text.slice(0, limit)}… [truncated]`, truncated: true };

/** Parses a webhook request body into a size-capped notice payload and extracts any coalesce key. */
export function buildWebhookPayload(
  rawBody: Uint8Array,
  contentType: string | undefined,
  coalesceKeyPath: string | null,
): {
  readonly payload: unknown;
  readonly truncated: boolean;
  readonly coalesceValue: string | null;
} {
  const text = new TextDecoder().decode(rawBody);
  if (isJsonContentType(contentType)) {
    const parsed = decodeUnknownJson(text);
    if (Option.isSome(parsed)) {
      const coalesceValue =
        coalesceKeyPath === null ? null : evaluateCoalescePath(parsed.value, coalesceKeyPath);
      if (
        rawBody.byteLength <= WEBHOOK_NOTICE_PAYLOAD_LIMIT &&
        text.length <= WEBHOOK_NOTICE_PAYLOAD_LIMIT
      ) {
        return { payload: parsed.value, truncated: false, coalesceValue };
      }
      const cut = truncateText(text, WEBHOOK_NOTICE_PAYLOAD_LIMIT);
      return { payload: cut.text, truncated: true, coalesceValue };
    }
  }
  const cut = truncateText(text, WEBHOOK_NOTICE_PAYLOAD_LIMIT);
  return { payload: cut.text, truncated: cut.truncated, coalesceValue: null };
}

const utf8Encoder = new TextEncoder();

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const parseIsoMs = (value: string): number | null => {
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : null;
};

export interface CreateWebhookInput {
  readonly recipient: ThreadRef;
  readonly access: McpAccess;
  readonly publicOrigin: string;
  readonly name?: string | undefined;
  readonly once?: boolean | undefined;
  readonly expiresAt?: string | undefined;
  readonly ttl?: number | string | undefined;
  readonly retention?: number | string | undefined;
  readonly verify: WebhookVerifyMode;
  readonly wake?: InboxWakeMode | undefined;
  readonly onSettled?: InboxOnSettled | undefined;
  readonly coalesceKey?: string | undefined;
  readonly batch?:
    | {
        readonly debounceSeconds: number;
        readonly max?: number | undefined;
      }
    | undefined;
}

export interface CreatedWebhook {
  readonly id: string;
  readonly url: string;
  readonly secret?: string;
  readonly expiresAt: string | null;
}

export interface WebhookSummary {
  readonly id: string;
  readonly name: string | null;
  readonly once: boolean;
  readonly verify: WebhookVerifyMode;
  readonly wake: InboxWakeMode;
  readonly onSettled: InboxOnSettled;
  readonly retentionSeconds: number;
  readonly coalesceKey: string | null;
  readonly batch: WebhookBatchConfig | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface IngestWebhookInput {
  readonly id: string;
  readonly token: string;
  readonly headers: Record<string, string | undefined>;
  readonly rawBody: Uint8Array;
}

export type WebhookIngestOutcome =
  | { readonly kind: "accepted"; readonly noticeId: string }
  | { readonly kind: "not_found" }
  | { readonly kind: "unauthorized"; readonly message: string }
  | { readonly kind: "payload_too_large" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number };

export type CompanionWebhookError =
  | CompanionEnvironmentError
  | CompanionInvalidRequestError
  | CompanionUnknownEnvironmentError
  | DatabaseError
  | SecretEncryptionError;

export type CompanionWebhookIngestError =
  | DatabaseError
  | InboxPayloadCodecError
  | SecretEncryptionError
  | CryptoError.CryptoError;

const toSummary = (row: CompanionWebhookRow): WebhookSummary => ({
  id: row.id,
  name: row.name,
  once: row.once,
  verify: row.verifyMode,
  wake: row.wakeMode,
  onSettled: row.onSettled,
  retentionSeconds: row.retentionSeconds,
  coalesceKey: row.coalesceKey,
  batch: row.batch,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
});

const invalid = (message: string) => new CompanionInvalidRequestError({ message });

const checkThreadId = (ref: ThreadRef) =>
  ref.threadId.trim().length === 0
    ? Effect.fail(invalid("A thread id is empty"))
    : Effect.succeed({ ...ref, threadId: ref.threadId.trim() });

const stripTrailingSlash = (url: string) => url.replace(/\/+$/, "");

const logDatabaseError = (operation: string) => (effect: Effect.Effect<unknown, DatabaseError>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchTag("DatabaseError", (error) =>
      Effect.logWarning(`Could not ${operation} companion webhooks`).pipe(
        Effect.annotateLogs({ reason: error.message }),
      ),
    ),
  );

export class CompanionWebhooks extends Context.Service<
  CompanionWebhooks,
  {
    readonly create: (
      input: CreateWebhookInput,
    ) => Effect.Effect<CreatedWebhook, CompanionWebhookError>;
    readonly list: (
      recipient: ThreadRef,
    ) => Effect.Effect<ReadonlyArray<WebhookSummary>, CompanionInvalidRequestError | DatabaseError>;
    readonly delete: (
      recipient: ThreadRef,
      id: string,
    ) => Effect.Effect<boolean, CompanionInvalidRequestError | DatabaseError>;
    readonly ingest: (
      input: IngestWebhookInput,
    ) => Effect.Effect<WebhookIngestOutcome, CompanionWebhookIngestError>;
    readonly snapshot: (
      environmentId: string,
      list: OrchestrationV2ThreadShellSnapshot,
    ) => Effect.Effect<void>;
    readonly ingestShell: (
      environmentId: string,
      shell: OrchestrationV2ThreadShell,
    ) => Effect.Effect<void>;
    readonly forget: (environmentId: string, threadId: string) => Effect.Effect<void>;
    readonly forgetEnvironment: (environmentId: string) => Effect.Effect<void>;
    /** Recipient environments with active webhooks, watched for thread archive/settlement events. */
    readonly environmentIds: Effect.Effect<ReadonlySet<string>>;
  }
>()("@t3code-gateway/server/companion/webhooks/CompanionWebhooks") {}

const sweepWindowMap = (windows: Map<string, Array<number>>, cutoff: number) => {
  for (const [id, timestamps] of windows) {
    const recent = timestamps.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      windows.delete(id);
    } else if (recent.length !== timestamps.length) {
      windows.set(id, recent);
    }
  }
};

const checkWindowLimit = (
  windows: Map<string, Array<number>>,
  hookId: string,
  maxRequests: number,
  nowMs: number,
): number | null => {
  const cutoff = nowMs - WEBHOOK_RATE_LIMIT_WINDOW_MS;
  const recent = (windows.get(hookId) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= maxRequests) {
    windows.set(hookId, recent);
    const oldest = recent[0] ?? nowMs;
    return Math.max(1, Math.ceil((oldest + WEBHOOK_RATE_LIMIT_WINDOW_MS - nowMs) / 1_000));
  }
  recent.push(nowMs);
  windows.set(hookId, recent);
  return null;
};

export const make = Effect.gen(function* () {
  const environments = yield* CompanionEnvironments;
  const inbox = yield* CompanionInbox;
  const repository = yield* CompanionWebhookStore;
  const encryption = yield* SecretEncryption;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const onceLock = yield* Semaphore.make(1);

  /** Sliding-window timestamps for verified requests per webhook id. */
  const rateWindows = new Map<string, Array<number>>();
  /** Separate, looser sliding-window timestamps for failed signature attempts per webhook id. */
  const failedAuthRateWindows = new Map<string, Array<number>>();
  let lastSweepAtMs = 0;

  const clearRateLimits = (ids: ReadonlyArray<string>) => {
    for (const id of ids) {
      rateWindows.delete(id);
      failedAuthRateWindows.delete(id);
    }
  };

  const maybeSweepRateWindows = (nowMs: number) => {
    if (nowMs - lastSweepAtMs < WEBHOOK_RATE_LIMIT_WINDOW_MS) {
      return;
    }
    lastSweepAtMs = nowMs;
    const cutoff = nowMs - WEBHOOK_RATE_LIMIT_WINDOW_MS;
    sweepWindowMap(rateWindows, cutoff);
    sweepWindowMap(failedAuthRateWindows, cutoff);
  };

  const create = Effect.fn("CompanionWebhooks.create")(function* (input: CreateWebhookInput) {
    if (input.access === "read-only") {
      return yield* invalid(
        "Webhooks require MCP access that allows t3_thread_send; read-only access cannot wake threads",
      );
    }
    const recipient = yield* checkThreadId(input.recipient);
    const nowMs = yield* Clock.currentTimeMillis;

    let name: string | null = null;
    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
        return yield* invalid(`Webhook name must be 1 to ${MAX_NAME_LENGTH} characters`);
      }
      name = trimmed;
    }

    if (input.expiresAt !== undefined && input.ttl !== undefined) {
      return yield* invalid("Specify either `expiresAt` or `ttl`, not both");
    }

    let expiresAtMs: number | null = null;
    if (input.expiresAt !== undefined) {
      const parsed = parseIsoMs(input.expiresAt);
      if (parsed === null || parsed <= nowMs) {
        return yield* invalid("`expiresAt` must be a valid future ISO 8601 timestamp");
      }
      expiresAtMs = parsed;
    } else if (input.ttl !== undefined) {
      const ttlSeconds = parseDurationSeconds(input.ttl);
      if (ttlSeconds === null) {
        return yield* invalid(
          "`ttl` must be a positive duration (seconds or e.g. '30m', '24h', '7d')",
        );
      }
      expiresAtMs = nowMs + ttlSeconds * 1_000;
    }

    const once = input.once === true;
    if (input.verify === "none") {
      if (!once) {
        return yield* invalid("`verify: 'none'` is only allowed when `once: true`");
      }
      if (expiresAtMs === null || expiresAtMs - nowMs > MAX_VERIFY_NONE_TTL_SECONDS * 1_000) {
        return yield* invalid(
          `\`verify: 'none'\` requires an expiry (\`ttl\` or \`expiresAt\`) of at most ${MAX_VERIFY_NONE_TTL_SECONDS / 3600} hours`,
        );
      }
    }

    let retentionSeconds = DEFAULT_RETENTION_SECONDS;
    if (input.retention !== undefined) {
      const parsed = parseDurationSeconds(input.retention);
      if (parsed === null || parsed > MAX_RETENTION_SECONDS) {
        return yield* invalid(
          `\`retention\` must be between 1s and ${MAX_RETENTION_SECONDS / 86_400}d`,
        );
      }
      retentionSeconds = parsed;
    }

    let coalesceKey: string | null = null;
    if (input.coalesceKey !== undefined) {
      if (parseCoalescePath(input.coalesceKey) === null) {
        return yield* invalid(
          "`coalesceKey` must be a simple JSON path starting with '$.' (e.g. '$.workflow_run.id')",
        );
      }
      coalesceKey = input.coalesceKey.trim();
    }

    let batch: WebhookBatchConfig | null = null;
    if (input.batch !== undefined) {
      const debounceSeconds = input.batch.debounceSeconds;
      if (
        !Number.isFinite(debounceSeconds) ||
        debounceSeconds <= 0 ||
        debounceSeconds > MAX_BATCH_DEBOUNCE_SECONDS
      ) {
        return yield* invalid(
          `\`batch.debounceSeconds\` must be between 1 and ${MAX_BATCH_DEBOUNCE_SECONDS}`,
        );
      }
      const max = input.batch.max ?? DEFAULT_BATCH_MAX;
      if (!Number.isInteger(max) || max < 1 || max > MAX_BATCH_MAX) {
        return yield* invalid(`\`batch.max\` must be an integer between 1 and ${MAX_BATCH_MAX}`);
      }
      batch = { debounceSeconds: Math.ceil(debounceSeconds), max };
    }

    // Validate the recipient thread exists and is not archived/deleted.
    const environment = yield* environments.resolve(recipient.environmentId);
    const projection = yield* environment.readThread(recipient.threadId).pipe(
      Effect.catchTag("CompanionEnvironmentError", (error) =>
        Effect.fail(
          new CompanionInvalidRequestError({
            message: `The follower thread ${recipient.threadId} was not found in environment ${environment.slug}: ${error.message}`,
            cause: error,
          }),
        ),
      ),
    );
    if (observeProjection(projection).kind === "gone") {
      return yield* invalid(`The follower thread ${recipient.threadId} is archived or deleted`);
    }

    const id = yield* random.uuidV4();
    const token = Base64Url.encode(yield* random.randomBytes(32));
    const tokenEncrypted = yield* encryption.encrypt(token);

    let secret: string | undefined;
    let secretEncrypted: Buffer | null = null;
    if (input.verify === "standard-webhooks") {
      secret = `${STANDARD_WEBHOOK_SECRET_PREFIX}${Base64.encode(yield* random.randomBytes(32))}`;
      secretEncrypted = yield* encryption.encrypt(secret);
    } else if (input.verify !== "none") {
      secret = Hex.encode(yield* random.randomBytes(32));
      secretEncrypted = yield* encryption.encrypt(secret);
    }

    const expiresAt = expiresAtMs === null ? null : iso(expiresAtMs);
    const created = yield* repository.createWithLimit(
      {
        id,
        recipient,
        name,
        tokenEncrypted,
        verifyMode: input.verify,
        secretEncrypted,
        access: input.access,
        once,
        wakeMode: input.wake ?? "queue",
        onSettled: input.onSettled ?? "skip",
        retentionSeconds,
        coalesceKey,
        batch,
        createdAt: iso(nowMs),
        expiresAt,
      },
      MAX_WEBHOOKS_PER_THREAD,
      iso(nowMs),
    );
    clearRateLimits(created.deletedExpiredIds);
    if (!created.created) {
      return yield* invalid(`A thread can have at most ${MAX_WEBHOOKS_PER_THREAD} active webhooks`);
    }

    const url = `${stripTrailingSlash(input.publicOrigin)}/hooks/${id}/${token}`;
    return {
      id,
      url,
      ...(secret === undefined ? {} : { secret }),
      expiresAt,
    } satisfies CreatedWebhook;
  });

  const list = Effect.fn("CompanionWebhooks.list")(function* (recipientInput: ThreadRef) {
    const recipient = yield* checkThreadId(recipientInput);
    const nowMs = yield* Clock.currentTimeMillis;
    const expiredIds = yield* repository.deleteExpired(iso(nowMs));
    clearRateLimits(expiredIds);
    maybeSweepRateWindows(nowMs);
    const rows = yield* repository.listForRecipient(recipient);
    return rows.map(toSummary);
  });

  const remove = Effect.fn("CompanionWebhooks.delete")(function* (
    recipientInput: ThreadRef,
    id: string,
  ) {
    const recipient = yield* checkThreadId(recipientInput);
    const trimmedId = id.trim();
    if (trimmedId.length === 0) {
      return yield* invalid("Webhook id is empty");
    }
    const deleted = yield* repository.deleteForRecipientById(recipient, trimmedId);
    if (deleted) {
      clearRateLimits([trimmedId]);
    }
    return deleted;
  });

  const webhookEventRequestId = (recipient: ThreadRef, hookId: string, eventId: string) =>
    digest
      .digestHex(
        Digest.sha256,
        utf8Encoder.encode(
          ["webhook", recipient.environmentId, recipient.threadId, hookId, eventId].join("\n"),
        ),
      )
      .pipe(Effect.map((hash) => `t3code-gateway-companion:${hash}`));

  const verifyConstantTime = Effect.fn("CompanionWebhooks.verifyConstantTime")(function* (
    left: string,
    right: string,
  ) {
    const leftHash = yield* digest.digest(Digest.sha256, utf8Encoder.encode(left));
    const rightHash = yield* digest.digest(Digest.sha256, utf8Encoder.encode(right));
    return Mac.timingSafeEqual(leftHash, rightHash);
  });

  const verifyStandardWebhook = Effect.fn("CompanionWebhooks.verifyStandardWebhook")(function* (
    secret: string,
    headers: Record<string, string | undefined>,
    rawBody: Uint8Array,
    nowMs: number,
  ) {
    const webhookId = headers["webhook-id"];
    if (webhookId === undefined || webhookId.trim().length === 0) {
      return { ok: false as const, message: "Missing or empty webhook-id header" };
    }
    const webhookTimestamp = headers["webhook-timestamp"];
    if (
      webhookTimestamp === undefined ||
      !STANDARD_WEBHOOK_TIMESTAMP_PATTERN.test(webhookTimestamp)
    ) {
      return { ok: false as const, message: "Missing or malformed webhook-timestamp header" };
    }
    const timestampSec = Number(webhookTimestamp);
    if (!Number.isSafeInteger(timestampSec)) {
      return { ok: false as const, message: "Invalid webhook-timestamp value" };
    }
    const nowSec = Math.floor(nowMs / 1_000);
    if (Math.abs(nowSec - timestampSec) > STANDARD_WEBHOOK_TOLERANCE_SECONDS) {
      return { ok: false as const, message: "Webhook timestamp outside tolerance window" };
    }
    const signatureHeader = headers["webhook-signature"];
    if (signatureHeader === undefined || signatureHeader.trim().length === 0) {
      return { ok: false as const, message: "Missing or empty webhook-signature header" };
    }
    if (!secret.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)) {
      return { ok: false as const, message: "Webhook secret is malformed" };
    }
    const decodedKey = Base64.decode(secret.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length));
    if (Result.isFailure(decodedKey) || decodedKey.success.byteLength === 0) {
      return { ok: false as const, message: "Webhook secret is malformed" };
    }
    const key = yield* Mac.key(Mac.hmacSha256, decodedKey.success);
    const prefix = utf8Encoder.encode(`${webhookId}.${webhookTimestamp}.`);
    const signedPayload = new Uint8Array(prefix.byteLength + rawBody.byteLength);
    signedPayload.set(prefix, 0);
    signedPayload.set(rawBody, prefix.byteLength);

    for (const token of signatureHeader.trim().split(/\s+/)) {
      if (!token.startsWith(STANDARD_WEBHOOK_SIGNATURE_VERSION)) {
        continue;
      }
      const rawSignature = token.slice(STANDARD_WEBHOOK_SIGNATURE_VERSION.length);
      const decodedSignature = Base64.decode(rawSignature);
      if (
        Result.isFailure(decodedSignature) ||
        decodedSignature.success.byteLength !== Mac.hmacSha256.hash.outputLength ||
        Base64.encode(decodedSignature.success) !== rawSignature
      ) {
        continue;
      }
      if (yield* mac.verify(key, decodedSignature.success, signedPayload)) {
        return { ok: true as const };
      }
    }
    return { ok: false as const, message: "Invalid webhook-signature" };
  });

  const verifySignature = Effect.fn("CompanionWebhooks.verifySignature")(function* (
    hook: CompanionWebhookRow,
    headers: Record<string, string | undefined>,
    rawBody: Uint8Array,
    nowMs: number,
  ) {
    if (hook.verifyMode === "none") {
      return { ok: true as const };
    }
    if (hook.secretEncrypted === null) {
      return { ok: false as const, message: "Webhook secret is missing" };
    }
    const secret = yield* encryption.decrypt(hook.secretEncrypted);
    switch (hook.verifyMode) {
      case "bearer": {
        const authHeader = headers["authorization"];
        const match = authHeader === undefined ? null : BEARER_HEADER_PATTERN.exec(authHeader);
        if (match?.[1] === undefined) {
          return { ok: false as const, message: "Missing or malformed Authorization bearer token" };
        }
        const valid = yield* verifyConstantTime(match[1], secret);
        return valid
          ? { ok: true as const }
          : { ok: false as const, message: "Invalid bearer token" };
      }
      case "standard-webhooks":
        return yield* verifyStandardWebhook(secret, headers, rawBody, nowMs);
      case "hmac-sha256": {
        // GitHub-compatible HMAC-SHA256 over the raw body bytes.
        const signatureHeader = headers["x-hub-signature-256"];
        const match =
          signatureHeader === undefined ? null : HMAC_HEADER_PATTERN.exec(signatureHeader);
        if (match?.[1] === undefined) {
          return {
            ok: false as const,
            message: "Missing or malformed X-Hub-Signature-256 header",
          };
        }
        const providedDigest = Hex.decode(match[1]);
        if (Result.isFailure(providedDigest)) {
          return {
            ok: false as const,
            message: "Missing or malformed X-Hub-Signature-256 header",
          };
        }
        const key = yield* Mac.key(Mac.hmacSha256, utf8Encoder.encode(secret));
        const valid = yield* mac.verify(key, providedDigest.success, rawBody);
        return valid
          ? { ok: true as const }
          : { ok: false as const, message: "Invalid X-Hub-Signature-256 signature" };
      }
    }
  });

  const ingest = Effect.fn("CompanionWebhooks.ingest")(function* (input: IngestWebhookInput) {
    if (input.rawBody.byteLength > WEBHOOK_MAX_BODY_BYTES) {
      return { kind: "payload_too_large" } satisfies WebhookIngestOutcome;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    maybeSweepRateWindows(nowMs);
    const hook = yield* repository.findById(input.id);
    if (hook === undefined) {
      return { kind: "not_found" } satisfies WebhookIngestOutcome;
    }
    if (hook.expiresAt !== null) {
      const expiresAtMs = parseIsoMs(hook.expiresAt);
      if (expiresAtMs !== null && expiresAtMs <= nowMs) {
        yield* repository.deleteById(hook.id);
        clearRateLimits([hook.id]);
        return { kind: "not_found" } satisfies WebhookIngestOutcome;
      }
    }

    const expectedToken = yield* encryption.decrypt(hook.tokenEncrypted);
    const tokenOk = yield* verifyConstantTime(input.token, expectedToken);
    if (!tokenOk) {
      return { kind: "not_found" } satisfies WebhookIngestOutcome;
    }

    const lowerHeaders: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(input.headers)) {
      lowerHeaders[k.toLowerCase()] = v;
    }

    // Verify authenticity before counting against the verified rate limit so unverified traffic cannot starve real senders.
    const verified = yield* verifySignature(hook, lowerHeaders, input.rawBody, nowMs);
    if (!verified.ok) {
      const failedRetryAfter = checkWindowLimit(
        failedAuthRateWindows,
        hook.id,
        WEBHOOK_FAILED_AUTH_RATE_LIMIT_MAX,
        nowMs,
      );
      if (failedRetryAfter !== null) {
        return {
          kind: "rate_limited",
          retryAfterSeconds: failedRetryAfter,
        } satisfies WebhookIngestOutcome;
      }
      return { kind: "unauthorized", message: verified.message } satisfies WebhookIngestOutcome;
    }

    const retryAfterSeconds = checkWindowLimit(rateWindows, hook.id, WEBHOOK_RATE_LIMIT_MAX, nowMs);
    if (retryAfterSeconds !== null) {
      return { kind: "rate_limited", retryAfterSeconds } satisfies WebhookIngestOutcome;
    }

    const selectedHeaders = selectWebhookHeaders(lowerHeaders);
    const { payload, truncated, coalesceValue } = buildWebhookPayload(
      input.rawBody,
      lowerHeaders["content-type"],
      hook.coalesceKey,
    );
    const eventId = yield* random.uuidV4();
    const requestId = yield* webhookEventRequestId(hook.recipient, hook.id, eventId);
    const noticePayload: WebhookNoticePayload = {
      kind: "webhook",
      untrustedExternalData: true,
      warning: WEBHOOK_UNTRUSTED_WARNING,
      hookId: hook.id,
      hookName: hook.name,
      receivedAt: iso(nowMs),
      headers: selectedHeaders,
      payload,
      truncated,
    };

    const enqueueEvent = inbox.enqueue({
      recipient: hook.recipient,
      source: "webhook",
      sourceId: hook.id,
      sourceLabel: hook.name,
      kind: "webhook",
      // Namespace user-extracted coalesce keys so they can never collide with expiry summaries (`summary:expired`).
      coalesceKey: coalesceValue === null ? null : `event:${coalesceValue}`,
      payload: noticePayload,
      access: hook.access,
      wakeMode: hook.wakeMode,
      onSettled: hook.onSettled,
      requestId,
      availableAtMs: hook.batch !== null ? nowMs + hook.batch.debounceSeconds * 1_000 : nowMs,
      expiresAtMs: nowMs + hook.retentionSeconds * 1_000,
      batch: hook.batch,
      maxUndeliveredForSource: MAX_UNDELIVERED_EVENTS_PER_HOOK,
      ...(hook.once ? { consumeWebhookId: hook.id } : {}),
    });

    // Consume `once` webhooks atomically in the same transaction as persisting the notice.
    const enqueued = hook.once ? yield* onceLock.withPermit(enqueueEvent) : yield* enqueueEvent;
    if (hook.once) {
      if (enqueued.consumed !== true) {
        return { kind: "not_found" } satisfies WebhookIngestOutcome;
      }
      clearRateLimits([hook.id]);
    }

    return { kind: "accepted", noticeId: enqueued.notice.id } satisfies WebhookIngestOutcome;
  });

  const deleteForRecipientAndClear = (recipient: ThreadRef, operation: string) =>
    repository.deleteForRecipient(recipient).pipe(
      Effect.tap((deletedIds) => Effect.sync(() => clearRateLimits(deletedIds))),
      logDatabaseError(operation),
    );

  const snapshot = Effect.fn("CompanionWebhooks.snapshot")(function* (
    environmentId: string,
    listSnapshot: OrchestrationV2ThreadShellSnapshot,
  ) {
    for (const shell of listSnapshot.archivedThreads) {
      yield* deleteForRecipientAndClear(
        { environmentId, threadId: shell.id },
        "delete archived thread",
      );
    }
  });

  const ingestShell = (environmentId: string, shell: OrchestrationV2ThreadShell) =>
    shell.archivedAt !== null || shell.deletedAt !== null
      ? deleteForRecipientAndClear({ environmentId, threadId: shell.id }, "delete archived thread")
      : Effect.void;

  const forget = (environmentId: string, threadId: string) =>
    deleteForRecipientAndClear({ environmentId, threadId }, "delete removed thread");

  const forgetEnvironment = (environmentId: string) =>
    repository.deleteForEnvironment(environmentId).pipe(
      Effect.tap((deletedIds) => Effect.sync(() => clearRateLimits(deletedIds))),
      logDatabaseError("delete removed environment"),
    );

  const environmentIds = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    maybeSweepRateWindows(nowMs);
    yield* repository.deleteExpired(iso(nowMs)).pipe(
      Effect.tap((deletedIds) => Effect.sync(() => clearRateLimits(deletedIds))),
      logDatabaseError("delete expired"),
    );
    const rows = yield* repository.listAll.pipe(
      Effect.catchTag("DatabaseError", (error) =>
        Effect.logWarning("Could not list companion webhook environments").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as<ReadonlyArray<CompanionWebhookRow>>([]),
        ),
      ),
    );
    const ids = new Set<string>();
    for (const row of rows) {
      ids.add(row.recipient.environmentId);
    }
    return ids as ReadonlySet<string>;
  });

  return CompanionWebhooks.of({
    create,
    list,
    delete: remove,
    ingest,
    snapshot,
    ingestShell,
    forget,
    forgetEnvironment,
    environmentIds,
  });
});

export const layer = Layer.effect(CompanionWebhooks, make);
