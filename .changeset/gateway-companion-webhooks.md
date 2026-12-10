---
"@t3code-gateway/server": minor
---

Add companion webhooks (`gateway_webhook_create`, `gateway_webhook_list`, `gateway_webhook_delete`) and public `POST /hooks/:id/:token` ingest that delivers untrusted external events through the per-thread inbox (supporting HMAC-SHA256, bearer, and short-lived one-shot verification, coalescing, debounce batching, settled-thread policies, and retention expiry summaries), plus `wake: "queue" | "steer"` on both webhooks and `gateway_follow_thread`.
