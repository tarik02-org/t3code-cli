# t3code-tools

Tools around [T3 Code](https://t3code.dev):

- [`packages/cli`](packages/cli/README.md): `t3cli`, a non-interactive CLI for T3 Code, published to npm as [`t3code-cli`](https://www.npmjs.com/package/t3code-cli) and released as single executables.
- [`packages/gateway`](packages/gateway/README.md): T3 Code Gateway, which manages several self-hosted T3 Code environments behind one entry point.
- `packages/client`: the T3 Code client both of them share (connections, auth, RPC, orchestration, the server's HTTP API). Private; the CLI bundles it.
- `packages/ci`: the tools this repository's workflows run.
- [`skills/t3code-cli`](skills/t3code-cli/SKILL.md): an agent skill for operating `t3cli`, installed with `npx skills add tarik02-org/t3code-tools`.

See [CONTRIBUTING.md](CONTRIBUTING.md) to work on them.
