import { createHmac } from "node:crypto";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { fromPartial } from "@total-typescript/shoehorn";
import type { McpAccess } from "@t3code-gateway/contracts/schemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@tarik02/t3code-client/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import { configLayer } from "../config.ts";
import { layer as nodeGatewayCryptoLayer } from "../crypto/node-gateway-crypto.ts";
import { layer as secretEncryptionLayer } from "../crypto/secret-encryption.ts";
import { CompanionFollowStoreLive } from "../db/companion-follow-store.ts";
import { CompanionInboxStoreLive } from "../db/companion-inbox-store.ts";
import { CompanionWebhookStoreLive } from "../db/companion-webhook-store.ts";
import { GatewayDatabaseLive } from "../db/database.ts";
import {
  EnvironmentStore,
  type EnvironmentRow,
  EnvironmentStoreLive,
} from "../db/environment-store.ts";
import type { InboxWakeMode } from "./schema.ts";
import { handleWebhookRequest, WEBHOOK_INGEST_ROUTE } from "../http/webhook-routes.ts";
import type { McpCaller } from "../mcp/grants.ts";
import { type CompanionEnvironment, CompanionEnvironments } from "./environments.ts";
import { CompanionUnknownEnvironmentError } from "./error.ts";
import { CompanionFollows, layer as companionFollowsLayer } from "./follows.ts";
import {
  CompanionInbox,
  type InboxNoticePayload,
  layer as companionInboxLayer,
  type WebhookNoticePayload,
} from "./inbox.ts";
import {
  callCompanionTool,
  FOLLOW_TOOL,
  WEBHOOK_CREATE_TOOL,
  WEBHOOK_DELETE_TOOL,
  WEBHOOK_LIST_TOOL,
  YIELD_TOOL,
} from "./tools.ts";
import {
  CompanionWebhooks,
  evaluateCoalescePath,
  layer as companionWebhooksLayer,
  parseCoalescePath,
  WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_NOTICE_PAYLOAD_LIMIT,
  WEBHOOK_RATE_LIMIT_MAX,
} from "./webhooks.ts";
import { wakeMessage } from "./yield.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const at = (ms: number) => DateTime.makeUnsafe(ms);
const recipient = { environmentId: "env-a", threadId: "thread-recipient" };
const target = { environmentId: "env-b", threadId: "thread-target" };
const publicOrigin = "https://gateway.example.com";

const fullAccessCaller: McpCaller = {
  grantId: "grant-1",
  label: "agent",
  access: "full-access",
  environmentIds: null,
};

const readOnlyCaller: McpCaller = {
  grantId: "grant-ro",
  label: "reader",
  access: "read-only",
  environmentIds: null,
};

const envRows: ReadonlyArray<EnvironmentRow> = [
  fromPartial<EnvironmentRow>({ environmentId: recipient.environmentId, slug: "laptop" }),
  fromPartial<EnvironmentRow>({ environmentId: target.environmentId, slug: "build-server" }),
];

interface SentWake {
  readonly environmentId: string;
  readonly threadId: string;
  readonly message: string;
  readonly access: McpAccess;
  readonly wake: InboxWakeMode | undefined;
}

const makeShell = (id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  fromPartial<OrchestrationV2ThreadShell>({
    id,
    status: "completed",
    latestRunId: "run-1",
    latestRunCompletedAt: at(0),
    activeRunId: null,
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestUserMessageAt: at(0),
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    updatedAt: at(0),
    ...overrides,
  });

const makeEnvironments = () => {
  const sent: Array<SentWake> = [];
  const messages = new Map<
    string,
    Array<{
      readonly id: string;
      readonly role: "user" | "assistant";
      readonly text: string;
      readonly runId: string | null;
      readonly createdBy: "user" | "agent";
      readonly createdAt: DateTime.Utc;
    }>
  >([
    [recipient.threadId, []],
    [target.threadId, []],
  ]);
  let offline = false;

  const environment = (environmentId: string): CompanionEnvironment => ({
    environmentId,
    slug: environmentId === recipient.environmentId ? "laptop" : "build-server",
    readThread: (threadId) =>
      Effect.succeed(
        fromPartial<OrchestrationV2ThreadProjection>({
          thread: fromPartial({
            id: threadId,
            title: "Thread",
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
          }),
          runs: [
            fromPartial({
              id: "run-1",
              ordinal: 1,
              status: "running",
              requestedAt: at(0),
              startedAt: at(0),
              completedAt: null,
            }),
          ],
          runtimeRequests: [],
          messages: messages.get(threadId) ?? [],
        }),
      ),
    watchShell: Stream.empty,
    sendAgentMessage: (input) =>
      Effect.sync(() => {
        sent.push({
          environmentId,
          threadId: input.threadId,
          message: input.message,
          access: input.access,
          wake: input.wake,
        });
      }),
  });

  const layer = Layer.succeed(
    CompanionEnvironments,
    CompanionEnvironments.of({
      resolve: (environmentId) =>
        offline && environmentId === recipient.environmentId
          ? Effect.fail(
              new CompanionUnknownEnvironmentError({
                message: "Offline",
                environmentId,
                removed: false,
              }),
            )
          : Effect.succeed(environment(environmentId)),
    }),
  );

  return {
    sent,
    messages,
    setOffline: (value: boolean) => {
      offline = value;
    },
    layer,
  };
};

const makeHarness = () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
    const keyDir = yield* fs.makeTempDirectoryScoped().pipe(Scope.provide(scope));
    const keyFile = `${keyDir}/secret.key`;
    yield* fs.writeFile(keyFile, Buffer.alloc(32, 7));

    const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, nodeGatewayCryptoLayer);
    const config = configLayer.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3_GATEWAY_DATABASE_PATH: ":memory:",
            T3_GATEWAY_SECRET_KEY_FILE: keyFile,
          }),
        ),
      ),
    );
    const dbLayer = GatewayDatabaseLive.pipe(Layer.provide(config), Layer.provide(platform));
    const secrets = secretEncryptionLayer.pipe(Layer.provide(config), Layer.provide(platform));
    const environments = makeEnvironments();

    const repos = Layer.mergeAll(
      EnvironmentStoreLive,
      CompanionFollowStoreLive,
      CompanionInboxStoreLive,
      CompanionWebhookStoreLive,
    ).pipe(Layer.provideMerge(dbLayer));

    const inboxLayer = companionInboxLayer.pipe(
      Layer.provide(environments.layer),
      Layer.provide(repos),
      Layer.provide(platform),
    );
    const followsLayer = companionFollowsLayer.pipe(
      Layer.provide(inboxLayer),
      Layer.provide(environments.layer),
      Layer.provide(repos),
    );
    const webhooksLayer = companionWebhooksLayer.pipe(
      Layer.provide(environments.layer),
      Layer.provide(inboxLayer),
      Layer.provide(repos),
      Layer.provide(secrets),
      Layer.provide(platform),
    );

    const fullLayer = Layer.mergeAll(repos, inboxLayer, followsLayer, webhooksLayer);
    const context = yield* Layer.buildWithScope(fullLayer, scope);

    const runWithContext = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof fullLayer>>) =>
      effect.pipe(Effect.provideContext(context));

    yield* runWithContext(
      Effect.gen(function* () {
        const envRepo = yield* EnvironmentStore;
        for (const [environmentId, slug] of [
          [recipient.environmentId, "laptop"],
          [target.environmentId, "build-server"],
        ] as const) {
          yield* envRepo.createEnvironment({
            environmentId,
            slug,
            label: slug,
            enabled: true,
            mcpEnabled: true,
            endpoint: `https://${slug}.example.com`,
            descriptorJson: "{}",
            browserTokenScopesJson: "[]",
            adminTokenEncrypted: Buffer.from("token"),
            adminTokenExpiresAt: null,
            adminTokenLastCheckedAt: null,
            adminTokenFailureJson: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          });
        }
      }),
    );

    const inbox = yield* runWithContext(CompanionInbox);
    const follows = yield* runWithContext(CompanionFollows);
    const webhooks = yield* runWithContext(CompanionWebhooks);

    yield* Effect.forkIn(inbox.run, scope);
    yield* Effect.forkIn(follows.run, scope);

    const postHook = (
      url: string,
      options: {
        readonly body: string;
        readonly headers?: Record<string, string>;
      },
    ) =>
      Effect.gen(function* () {
        const parsed = new URL(url);
        const match = /^\/hooks\/([^/]+)\/([^/]+)$/.exec(parsed.pathname);
        const id = match?.[1] ?? "";
        const token = match?.[2] ?? "";
        const request = HttpServerRequest.fromWeb(
          new Request(url, {
            method: "POST",
            ...(options.headers === undefined ? {} : { headers: options.headers }),
            body: options.body,
          }),
        );
        const response = yield* handleWebhookRequest(webhooks).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(HttpRouter.RouteContext, {
            params: { id, token },
            route: fromPartial<HttpRouter.Route<unknown, unknown>>({ path: WEBHOOK_INGEST_ROUTE }),
          }),
        );
        const webResponse = HttpServerResponse.toWeb(response);
        return {
          status: webResponse.status,
          headers: webResponse.headers,
          body: yield* Effect.promise(() => webResponse.text()),
        };
      });

    return {
      inbox,
      follows,
      webhooks,
      environments,
      postHook,
      stop: Scope.close(scope, Exit.void),
    };
  });

const pass = (seconds: number) =>
  Effect.forEach(
    Array.from({ length: seconds }),
    () => TestClock.adjust(Duration.seconds(1)).pipe(Effect.andThen(Effect.yieldNow)),
    { discard: true },
  );

const expectWebhookNotice = (notice: InboxNoticePayload | undefined): WebhookNoticePayload => {
  assert.isDefined(notice);
  assert.equal(notice.kind, "webhook");
  if (notice.kind !== "webhook") {
    assert.fail(`Expected webhook notice, got ${notice.kind}`);
  }
  return notice;
};

const signHmac = (secret: string, body: string) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const signStandardWebhook = (secret: string, id: string, timestamp: string, body: string) => {
  const rawKey = Buffer.from(secret.slice("whsec_".length), "base64");
  const digest = createHmac("sha256", rawKey)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`, "utf8"), Buffer.from(body, "utf8")]))
    .digest("base64");
  return `v1,${digest}`;
};

describe("coalesce path helpers", () => {
  it("parses and evaluates simple JSON paths while rejecting unsafe or malformed paths", () => {
    assert.isNotNull(parseCoalescePath("$.workflow_run.id"));
    assert.isNotNull(parseCoalescePath("$.commits[0].id"));
    assert.isNull(parseCoalescePath("workflow_run.id"));
    assert.isNull(parseCoalescePath("$.__proto__.polluted"));
    assert.isNull(parseCoalescePath("$.a..b"));

    assert.equal(
      evaluateCoalescePath({ workflow_run: { id: 12345 } }, "$.workflow_run.id"),
      "12345",
    );
    assert.equal(evaluateCoalescePath({ commits: [{ id: "abc" }] }, "$.commits[0].id"), "abc");
    assert.isNull(evaluateCoalescePath({ workflow_run: {} }, "$.workflow_run.id"));
  });
});

describe("CompanionWebhooks", () => {
  it.effect(
    "enforces access control, verify:none constraints, list redaction, and scoped delete",
    () =>
      Effect.gen(function* () {
        const { follows, inbox, webhooks, stop } = yield* makeHarness();
        try {
          const services = { inbox, webhooks, publicOrigin };

          // Read-only callers cannot create webhooks.
          const roError = yield* callCompanionTool(
            follows,
            readOnlyCaller,
            envRows,
            WEBHOOK_CREATE_TOOL,
            {
              followerEnvironment: "laptop",
              followerThreadId: recipient.threadId,
              verify: "hmac-sha256",
            },
            services,
          ).pipe(Effect.flip);
          assert.isTrue(Predicate.isTagged(roError, "CompanionInvalidRequestError"));

          // verify: "none" requires once: true and ttl <= 24h.
          for (const badArgs of [
            { verify: "none", once: false, ttl: "1h" },
            { verify: "none", once: true },
            { verify: "none", once: true, ttl: "25h" },
          ]) {
            const err = yield* callCompanionTool(
              follows,
              fullAccessCaller,
              envRows,
              WEBHOOK_CREATE_TOOL,
              {
                followerEnvironment: "laptop",
                followerThreadId: recipient.threadId,
                ...badArgs,
              },
              services,
            ).pipe(Effect.flip);
            assert.isTrue(Predicate.isTagged(err, "CompanionInvalidRequestError"));
          }

          // Valid hmac-sha256 webhook creation returns secret once; list never returns secret/token.
          const createdRes = yield* callCompanionTool(
            follows,
            fullAccessCaller,
            envRows,
            WEBHOOK_CREATE_TOOL,
            {
              followerEnvironment: "laptop",
              followerThreadId: recipient.threadId,
              name: "ci-hook",
              verify: "hmac-sha256",
            },
            services,
          );
          const created = createdRes.structuredContent as {
            id: string;
            url: string;
            secret: string;
          };
          assert.isTrue(created.url.startsWith(`${publicOrigin}/hooks/${created.id}/`));
          assert.isAbove(created.secret.length, 32);

          const listedRes = yield* callCompanionTool(
            follows,
            fullAccessCaller,
            envRows,
            WEBHOOK_LIST_TOOL,
            { followerEnvironment: "laptop", followerThreadId: recipient.threadId },
            services,
          );
          const listedText = encodeJson(listedRes.structuredContent);
          assert.include(listedText, created.id);
          assert.notInclude(listedText, created.secret);
          assert.notInclude(listedText, created.url);

          // Another thread cannot delete this thread's webhook.
          const wrongThreadDel = yield* callCompanionTool(
            follows,
            fullAccessCaller,
            envRows,
            WEBHOOK_DELETE_TOOL,
            {
              followerEnvironment: "laptop",
              followerThreadId: "other-thread",
              id: created.id,
            },
            services,
          );
          assert.deepStrictEqual(wrongThreadDel.structuredContent, { deleted: false });

          // Owning thread can delete it.
          const ownDel = yield* callCompanionTool(
            follows,
            fullAccessCaller,
            envRows,
            WEBHOOK_DELETE_TOOL,
            {
              followerEnvironment: "laptop",
              followerThreadId: recipient.threadId,
              id: created.id,
            },
            services,
          );
          assert.deepStrictEqual(ownDel.structuredContent, { deleted: true });
        } finally {
          yield* stop;
        }
      }),
  );

  it.effect(
    "verifies hmac-sha256, bearer, once+none, and delivers untrusted payloads via yield",
    () =>
      Effect.gen(function* () {
        const { inbox, webhooks, environments, postHook, stop } = yield* makeHarness();
        try {
          yield* inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));

          // 1. HMAC-SHA256 webhook
          const hmacHook = yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            name: "github-ci",
            verify: "hmac-sha256",
          });
          const body = encodeJson({ action: "completed", conclusion: "success" });

          // Wrong token -> 404 (does not leak hook existence)
          const badToken = yield* postHook(`${publicOrigin}/hooks/${hmacHook.id}/wrong-token`, {
            body,
            headers: {
              "content-type": "application/json",
              "x-hub-signature-256": signHmac(hmacHook.secret!, body),
            },
          });
          assert.equal(badToken.status, 404);

          // Wrong signature -> 401
          const badSig = yield* postHook(hmacHook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "x-hub-signature-256": "sha256=" + "0".repeat(64),
            },
          });
          assert.equal(badSig.status, 401);

          // Valid signature -> 202 Accepted
          const okHmac = yield* postHook(hmacHook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "x-github-event": "workflow_run",
              "x-hub-signature-256": signHmac(hmacHook.secret!, body),
              authorization: "Bearer should-be-stripped",
            },
          });
          assert.equal(okHmac.status, 202);

          // Wake message is static (never inlines payload).
          yield* pass(2);
          assert.equal(environments.sent.length, 1);
          assert.equal(environments.sent[0]?.message, wakeMessage);

          // Yield returns untrusted webhook notice with selected headers and parsed JSON.
          const drained = yield* inbox.yield(recipient, 10);
          assert.equal(drained.notices.length, 1);
          const notice = expectWebhookNotice(drained.notices[0]);
          assert.isTrue(notice.untrustedExternalData);
          assert.equal(notice.hookId, hmacHook.id);
          assert.equal(notice.hookName, "github-ci");
          assert.equal(notice.headers["x-github-event"], "workflow_run");
          assert.isUndefined(notice.headers["x-hub-signature-256"]);
          assert.isUndefined(notice.headers["authorization"]);
          assert.deepStrictEqual(notice.payload, { action: "completed", conclusion: "success" });
          assert.isFalse(notice.truncated);

          // 2. Bearer webhook
          const bearerHook = yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            verify: "bearer",
          });
          assert.equal(
            (yield* postHook(bearerHook.url, {
              body: "hi",
              headers: { authorization: "Bearer wrong" },
            })).status,
            401,
          );
          assert.equal(
            (yield* postHook(bearerHook.url, {
              body: "plain text event",
              headers: {
                "content-type": "text/plain",
                authorization: `Bearer ${bearerHook.secret!}`,
              },
            })).status,
            202,
          );
          const bearerDrained = yield* inbox.yield(recipient, 10);
          const bearerNotice = expectWebhookNotice(bearerDrained.notices[0]);
          assert.equal(bearerNotice.payload, "plain text event");

          // 3. verify: "none" with once: true deletes itself after first accepted event.
          const onceHook = yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            once: true,
            ttl: "1h",
            verify: "none",
          });
          assert.equal((yield* postHook(onceHook.url, { body: "first" })).status, 202);
          assert.equal((yield* postHook(onceHook.url, { body: "second" })).status, 404);
        } finally {
          yield* stop;
        }
      }),
  );

  it.effect("enforces 413 body cap, notice truncation, and 429 per-hook rate limit", () =>
    Effect.gen(function* () {
      const { inbox, webhooks, postHook, stop } = yield* makeHarness();
      try {
        const hook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
        });
        const auth = {
          authorization: `Bearer ${hook.secret!}`,
          "content-type": "application/json",
        };

        // > 256 KiB -> 413
        const tooBig = yield* postHook(hook.url, {
          body: "x".repeat(WEBHOOK_MAX_BODY_BYTES + 1),
          headers: auth,
        });
        assert.equal(tooBig.status, 413);

        // > 16 KiB but <= 256 KiB -> accepted and truncated in notice
        const mediumBody = encodeJson({ data: "a".repeat(WEBHOOK_NOTICE_PAYLOAD_LIMIT + 500) });
        const medium = yield* postHook(hook.url, { body: mediumBody, headers: auth });
        assert.equal(medium.status, 202);
        const drained = yield* inbox.yield(recipient, 10);
        assert.isTrue(expectWebhookNotice(drained.notices[0]).truncated);

        // Exhaust per-hook rate limit -> 429
        for (let i = 1; i < WEBHOOK_RATE_LIMIT_MAX; i++) {
          const res = yield* postHook(hook.url, { body: `{"n":${i}}`, headers: auth });
          assert.equal(res.status, 202);
        }
        const limited = yield* postHook(hook.url, { body: `{"n":999}`, headers: auth });
        assert.equal(limited.status, 429);
        assert.isNotNull(limited.headers.get("retry-after"));

        // Recovers after the 60s window passes.
        yield* pass(61);
        const recovered = yield* postHook(hook.url, { body: `{"n":1000}`, headers: auth });
        assert.equal(recovered.status, 202);
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect("coalesces undelivered events by coalesceKey and debounces batches up to max", () =>
    Effect.gen(function* () {
      const { inbox, webhooks, environments, postHook, stop } = yield* makeHarness();
      try {
        yield* inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));

        // Coalescing
        const coalesceHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          coalesceKey: "$.workflow_run.id",
        });
        const auth1 = {
          authorization: `Bearer ${coalesceHook.secret!}`,
          "content-type": "application/json",
        };
        assert.equal(
          (yield* postHook(coalesceHook.url, {
            body: encodeJson({ workflow_run: { id: 99 }, status: "queued" }),
            headers: auth1,
          })).status,
          202,
        );
        assert.equal(
          (yield* postHook(coalesceHook.url, {
            body: encodeJson({ workflow_run: { id: 99 }, status: "completed" }),
            headers: auth1,
          })).status,
          202,
        );
        const coalesced = yield* inbox.yield(recipient, 10);
        assert.equal(coalesced.notices.length, 1);
        assert.deepStrictEqual(expectWebhookNotice(coalesced.notices[0]).payload, {
          workflow_run: { id: 99 },
          status: "completed",
        });

        // Debounce batching with max flush
        const batchHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          batch: { debounceSeconds: 6, max: 3 },
        });
        const auth2 = {
          authorization: `Bearer ${batchHook.secret!}`,
          "content-type": "application/json",
        };
        assert.equal(
          (yield* postHook(batchHook.url, { body: `{"n":1}`, headers: auth2 })).status,
          202,
        );
        yield* pass(4);
        assert.equal(environments.sent.length, 0);
        // Second event resets debounce to +6s (t=10s)
        assert.equal(
          (yield* postHook(batchHook.url, { body: `{"n":2}`, headers: auth2 })).status,
          202,
        );
        yield* pass(4);
        assert.equal(environments.sent.length, 0);
        // Third event reaches max=3 and flushes immediately
        assert.equal(
          (yield* postHook(batchHook.url, { body: `{"n":3}`, headers: auth2 })).status,
          202,
        );
        yield* pass(2);
        assert.equal(environments.sent.length, 1);
        const batched = yield* inbox.yield(recipient, 10);
        assert.equal(batched.notices.length, 3);
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect("applies onSettled policies: skip, deliver, and hold", () =>
    Effect.gen(function* () {
      const { inbox, webhooks, environments, postHook, stop } = yield* makeHarness();
      try {
        // Thread is settled.
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { settledOverride: "settled", settledAt: at(0) }),
        );

        // 1. skip: drops event while settled
        const skipHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          onSettled: "skip",
        });
        assert.equal(
          (yield* postHook(skipHook.url, {
            body: "skipped",
            headers: { authorization: `Bearer ${skipHook.secret!}` },
          })).status,
          202,
        );
        yield* pass(4);
        assert.equal(environments.sent.length, 0);

        // Unsettling does NOT revive the skipped event.
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { settledOverride: "active", settledAt: null }),
        );
        yield* pass(4);
        assert.equal(environments.sent.length, 0);

        // Settle again for hold & deliver tests.
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { settledOverride: "settled", settledAt: at(8_000) }),
        );

        // 2. hold: keeps event until thread becomes active again
        const holdHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          onSettled: "hold",
        });
        assert.equal(
          (yield* postHook(holdHook.url, {
            body: "held-event",
            headers: { authorization: `Bearer ${holdHook.secret!}` },
          })).status,
          202,
        );
        yield* pass(4);
        assert.equal(environments.sent.length, 0);

        // Thread becomes active -> held event wakes and drains!
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { settledOverride: "active", settledAt: null }),
        );
        yield* pass(2);
        assert.equal(environments.sent.length, 1);
        const held = yield* inbox.yield(recipient, 10);
        assert.equal(expectWebhookNotice(held.notices[0]).payload, "held-event");

        // 3. deliver: wakes even while settled
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { settledOverride: "settled", settledAt: at(15_000) }),
        );
        const deliverHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          onSettled: "deliver",
        });
        assert.equal(
          (yield* postHook(deliverHook.url, {
            body: "urgent-event",
            headers: { authorization: `Bearer ${deliverHook.secret!}` },
          })).status,
          202,
        );
        yield* pass(2);
        assert.equal(environments.sent.length, 2);
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect(
    "emits one expiry summary notice when undelivered webhook events exceed retention",
    () =>
      Effect.gen(function* () {
        const { inbox, webhooks, environments, postHook, stop } = yield* makeHarness();
        try {
          const hook = yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            name: "deploy-hook",
            verify: "bearer",
            retention: "10s",
            coalesceKey: "$.state",
          });
          // Environment goes offline before events arrive.
          environments.setOffline(true);
          const auth = {
            authorization: `Bearer ${hook.secret!}`,
            "content-type": "application/json",
          };
          assert.equal(
            (yield* postHook(hook.url, { body: encodeJson({ state: "a" }), headers: auth })).status,
            202,
          );
          assert.equal(
            (yield* postHook(hook.url, { body: encodeJson({ state: "b" }), headers: auth })).status,
            202,
          );

          // Advance past retention while offline -> events expire and turn into ONE summary notice.
          yield* pass(12);
          assert.equal(environments.sent.length, 0);

          // A fresh event whose coalesceKey is "summary:expired" must not overwrite the expiry summary.
          assert.equal(
            (yield* postHook(hook.url, {
              body: encodeJson({ state: "summary:expired" }),
              headers: auth,
            })).status,
            202,
          );

          // Environment reconnects -> summary notice + fresh event wake and are drained by yield.
          environments.setOffline(false);
          yield* inbox.snapshot(
            recipient.environmentId,
            fromPartial<OrchestrationV2ThreadShellSnapshot>({
              threads: [makeShell(recipient.threadId)],
              archivedThreads: [],
            }),
          );
          yield* pass(2);
          assert.equal(environments.sent.length, 1);

          const drained = yield* inbox.yield(recipient, 10);
          assert.equal(drained.notices.length, 2);
          assert.deepStrictEqual(drained.notices[0], {
            kind: "webhook_expired",
            hookId: hook.id,
            hookName: "deploy-hook",
            expiredCount: 2,
            message: "2 events from hook deploy-hook expired undelivered",
          });
          assert.equal(drained.notices[1]?.kind, "webhook");
        } finally {
          yield* stop;
        }
      }),
  );

  it.effect("deletes webhooks when their recipient thread is archived", () =>
    Effect.gen(function* () {
      const { webhooks, postHook, stop } = yield* makeHarness();
      try {
        const hook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
        });
        yield* webhooks.ingestShell(
          recipient.environmentId,
          makeShell(recipient.threadId, { archivedAt: at(1_000) }),
        );
        const res = yield* postHook(hook.url, {
          body: "after-archive",
          headers: { authorization: `Bearer ${hook.secret!}` },
        });
        assert.equal(res.status, 404);
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect("supports wake: 'steer' mid-turn on webhooks and gateway_follow_thread", () =>
    Effect.gen(function* () {
      const { follows, inbox, webhooks, environments, postHook, stop } = yield* makeHarness();
      try {
        // Recipient is mid-turn (not yielding).
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { activityRunStatus: "running", status: "running" }),
        );

        // 1. Webhook with wake: "steer" wakes mid-turn with wake: "steer".
        const steerHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          wake: "steer",
        });
        assert.equal(
          (yield* postHook(steerHook.url, {
            body: "steer-now",
            headers: { authorization: `Bearer ${steerHook.secret!}` },
          })).status,
          202,
        );
        yield* pass(2);
        assert.equal(environments.sent.length, 1);
        assert.equal(environments.sent[0]?.wake, "steer");

        // Drain the webhook notice via gateway_yield tool.
        const yielded = yield* callCompanionTool(
          follows,
          fullAccessCaller,
          envRows,
          YIELD_TOOL,
          {
            followerEnvironment: "laptop",
            followerThreadId: recipient.threadId,
            timeoutSeconds: 5,
          },
          { inbox, webhooks, publicOrigin },
        );
        assert.equal(
          (yielded.structuredContent as { notices: Array<{ kind: string }> }).notices[0]?.kind,
          "webhook",
        );

        // 2. Follow with wake: "steer" also wakes mid-turn with wake: "steer".
        yield* callCompanionTool(
          follows,
          fullAccessCaller,
          envRows,
          FOLLOW_TOOL,
          {
            followerEnvironment: "laptop",
            followerThreadId: recipient.threadId,
            environment: "build-server",
            threadId: target.threadId,
            wake: "steer",
          },
          { inbox, webhooks, publicOrigin },
        );
        environments.messages.get(target.threadId)?.push({
          id: "m1",
          role: "assistant",
          text: "TARGET_DONE",
          runId: "run-1",
          createdBy: "agent",
          createdAt: at(2_000),
        });
        yield* follows.ingest(
          target.environmentId,
          makeShell(target.threadId, { status: "completed", latestRunCompletedAt: at(2_000) }),
        );
        yield* pass(12);
        assert.equal(environments.sent.length, 2);
        assert.equal(environments.sent[1]?.wake, "steer");
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect("does not count unverified requests against the hook's verified rate limit", () =>
    Effect.gen(function* () {
      const { webhooks, postHook, stop } = yield* makeHarness();
      try {
        const hook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "hmac-sha256",
        });
        // Flood with unverified requests exceeding WEBHOOK_RATE_LIMIT_MAX.
        for (let i = 0; i < WEBHOOK_RATE_LIMIT_MAX + 5; i++) {
          const res = yield* postHook(hook.url, {
            body: `{"bad":${i}}`,
            headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64) },
          });
          assert.equal(res.status, 401);
        }
        // A properly signed request must still be accepted immediately.
        const body = `{"good":true}`;
        const ok = yield* postHook(hook.url, {
          body,
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": signHmac(hook.secret!, body),
          },
        });
        assert.equal(ok.status, 202);
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect("enforces the per-thread active webhook cap", () =>
    Effect.gen(function* () {
      const { webhooks, stop } = yield* makeHarness();
      try {
        for (let i = 0; i < 50; i++) {
          yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            name: `hook-${i}`,
            verify: "bearer",
          });
        }
        const overCap = yield* Effect.exit(
          webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            name: "hook-51",
            verify: "bearer",
          }),
        );
        assert.isTrue(Exit.isFailure(overCap));
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect("steers mid-turn only when all ready notices in the batch want steer", () =>
    Effect.gen(function* () {
      const { inbox, webhooks, environments, postHook, stop } = yield* makeHarness();
      try {
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { activityRunStatus: "running", status: "running" }),
        );
        const queueHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          wake: "queue",
        });
        const steerHook = yield* webhooks.create({
          recipient,
          access: "full-access",
          publicOrigin,
          verify: "bearer",
          wake: "steer",
        });
        assert.equal(
          (yield* postHook(queueHook.url, {
            body: "queued-event",
            headers: { authorization: `Bearer ${queueHook.secret!}` },
          })).status,
          202,
        );
        assert.equal(
          (yield* postHook(steerHook.url, {
            body: "steer-event",
            headers: { authorization: `Bearer ${steerHook.secret!}` },
          })).status,
          202,
        );
        // Mixed queue + steer batch must NOT steer mid-turn.
        yield* pass(4);
        assert.equal(environments.sent.length, 0);

        // Once the recipient finishes its turn, the mixed batch wakes in queue mode.
        yield* inbox.ingest(
          recipient.environmentId,
          makeShell(recipient.threadId, { activityRunStatus: null, status: "completed" }),
        );
        yield* pass(2);
        assert.equal(environments.sent.length, 1);
        assert.equal(environments.sent[0]?.wake, "queue");
      } finally {
        yield* stop;
      }
    }),
  );

  it.effect(
    "creates standard-webhooks secrets with whsec_ prefix, hides them in list, and delivers verified events via gateway_yield",
    () =>
      Effect.gen(function* () {
        const nowSec = 1_700_000_000;
        yield* TestClock.setTime(nowSec * 1_000);
        const { follows, inbox, webhooks, environments, postHook, stop } = yield* makeHarness();
        try {
          const services = { inbox, webhooks, publicOrigin };
          yield* inbox.ingest(recipient.environmentId, makeShell(recipient.threadId));

          const createdRes = yield* callCompanionTool(
            follows,
            fullAccessCaller,
            envRows,
            WEBHOOK_CREATE_TOOL,
            {
              followerEnvironment: "laptop",
              followerThreadId: recipient.threadId,
              name: "std-hook",
              verify: "standard-webhooks",
            },
            services,
          );
          const created = createdRes.structuredContent as {
            id: string;
            url: string;
            secret: string;
          };
          assert.isTrue(created.secret.startsWith("whsec_"));
          const rawSecretBase64 = created.secret.slice("whsec_".length);
          const decodedSecret = Buffer.from(rawSecretBase64, "base64");
          assert.equal(decodedSecret.byteLength, 32);
          assert.equal(decodedSecret.toString("base64"), rawSecretBase64);

          const listedRes = yield* callCompanionTool(
            follows,
            fullAccessCaller,
            envRows,
            WEBHOOK_LIST_TOOL,
            { followerEnvironment: "laptop", followerThreadId: recipient.threadId },
            services,
          );
          const listedText = encodeJson(listedRes.structuredContent);
          assert.include(listedText, created.id);
          assert.include(listedText, "standard-webhooks");
          assert.notInclude(listedText, created.secret);
          assert.notInclude(listedText, created.url);

          const msgId = "msg_01J9STANDARDWEBHOOK";
          const timestamp = String(nowSec);
          const body = encodeJson({ type: "deployment.ready", id: "dep_123" });
          const res = yield* postHook(created.url, {
            body,
            headers: {
              "content-type": "application/json",
              "webhook-id": msgId,
              "webhook-timestamp": timestamp,
              "webhook-signature": signStandardWebhook(created.secret, msgId, timestamp, body),
            },
          });
          assert.equal(res.status, 202);

          yield* pass(2);
          assert.equal(environments.sent.length, 1);
          assert.equal(environments.sent[0]?.message, wakeMessage);

          const yielded = yield* callCompanionTool(
            follows,
            fullAccessCaller,
            envRows,
            YIELD_TOOL,
            {
              followerEnvironment: "laptop",
              followerThreadId: recipient.threadId,
              timeoutSeconds: 5,
            },
            services,
          );
          const notices = (yielded.structuredContent as { notices: Array<InboxNoticePayload> })
            .notices;
          assert.equal(notices.length, 1);
          const notice = expectWebhookNotice(notices[0]);
          assert.isTrue(notice.untrustedExternalData);
          assert.equal(notice.hookId, created.id);
          assert.equal(notice.hookName, "std-hook");
          assert.equal(notice.headers["webhook-id"], msgId);
          assert.equal(notice.headers["webhook-timestamp"], timestamp);
          assert.isUndefined(notice.headers["webhook-signature"]);
          assert.deepStrictEqual(notice.payload, { type: "deployment.ready", id: "dep_123" });
        } finally {
          yield* stop;
        }
      }),
  );

  it.effect(
    "accepts standard-webhooks requests with rotated signatures and boundary timestamps",
    () =>
      Effect.gen(function* () {
        const nowSec = 1_700_000_000;
        yield* TestClock.setTime(nowSec * 1_000);
        const { webhooks, postHook, stop } = yield* makeHarness();
        try {
          const hook = yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            verify: "standard-webhooks",
          });
          const body = encodeJson({ ok: true });
          const timestamp = String(nowSec);
          const wrongSig = `v1,${Buffer.alloc(32, 0).toString("base64")}`;

          // Multiple v1 signatures (key rotation: wrong + valid)
          const rotated = yield* postHook(hook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "webhook-id": "msg_rotated",
              "webhook-timestamp": timestamp,
              "webhook-signature": `${wrongSig} ${signStandardWebhook(hook.secret!, "msg_rotated", timestamp, body)}`,
            },
          });
          assert.equal(rotated.status, 202);

          // Mixed versions (v2 ignored + v1 valid)
          const mixedVersions = yield* postHook(hook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "webhook-id": "msg_mixed",
              "webhook-timestamp": timestamp,
              "webhook-signature": `v2,other-signature ${signStandardWebhook(hook.secret!, "msg_mixed", timestamp, body)}`,
            },
          });
          assert.equal(mixedVersions.status, 202);

          // Malformed v1 token followed by valid v1 token
          const malformedThenValid = yield* postHook(hook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "webhook-id": "msg_malformed_then_valid",
              "webhook-timestamp": timestamp,
              "webhook-signature": `v1,not!base64 ${signStandardWebhook(hook.secret!, "msg_malformed_then_valid", timestamp, body)}`,
            },
          });
          assert.equal(malformedThenValid.status, 202);

          // Exact tolerance boundaries (-300s and +300s)
          for (const boundarySec of [nowSec - 300, nowSec + 300]) {
            const ts = String(boundarySec);
            const id = `msg_boundary_${boundarySec}`;
            const res = yield* postHook(hook.url, {
              body,
              headers: {
                "content-type": "application/json",
                "webhook-id": id,
                "webhook-timestamp": ts,
                "webhook-signature": signStandardWebhook(hook.secret!, id, ts, body),
              },
            });
            assert.equal(res.status, 202);
          }
        } finally {
          yield* stop;
        }
      }),
  );

  it.effect(
    "rejects invalid standard-webhooks requests with 401 without consuming a once hook or verified rate limit",
    () =>
      Effect.gen(function* () {
        const nowSec = 1_700_000_000;
        yield* TestClock.setTime(nowSec * 1_000);
        const { webhooks, postHook, stop } = yield* makeHarness();
        try {
          const onceHook = yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            once: true,
            verify: "standard-webhooks",
          });
          const body = encodeJson({ event: "invoice.paid" });
          const validTs = String(nowSec);
          const validId = "msg_valid";
          const validSig = signStandardWebhook(onceHook.secret!, validId, validTs, body);
          const wrongSig = `v1,${Buffer.alloc(32, 9).toString("base64")}`;

          const invalidCases: ReadonlyArray<{
            readonly label: string;
            readonly body: string;
            readonly headers: Record<string, string>;
          }> = [
            {
              label: "missing webhook-id",
              body,
              headers: { "webhook-timestamp": validTs, "webhook-signature": validSig },
            },
            {
              label: "whitespace-only webhook-id",
              body,
              headers: {
                "webhook-id": "   ",
                "webhook-timestamp": validTs,
                "webhook-signature": signStandardWebhook(onceHook.secret!, "   ", validTs, body),
              },
            },
            {
              label: "missing webhook-timestamp",
              body,
              headers: { "webhook-id": validId, "webhook-signature": validSig },
            },
            {
              label: "non-numeric webhook-timestamp",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": "not-a-number",
                "webhook-signature": signStandardWebhook(
                  onceHook.secret!,
                  validId,
                  "not-a-number",
                  body,
                ),
              },
            },
            {
              label: "float webhook-timestamp",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": `${nowSec}.5`,
                "webhook-signature": signStandardWebhook(
                  onceHook.secret!,
                  validId,
                  `${nowSec}.5`,
                  body,
                ),
              },
            },
            {
              label: "negative webhook-timestamp",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": "-100",
                "webhook-signature": signStandardWebhook(onceHook.secret!, validId, "-100", body),
              },
            },
            {
              label: "expired timestamp (>300s old)",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": String(nowSec - 301),
                "webhook-signature": signStandardWebhook(
                  onceHook.secret!,
                  validId,
                  String(nowSec - 301),
                  body,
                ),
              },
            },
            {
              label: "future timestamp (>300s ahead)",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": String(nowSec + 301),
                "webhook-signature": signStandardWebhook(
                  onceHook.secret!,
                  validId,
                  String(nowSec + 301),
                  body,
                ),
              },
            },
            {
              label: "missing webhook-signature",
              body,
              headers: { "webhook-id": validId, "webhook-timestamp": validTs },
            },
            {
              label: "wrong signature",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": validTs,
                "webhook-signature": wrongSig,
              },
            },
            {
              label: "non-base64 signature",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": validTs,
                "webhook-signature": "v1,not-valid-base64!!!",
              },
            },
            {
              label: "wrong-length base64 signature",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": validTs,
                "webhook-signature": `v1,${Buffer.from("short").toString("base64")}`,
              },
            },
            {
              label: "tampered body",
              body: encodeJson({ event: "invoice.tampered" }),
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": validTs,
                "webhook-signature": validSig,
              },
            },
            {
              label: "non-v1 only signature",
              body,
              headers: {
                "webhook-id": validId,
                "webhook-timestamp": validTs,
                "webhook-signature": validSig.replace(/^v1,/, "v2,"),
              },
            },
          ];

          for (const testCase of invalidCases) {
            const res = yield* postHook(onceHook.url, {
              body: testCase.body,
              headers: testCase.headers,
            });
            assert.equal(res.status, 401, `expected 401 for ${testCase.label}`);
          }

          // None of the 401s consumed the once: true hook; a valid request still succeeds once.
          const accepted = yield* postHook(onceHook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "webhook-id": validId,
              "webhook-timestamp": validTs,
              "webhook-signature": validSig,
            },
          });
          assert.equal(accepted.status, 202);

          // Now the once hook is consumed.
          const afterConsume = yield* postHook(onceHook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "webhook-id": validId,
              "webhook-timestamp": validTs,
              "webhook-signature": validSig,
            },
          });
          assert.equal(afterConsume.status, 404);

          // Failed auth counts against failedAuthRateWindows, not verified rateWindows.
          const rateHook = yield* webhooks.create({
            recipient,
            access: "full-access",
            publicOrigin,
            verify: "standard-webhooks",
          });
          for (let i = 0; i < WEBHOOK_RATE_LIMIT_MAX + 5; i++) {
            const bad = yield* postHook(rateHook.url, {
              body,
              headers: {
                "webhook-id": `msg_bad_${i}`,
                "webhook-timestamp": validTs,
                "webhook-signature": wrongSig,
              },
            });
            assert.equal(bad.status, 401);
          }
          const okAfterFlood = yield* postHook(rateHook.url, {
            body,
            headers: {
              "content-type": "application/json",
              "webhook-id": "msg_good",
              "webhook-timestamp": validTs,
              "webhook-signature": signStandardWebhook(rateHook.secret!, "msg_good", validTs, body),
            },
          });
          assert.equal(okAfterFlood.status, 202);
        } finally {
          yield* stop;
        }
      }),
  );
});
