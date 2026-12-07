# contributing

## setup

```sh
pnpm install
```

Requires Node.js 24 and pnpm 10.

## dependencies

Versions live in the `catalog` of `pnpm-workspace.yaml`; manifests say `"catalog:"`, and publishing
writes the real versions. The exceptions are `effect` and `@effect/platform-node` in the CLI, kept
as `^` ranges so hosts that use t3cli as a library share one Effect. `pnpm sync-upstream` keeps
them and the upstream-synced catalog entries in step with T3 Code.

## checks

Run the checks before opening a pull request:

```sh
pnpm check
pnpm typecheck
pnpm build
```

Useful focused commands:

```sh
pnpm format:check
pnpm lint
pnpm release:check
```

Use `pnpm format` and `pnpm lint:fix` for mechanical fixes.

## gateway

The gateway lives in `packages/gateway` and builds against the CLI from this repo. Run its checks
from that directory; `pnpm build` there builds the CLI first:

```sh
cd packages/gateway
pnpm fmt:check
pnpm typecheck
pnpm lint
pnpm build
```

Gateway changes take a changeset for `@t3code-gateway/server` (its packages version together). A
release tags `gateway-v<version>`, which builds and publishes the container image.

## testing

- Prefer pure `it()` tests for logic with no service dependencies.
- Use `it.layer(ConfigPlatformLayer)` for config/auth tests that need filesystem, path, and crypto only — not full `NodeServices.layer`.
- Colocate tests as `{module}.test.ts` next to `{module}.ts`; shared fixtures use `{module}.test-utils.ts` in the same directory.
- Keep feature code grouped under its module (e.g. `config/credential/cipher.ts`, `config/url/error.ts`) with sibling-only `index.ts` barrels — no standalone `error/` directories, but each feature owns an `error.ts` when needed.
- Top-level module files use the module name (e.g. `config/config.ts` for `T3Config`, `config/error.ts` for shared config errors).
- Use `it.layer(ConfigPlatformLayer)` for config/auth tests that need filesystem, path, and crypto only — not full `NodeServices.layer`.
- Use `CliRuntime.layerTest()` for cwd fixtures and `config/env/env.test-utils.ts` for `HOME`.
- Split tests by module/concern; keep integration files under ~120 lines when possible.
- Reserve full app-layer smoke tests for CLI routing and end-to-end wiring only.

## pull requests

Keep changes scoped and small. Include user-facing README updates when command behavior changes.

Use short, lowercase commit and pull request titles.
