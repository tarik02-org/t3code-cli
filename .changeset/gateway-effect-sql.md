---
"@t3code-gateway/server": patch
---

Replace Drizzle ORM with Effect SQL (`effect/sql` and `@effect/sql-sqlite-node`) for gateway persistence and bundled TypeScript migrations. This version does not open a database created by drizzle-based versions; existing installs need a manual migration.
