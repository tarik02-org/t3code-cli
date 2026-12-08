---
"@tarik02/t3code-client": minor
---

First release: T3 Code's own client runtime for Node, which t3cli and T3 Code Gateway are built on. Its entry points are client-runtime's modules under their upstream names (`connection`, `rpc`, `operations`, `authorization`, `environment`, `errors`, `platform`, `state/*`) and T3 Code's `contracts`, plus `node`, the Node host that runs them (`layer`, `registerBearerEnvironment`, `NodeSqliteClient`).
