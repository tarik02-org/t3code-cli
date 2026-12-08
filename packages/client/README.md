# @tarik02/t3code-client

[T3 Code](https://t3code.dev)'s own client runtime (`@t3tools/client-runtime`, the one its web and mobile apps run on), packaged for Node with the [Effect](https://effect.website) host it needs there. [`t3cli`](https://github.com/tarik02-org/t3code-tools/tree/master/packages/cli) and T3 Code Gateway are built on it.

It bundles the parts of T3 Code it uses, so its only dependency is `effect`, as a range a host shares.

## Modules

Every module but `node` is T3 Code's own, under its upstream name.

| Import                                 | What it holds                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `@tarik02/t3code-client/node`          | The Node host: `layer` (client-runtime's connection stack), `registerBearerEnvironment`, `NodeSqliteClient` |
| `@tarik02/t3code-client/connection`    | `Connection`, `EnvironmentRegistry`, connection targets, registrations and errors                           |
| `@tarik02/t3code-client/rpc`           | Requests and subscriptions in an environment: `request`, `subscribe`, the HTTP API clients                  |
| `@tarik02/t3code-client/operations`    | Commands: creating and updating projects and threads, sending turns, approvals                              |
| `@tarik02/t3code-client/authorization` | Pairing, bearer sessions, WebSocket tickets                                                                 |
| `@tarik02/t3code-client/environment`   | Environment descriptors and endpoint URLs                                                                   |
| `@tarik02/t3code-client/errors`        | Shared error types                                                                                          |
| `@tarik02/t3code-client/platform`      | The services a host provides: persistence, capabilities, platform environments                              |
| `@tarik02/t3code-client/state/*`       | Shell, threads, thread streams, projections, execution, models, server config and helpers                   |
| `@tarik02/t3code-client/contracts`     | T3 Code's contracts (schemas and types)                                                                     |

## Use

```ts
import { EnvironmentRegistry } from "@tarik02/t3code-client/connection";
import { WS_METHODS } from "@tarik02/t3code-client/contracts";
import * as NodeHost from "@tarik02/t3code-client/node";
import { request } from "@tarik02/t3code-client/rpc";
import * as Effect from "effect/Effect";

const program = Effect.gen(function* () {
  const environmentId = yield* NodeHost.registerBearerEnvironment({ httpBaseUrl, token });
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  return yield* registry.run(environmentId, request(WS_METHODS.serverGetConfig, {}));
}).pipe(Effect.provide(NodeHost.layer({ clientMetadata: { label: "my-bot", deviceType: "bot" } })));
```

The registry connects every registered environment and reconnects it when it drops. A request fails while its environment has no session, so wait for `connected` in `registry.stateChanges` first. Registered environments live in memory unless a host passes its own `catalog`.

Pairing accepts T3 client presentation metadata. Automation clients should identify themselves as bots, with a label users recognize in T3 Code (`clientMetadata: { label, deviceType: "bot", os }`).
