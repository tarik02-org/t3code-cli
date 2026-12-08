# @tarik02/t3code-client

An [Effect](https://effect.website) client for [T3 Code](https://t3code.dev) servers: connections, auth, RPC and orchestration, over T3 Code's own client runtime and contracts. [`t3cli`](https://github.com/tarik02-org/t3code-tools/tree/master/packages/cli) and T3 Code Gateway are built on it.

It bundles the parts of T3 Code it uses, so the only dependencies are `effect` and `@effect/platform-node`, as ranges a host shares.

## Modules

| Import                                 | What it holds                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `@tarik02/t3code-client/connection`    | A connection to one server: `T3CodeConnectionProvider`, `makeT3CodeClient`, the RPC layer |
| `@tarik02/t3code-client/node`          | The Node HTTP and WebSocket layers a connection runs on, and T3 Code's `NodeSqliteClient` |
| `@tarik02/t3code-client/rpc`           | The WebSocket RPC session and its operations                                              |
| `@tarik02/t3code-client/orchestration` | `T3CodeOrchestration`: projects, threads and their snapshots                              |
| `@tarik02/t3code-client/auth`          | Pairing (`T3CodeAuthPairing`) and the auth transport                                      |
| `@tarik02/t3code-client/state`         | T3 Code's own thread state helpers: pending requests, snoozing, workflows                 |
| `@tarik02/t3code-client/domain`        | Thread lifecycle, model configuration and their errors                                    |
| `@tarik02/t3code-client/url`           | Server URL helpers                                                                        |
| `@tarik02/t3code-client/contracts`     | T3 Code's contracts (schemas and types)                                                   |

Pairing accepts T3 client presentation metadata. Automation clients should identify themselves as bots, with a label users recognize in T3 Code (`clientMetadata: { label, deviceType: "bot", os }`).
