# @t3code-tools/client

An [Effect](https://effect.website) client for [T3 Code](https://t3code.dev) servers: connections, auth, RPC, orchestration and the server's HTTP API. [`t3cli`](https://github.com/tarik02-org/t3code-tools/tree/master/packages/cli) and T3 Code Gateway are built on it.

It bundles the parts of T3 Code it uses, so the only dependencies are `effect` and `@effect/platform-node`, as ranges a host shares.

## Modules

| Import                               | What it holds                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `@t3code-tools/client/connection`    | A connection to one server: `T3CodeConnectionProvider`, `makeT3CodeClient`, the RPC layer  |
| `@t3code-tools/client/node`          | The Node HTTP and WebSocket layers a connection runs on                                    |
| `@t3code-tools/client/rpc`           | The WebSocket RPC session and its operations                                               |
| `@t3code-tools/client/orchestration` | `T3Orchestration`: projects, threads and their snapshots                                   |
| `@t3code-tools/client/auth`          | Pairing (`T3AuthPairing`) and the auth transport                                           |
| `@t3code-tools/client/server-api`    | The HTTP API an admin token drives: descriptor, sessions, pairing credentials, MCP clients |
| `@t3code-tools/client/domain`        | Thread lifecycle, model configuration and their errors                                     |
| `@t3code-tools/client/url`           | Server URL helpers                                                                         |
| `@t3code-tools/client/contracts`     | T3 Code's contracts (schemas and types)                                                    |

Pairing accepts T3 client presentation metadata. Automation clients should identify themselves as bots, with a label users recognize in T3 Code (`clientMetadata: { label, deviceType: "bot", os }`).

`T3Orchestration.watchShellSnapshots()` emits the initial shell snapshot and a reduced snapshot for each later project or thread event. A new full snapshot resets the reducer after reconnects.
