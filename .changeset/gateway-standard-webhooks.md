---
"@t3code-gateway/server": patch
---

Add Standard Webhooks v1 (`verify: "standard-webhooks"`) support to companion webhooks, generating `whsec_<base64>` secrets and verifying `webhook-id`, `webhook-timestamp` (5-minute replay tolerance), and space-delimited `v1,<base64>` `webhook-signature` headers.
