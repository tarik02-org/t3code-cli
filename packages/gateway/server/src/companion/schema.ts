import * as Schema from "effect/Schema";

export const InboxNoticeSource = Schema.Literals(["follow", "webhook"]);
export type InboxNoticeSource = typeof InboxNoticeSource.Type;

export const InboxDeliveryState = Schema.Literals(["pending", "woken", "delivered", "expired"]);
export type InboxDeliveryState = typeof InboxDeliveryState.Type;

export const InboxWakeMode = Schema.Literals(["queue", "steer"]);
export type InboxWakeMode = typeof InboxWakeMode.Type;

export const InboxOnSettled = Schema.Literals(["skip", "deliver", "hold"]);
export type InboxOnSettled = typeof InboxOnSettled.Type;

export const WebhookVerifyMode = Schema.Literals([
  "none",
  "standard-webhooks",
  "hmac-sha256",
  "bearer",
]);
export type WebhookVerifyMode = typeof WebhookVerifyMode.Type;
