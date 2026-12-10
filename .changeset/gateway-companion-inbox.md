---
"@t3code-gateway/server": patch
---

Route companion notices through a durable per-thread SQLite inbox so notices persist across restarts and offline environments before `gateway_yield` drains them.
