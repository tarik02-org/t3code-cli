import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { CompanionWebhooks, WEBHOOK_MAX_BODY_BYTES } from "../companion/webhooks.ts";

export const WEBHOOK_INGEST_ROUTE = "/hooks/:id/:token";

export class BodyTooLargeError extends Schema.TaggedError<BodyTooLargeError>()(
  "BodyTooLargeError",
  {
    limitBytes: Schema.Finite,
  },
) {}

const readCappedBody = (request: HttpServerRequest.HttpServerRequest, limitBytes: number) =>
  Effect.gen(function* () {
    const contentLengthHeader = request.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > limitBytes) {
        return yield* Effect.fail(new BodyTooLargeError({ limitBytes }));
      }
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    yield* Stream.runForEach(request.stream, (chunk) => {
      total += chunk.byteLength;
      if (total > limitBytes) {
        return Effect.fail(new BodyTooLargeError({ limitBytes }));
      }
      chunks.push(chunk);
      return Effect.void;
    });
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  });

export const handleWebhookRequest = (webhooks: CompanionWebhooks["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const id = params.id ?? "";
    const token = params.token ?? "";
    if (id.length === 0 || token.length === 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const rawBody = yield* readCappedBody(request, WEBHOOK_MAX_BODY_BYTES);
    const outcome = yield* webhooks.ingest({
      id,
      token,
      headers: request.headers,
      rawBody,
    });
    switch (outcome.kind) {
      case "accepted":
        return HttpServerResponse.jsonUnsafe(
          { accepted: true, noticeId: outcome.noticeId },
          { status: 202, headers: { "cache-control": "no-store" } },
        );
      case "not_found":
        return HttpServerResponse.text("Not Found", { status: 404 });
      case "unauthorized":
        return HttpServerResponse.jsonUnsafe(
          { error: outcome.message },
          { status: 401, headers: { "cache-control": "no-store" } },
        );
      case "payload_too_large":
        return HttpServerResponse.jsonUnsafe(
          { error: `Payload exceeds ${WEBHOOK_MAX_BODY_BYTES} bytes` },
          { status: 413, headers: { "cache-control": "no-store" } },
        );
      case "rate_limited":
        return HttpServerResponse.jsonUnsafe(
          { error: "Rate limit exceeded" },
          {
            status: 429,
            headers: {
              "cache-control": "no-store",
              "retry-after": String(outcome.retryAfterSeconds),
            },
          },
        );
    }
  }).pipe(
    Effect.catchTags({
      BodyTooLargeError: () =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: `Payload exceeds ${WEBHOOK_MAX_BODY_BYTES} bytes` },
            { status: 413, headers: { "cache-control": "no-store" } },
          ),
        ),
      HttpServerError: () =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: "Could not read request body" },
            { status: 400, headers: { "cache-control": "no-store" } },
          ),
        ),
      DatabaseError: (error) =>
        Effect.logWarning("Webhook ingest failed on database").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as(
            HttpServerResponse.jsonUnsafe(
              { error: "Webhook storage error" },
              { status: 500, headers: { "cache-control": "no-store" } },
            ),
          ),
        ),
      InboxPayloadCodecError: (error) =>
        Effect.logWarning("Webhook ingest failed to encode notice payload").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as(
            HttpServerResponse.jsonUnsafe(
              { error: "Webhook payload encoding error" },
              { status: 500, headers: { "cache-control": "no-store" } },
            ),
          ),
        ),
      SecretEncryptionError: (error) =>
        Effect.logWarning("Webhook ingest failed on secret decryption").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as(
            HttpServerResponse.jsonUnsafe(
              { error: "Webhook verification unavailable" },
              { status: 500, headers: { "cache-control": "no-store" } },
            ),
          ),
        ),
      GatewayCryptoError: (error) =>
        Effect.logWarning("Webhook ingest failed on crypto").pipe(
          Effect.annotateLogs({ reason: error.message }),
          Effect.as(
            HttpServerResponse.jsonUnsafe(
              { error: "Webhook verification unavailable" },
              { status: 500, headers: { "cache-control": "no-store" } },
            ),
          ),
        ),
    }),
  );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const webhooks = yield* CompanionWebhooks;
    yield* router.add("POST", WEBHOOK_INGEST_ROUTE, handleWebhookRequest(webhooks));
  }),
);
