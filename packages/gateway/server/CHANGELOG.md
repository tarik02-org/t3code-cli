# @t3code-gateway/server

## 0.9.0

### Minor Changes

- 862e494: Add companion webhooks (`gateway_webhook_create`, `gateway_webhook_list`, `gateway_webhook_delete`) and public `POST /hooks/:id/:token` ingest that delivers untrusted external events through the per-thread inbox (supporting HMAC-SHA256, bearer, and short-lived one-shot verification, coalescing, debounce batching, settled-thread policies, and retention expiry summaries), plus `wake: "queue" | "steer"` on both webhooks and `gateway_follow_thread`.
- 53f482e: The MCP relay lets agent threads follow each other across environments: `gateway_follow_thread` follows a thread on any environment the connection reaches, `gateway_yield` returns a notice each time its turn ends or it asks something, and a follower outside `gateway_yield` is woken with one queued message. `gateway_unfollow_thread` ends a follow. Follows survive a restart.
- 220755c: link managed environments to each other: pick an access for a pair on the **Links** page and the gateway links it to the other at its public URL, with a pairing code it mints there, at the access chosen. The gateway links again before a link expires, after the other environment's slug changes, or when it expires; unlinks when the pair is turned off or the other environment removed; and retries environments that are down every 15 minutes.
- 12ed9e4: Move to Node 26 (26.13.1, as T3 Code itself): `t3cli` now asks for Node 26 or later, and the gateway image runs on `node:26.13.1-alpine3.24`.
- b8aa1b6: T3 Code web keeps environments added through the gateway: adding one opens T3 Code's own pairing page, so T3 Code holds a DPoP session it renews instead of a bearer token that expires. Environment routes now pass the public host to the environment, which DPoP needs. The Web column shows whether an install renews or expires; click "Expires" to pair it again.

### Patch Changes

- 43e4d49: follow each environment's client sessions through T3 Code's client runtime
- 4226293: Route companion notices through a durable per-thread SQLite inbox so notices persist across restarts and offline environments before `gateway_yield` drains them.
- a7675cd: update Effect to 4.2.0, the bundled t3cli to the latest T3 Code main, and the web app's TanStack and Vite React plugin
- 93b5842: Replace Drizzle ORM with Effect SQL (`effect/sql` and `@effect/sql-sqlite-node`) for gateway persistence and bundled TypeScript migrations. This version does not open a database created by drizzle-based versions; existing installs need a manual migration.
- 54e4401: Allow new or coalesced pending companion inbox notices to wake a recipient thread again once a previous wake's turn completes (or after a 2-minute in-flight grace window), so a single undrained `woken` notice can no longer block all subsequent wakes indefinitely.
- 37021c5: The gateway migrates its database before any service reads it, so it starts on a database from an earlier version instead of failing on the missing `companion_follows` table.
- b8fa9cf: Add Standard Webhooks v1 (`verify: "standard-webhooks"`) support to companion webhooks, generating `whsec_<base64>` secrets and verifying `webhook-id`, `webhook-timestamp` (5-minute replay tolerance), and space-delimited `v1,<base64>` `webhook-signature` headers.
- 4b1fa93: errors keep what failed: a secret that cannot be decrypted or a crypto failure reports itself instead of passing as a database error, a malformed request body to the REST API answers 400 instead of 500, a failed login hash answers 500 instead of 401, and failures the gateway recovers from (rejected relay tokens it cannot drop, T3 Code Web storage and GitHub errors) are logged with their cause
- e0e5df4: Require explicit `all: true` on `gateway_unfollow_thread` to unfollow every thread (instead of wiping all follows when `threadId` is omitted) and reject unknown properties (`onExcessProperty: "error"` / `additionalProperties: false`) across all companion MCP tools.
- Updated dependencies [9e34379]
- Updated dependencies [405a34e]
  - @tarik02/t3code-client@0.1.0
  - @t3code-gateway/contracts@0.9.0

## 0.8.1

### Patch Changes

- ac4a782: Support T3 Code's v5 IndexedDB schema by opening existing catalog databases at their current version
  and adding the `query` cache store (with its `environment-updated` index) on initialization and
  cleanup. Update bundled T3 Code Web to `v0.1.13` (stable) and `v0.1.14-nightly.20261127.5332`
  (nightly), move the container image to Node 24.22.3 and Traefik 3.8.0, and refresh workspace and
  Nix dependencies.
- @t3code-gateway/contracts@0.8.1

## 0.8.0

### Minor Changes

- a7aaa4b: Fix "Environment returned invalid JSON" on the Sessions page for current T3 Code nightlies, which removed
  `GET /api/auth/clients`. The gateway now keeps one auth-access WebSocket subscription per enabled environment
  (through `t3code-cli`), caches the reported client sessions in a new `environment_client_sessions` table, and
  serves the Sessions page from that cache, so it still lists sessions while an environment is unreachable.
  Admin token checks and rotation use `GET /api/auth/session` and the token's own session id instead of the
  removed list. Effect is updated to 4.1.2.

### Patch Changes

- @t3code-gateway/contracts@0.8.0

## 0.7.4

### Patch Changes

- c3c5e89: Update drizzle to v1.0.0-rc.5 and use its built-in Effect `node:sqlite` driver instead of the local one. The
  local drizzle-orm patch is gone, since its Effect 4 fixes are now upstream. The database now runs in WAL mode
  with a 5-second busy timeout.
- 0e098ac: Stop rotating MCP OAuth refresh tokens. A refresh now returns a new access token and the same
  refresh token, which stays valid until its original 90-day expiry or revocation, so a client that
  loses a refresh reply can retry instead of being signed out.
- 0beda70: Update bundled t3 code web nightly to v0.1.8-nightly.20261109.4392
- 6e121ea: Update dependencies: refresh the lockfile (Tailwind CSS 4.3.5 and other in-range updates), move the
  container image to Node 24.22.2, and update GitHub Actions. `@effect/platform-node-shared` is now pinned
  to the Effect release so lockfile refreshes cannot pull a build that needs a newer Effect.
- @t3code-gateway/contracts@0.7.4

## 0.7.3

### Patch Changes

- 0acd0eb: Serve relayed MCP tools from a stale-while-revalidate cache so an unavailable environment never
  blocks tool discovery. Successful listings refresh daily in the background, while failures retain
  stale tools and retry after five minutes.
- b4b1e09: Update dependency @modelcontextprotocol/sdk to v1.32.2
- edc1849: Update bundled t3 code web nightly to v0.1.8-nightly.20261104.4192
- 2c609be: Update bundled t3 code web stable to v0.1.7
- ca38f55: Update dependency traefik/traefik to v3.7.17
- @t3code-gateway/contracts@0.7.3

## 0.7.2

### Patch Changes

- a5d8e25: Serve the hosted T3 Code web app again. The `client/` in upstream's CLI tarballs expects to be
  served by the T3 Code server and failed with "Primary environment request failed during
  fetch-session-state (HTTP 404)". The gateway now downloads `T3-Code-Web-<version>.zip` from
  `tarik02-org/t3code-web-builds`, which builds upstream's hosted web app from each release. Builds
  downloaded from earlier sources are removed on startup.
- @t3code-gateway/contracts@0.7.2

## 0.7.1

### Patch Changes

- b35e20a: Build the image on Node 24.22.0. The Alpine 3.24 update left the image on `node:24.13.1-alpine3.24`,
  which doesn't exist, so the 0.7.0 image never published.
- @t3code-gateway/contracts@0.7.1

## 0.7.0

### Minor Changes

- 7608652: Take T3 Code Web from upstream `pingdotgg/t3code` instead of the `tarik02-org/t3code` fork. The
  gateway now unpacks the web app from the release's `t3-<version>-linux-x64.tar.gz` CLI tarball and
  checks it against the SHA-256 digest GitHub reports. On startup it deletes builds downloaded from
  the fork, whose calendar versions would outrank upstream's, and clears pins to versions that are no
  longer installed.

### Patch Changes

- 604796f: Run on stable Effect 4 instead of the 4.0 betas.
- 3ffc569: Request `settings:write` and `source-control:write` with the pairing code that signs the MCP relay in
  with full access. T3 Code now requires them for full-access MCP clients and refused the approval,
  using the code up.
- 0af1b7b: Accept any environment slug on relayed MCP tools instead of an enum. The enum listed only the
  environments whose tool listing succeeded, so a model couldn't call the others.
- 65ad4ec: Update alpine docker tag to v3.24
- b31c994: Update docker/dockerfile docker tag to v1.28
- b05cf98: Update dependency just-containers/s6-overlay to v3.2.3.2
- 3346ba2: Update dependency lucide-react to v1
- 98b27e2: Update react monorepo to v19.3.1
- 583858d: Update dependency @tanstack/react-query to v5.104.4
- df9580e: Update tanstack-router monorepo
- 13c0c98: Update dependency traefik/traefik to v3.7.15
- @t3code-gateway/contracts@0.7.0

## 0.6.0

### Minor Changes

- e889548: Support T3 Code's granular permissions. This requires T3 Code `2026.9.701-nightly.20261007.551` or
  newer.

  - Browser tokens now ask for T3 Code's standard client permissions (files, diffs, settings,
    providers, previews, terminals, source control, diagnostics), and the pairing dialog lists all of
    them.
  - A migration adds the permissions that T3 Code used to imply to each environment's saved scope
    list, so existing environments keep the access they had.
  - Admin tokens must hold the new permissions. Environments paired before this change show "pair
    again" until they are re-paired.
  - Client sessions show their full permissions.
  - The bundled nightly T3 Code Web is now `2026.9.701-nightly.20261008.553`.
  - The nightly update channel only takes nightly releases (not canary or preview builds) and picks
    the highest version.
  - The MCP relay hides `t3_identity`, which needs a calling thread.
  - Relay agents can attach files: `t3_attachment_prepare_upload` now returns an upload address on the
    gateway, which passes the upload to the environment that signed it.
  - Removing an environment from T3 Code Web also removes the LAN and tailnet routes T3 Code learned
    through the gateway. Once no route is left, its cached data is cleared too.
  - Unreadable saved environments are no longer overwritten.

### Patch Changes

- 97f7873: Fix MCP relay attachment uploads, which returned 404 for every real upload because the gateway's
  router drops path segments longer than 100 characters.
- Updated dependencies [e889548]
  - @t3code-gateway/contracts@0.6.0

## 0.5.0

### Minor Changes

- a935b94: Add a Sessions page listing every environment's authorized clients in one table, with search, last
  connection, expiry and revoke. The gateway's own sessions (its admin token and its MCP sign-ins) are
  marked, hidden by default and cannot be revoked from the page.
- 81d7762: Turn MCP on or off per environment. The `MCP` column is now a switch, also in the edit dialog, on by
  default. Turning it off removes the environment from the relay and signs the gateway out of it;
  turning it on needs nothing, the gateway signs in when an agent first uses it. A failing sign-in
  shows as a red dot next to the switch.

### Patch Changes

- Updated dependencies [a935b94]
- Updated dependencies [81d7762]
  - @t3code-gateway/contracts@0.5.0

## 0.4.0

### Minor Changes

- b8c711f: Relay T3 Code's MCP tools through the gateway's own `/mcp`. Clients authenticate with gateway
  tokens (`t3gw_…`) that name an access level and the environments they reach. Every tool gets an
  `environment` argument, `gateway_list_environments` lists the reachable ones, and tools that only
  work inside a T3 thread are hidden. New RPCs create, list and revoke tokens and show the gateway's
  sign-in to each environment.
- ed2f55e: Let MCP clients sign in to the gateway with OAuth. The gateway publishes OAuth discovery metadata,
  registers clients dynamically (stateless, sealed client ids), and sends the browser to a new consent
  page where a signed-in admin picks the access level and environments. Clients get one-hour access
  tokens and rotating 90-day refresh tokens. Login now returns to the admin page it interrupted.
- d3da415: Sign the gateway in to each environment's MCP server for the upcoming MCP relay. The gateway gets
  `mcp-client` tokens through T3 Code's MCP OAuth with its admin token, without a browser, stores
  them encrypted per access level, rotates them a week before they expire, and revokes them when an
  environment is removed.

### Patch Changes

- d3da415: Stop asking T3 Code for the `review:write` scope, which it never grants to pairing credentials. Admin
  token rotation no longer fails its scope check on current T3 Code builds, and stored browser token
  scopes drop it so catalog tokens can be minted again.
- Updated dependencies [b8c711f]
- Updated dependencies [ed2f55e]
- Updated dependencies [d3da415]
- Updated dependencies [d3da415]
  - @t3code-gateway/contracts@0.4.0

## 0.3.1

### Patch Changes

- @t3code-gateway/contracts@0.3.1

## 0.3.0

### Minor Changes

- e3a3dba: Support a GitHub token for T3 Code Web update checks. Set it in the admin UI (T3 Code Versions)
  or with `T3_GATEWAY_GITHUB_TOKEN` during deployment; the UI value wins when both are set. The UI
  value is encrypted at rest with the gateway secret key, like environment tokens. A token
  with no scopes is enough and raises the GitHub API quota from 60 to 5,000 requests per hour.

### Patch Changes

- b34e765: Fix T3 Code Web updates failing with "Could not install the T3 Code Web update". The release
  archive nests everything under a `dist/` directory, and the entry for that directory itself
  resolved to the extraction directory, so the first write of every download hit `EISDIR` and
  left an empty staging directory behind. Directory entries are now skipped.
- Updated dependencies [e3a3dba]
  - @t3code-gateway/contracts@0.3.0

## 0.2.0

### Minor Changes

- 3554454: Support bundled stable and nightly T3 Code Web versions, with pinning, garbage collection, opt-in GitHub updates, and version management in the admin UI.

### Patch Changes

- Updated dependencies [3554454]
  - @t3code-gateway/contracts@0.2.0

## 0.1.4

### Patch Changes

- bf536be: rotate environment admin tokens before expiry and show their maintenance status
- Updated dependencies [bf536be]
  - @t3code-gateway/contracts@0.1.4

## 0.1.3

### Patch Changes

- 8bf770b: Allow environment edits without reconnecting when the endpoint is unchanged, and support replacing pairing credentials from the edit form.
- Updated dependencies [8bf770b]
  - @t3code-gateway/contracts@0.1.3

## 0.1.2

### Patch Changes

- 5f81b11: Update the bundled T3 Code web dist to the latest nightly.
- Updated dependencies [5f81b11]
  - @t3code-gateway/contracts@0.1.2

## 0.1.1

### Patch Changes

- 4dcacee: publish releases and container images from version tags
  - @t3code-gateway/contracts@0.1.1

## 0.1.0

### Minor Changes

- 784e370: Initial T3 Code Gateway release.

### Patch Changes

- db5a1df: Bundle the pinned T3 Code web dist in published container images.
- d79fa6d: Disable host header forwarding for gateway-generated environment services.
- 54ec104: Fix gateway session cookie lifetime to match the configured session TTL.
- 040154a: Store the T3 Code catalog bootstrap document as JSON for the bundled web app.
- ff5cda1: Remember pairing labels, submit pairing forms with Enter, add an Open action, cap QR codes at 320px, and hide Web controls when the bundled WebUI is unavailable.
- caccae4: Gate bundled T3 Code pages behind gateway login, move browser catalog injection to a manual admin action, route admin environment operations through Effect RPC, and clean up the admin browser-install flow with toast feedback and schema-backed catalog parsing.
- f46bc0c: Allow deployments to disable the T3 Code web UI, make bundled Traefik optional in one image, and reduce the published image size.
- 7f60299: Refactor gateway persistence into database-backed auth and environment repositories.
- d25b903: Update the bundled T3 Code web dist to the latest nightly.
- 0bd879f: Update the pinned bundled T3 Code web dist.
- bad79ff: Use node:sqlite for gateway persistence to avoid packaging native SQLite addons.
- Updated dependencies [db5a1df]
- Updated dependencies [ff5cda1]
- Updated dependencies [784e370]
- Updated dependencies [caccae4]
- Updated dependencies [d25b903]
- Updated dependencies [0bd879f]
  - @t3code-gateway/contracts@0.1.0
