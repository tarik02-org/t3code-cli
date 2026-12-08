# contributing

## setup

```sh
pnpm install
```

Requires Node.js 26 (`.node-version`) and pnpm 10.

## layout

- `packages/cli`: the `t3code-cli` npm package, a command only: one bundled `dist/bin.js`.
  `vite.sea.config.ts` describes the single executable, which `pnpm build:sea` at the root builds.
- `packages/client`: `@tarik02/t3code-client`, the library. In the workspace its `exports` point at
  `src`, so the CLI and gateway use it from source; `publishConfig.exports` points a published
  package at `dist`. Its `pnpm build` patches upstream declarations (`scripts/upstream-declarations`),
  typechecks them and packs `dist`, upstream bundled in. Code that talks to a T3 Code server and has
  no terminal or argv concerns belongs here.
- `packages/gateway`: the gateway.
- `packages/ci`: the workflows' tools.
- `upstream-t3code`: the T3 Code submodule, which `pnpm sync-upstream` moves.

## dependencies

Versions live in the `catalog` of `pnpm-workspace.yaml`; manifests say `"catalog:"`, and publishing
writes the real versions. The exceptions are `effect` and `@effect/platform-node` in `packages/client`, kept
as `^` ranges so hosts that use it share one Effect. `pnpm sync-upstream` keeps
them and the upstream-synced catalog entries in step with T3 Code.

## checks

Run the checks before opening a pull request:

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Use `pnpm format` and `pnpm lint:fix` for mechanical fixes.

## upstream

`pnpm sync-upstream` synchronizes dependency versions and patches with the current
`upstream-t3code` revision. `--target` updates the submodule first; it accepts `stable`, `nightly`,
`main`, a version such as `0.0.31` or `v0.0.31`, or a Git ref or commit.

## gateway

The gateway lives in `packages/gateway` and uses `packages/client` from source. Run its checks
from that directory:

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
- Use `CliRuntime.layerTest()` for cwd fixtures and `config/env/env.test-utils.ts` for `HOME` (in `packages/cli`).
- Split tests by module/concern; keep integration files under ~120 lines when possible.
- Reserve full app-layer smoke tests for CLI routing and end-to-end wiring only.

## pull requests

Keep changes scoped and small. Include user-facing README updates when command behavior changes.

Use short, lowercase commit and pull request titles.
