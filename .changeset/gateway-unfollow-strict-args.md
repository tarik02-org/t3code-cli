---
"@t3code-gateway/server": patch
---

Require explicit `all: true` on `gateway_unfollow_thread` to unfollow every thread (instead of wiping all follows when `threadId` is omitted) and reject unknown properties (`onExcessProperty: "error"` / `additionalProperties: false`) across all companion MCP tools.
