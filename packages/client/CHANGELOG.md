# @tarik02/t3code-client

## 0.1.0

### Minor Changes

- 9e34379: First release: T3 Code's own client runtime for Node, which t3cli and T3 Code Gateway are built on. Its entry points are client-runtime's modules under their upstream names (`connection`, `rpc`, `operations`, `authorization`, `environment`, `errors`, `platform`, `state/*`) and T3 Code's `contracts`, plus `node`, the Node host that runs them (`layer`, `registerBearerEnvironment`, `NodeSqliteClient`).

### Patch Changes

- 405a34e: errors keep their types: `NodeHostDpop.DpopKeyError`'s `cause` is the `CryptoError` or `SchemaError` that made the key fail instead of `unknown`; t3cli warns on stderr when it cannot detach from a background `thread handoff` or `thread callback` process or cannot write the handoff log, instead of ignoring it
