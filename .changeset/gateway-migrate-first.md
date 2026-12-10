---
"@t3code-gateway/server": patch
---

The gateway migrates its database before any service reads it, so it starts on a database from an earlier version instead of failing on the missing `companion_follows` table.
