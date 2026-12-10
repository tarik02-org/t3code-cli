# T3 Code Gateway

T3 Code Gateway manages multiple self-hosted T3 Code environments behind one public entry point.
It provides an admin UI, optional T3 Code Web, Traefik routes, encrypted environment credentials,
pairing links, client session controls, and one MCP server that relays every environment.

Normal T3 Code traffic goes directly from Traefik to each configured environment. The gateway only
manages configuration, credentials, and access.

## Screenshots

### Environment management

![Gateway admin showing example environments](docs/screenshots/admin-environments.png)

![Add environment dialog](docs/screenshots/add-environment.png)

![Edit environment dialog](docs/screenshots/edit-environment.png)

### Linked environments

![Links between environments](docs/screenshots/environment-links.png)

### T3 Code Web

![Add an environment to T3 Code Web](docs/screenshots/web-enrollment.png)

### Pairing and access

![Pairing link permissions](docs/screenshots/pairing-link.png)

![Authorized clients](docs/screenshots/authorized-clients.png)

See [the screenshot package](packages/screenshots/README.md) to regenerate them.

## Run

Images are published to `ghcr.io/tarik02-org/t3code-tools/gateway`.

```sh
docker run \
  --name t3code-gateway \
  --restart unless-stopped \
  -p 8787:8787 \
  -v t3code-gateway-data:/data \
  -e T3_GATEWAY_PUBLIC_BASE_DOMAIN=code.example.com \
  ghcr.io/tarik02-org/t3code-tools/gateway:<version>
```

Open `/admin/login`. On first start, the gateway logs the generated password for the `admin` user.

The image includes both stable and nightly T3 Code Web builds from
[t3code-web-builds](https://github.com/tarik02-org/t3code-web-builds), which builds the hosted web
app from each [pingdotgg/t3code](https://github.com/pingdotgg/t3code) release unchanged. After signing in, use the `T3 Code
Versions` button to switch channels, pin versions, collect unused downloads, enable automatic
updates, or check for an update immediately.
GitHub-backed automatic updates are disabled by default; downloaded builds are stored in the gateway
data volume. Set `T3_GATEWAY_T3CODE_WEB_REPOSITORY` to take releases from a fork that publishes the
same `T3-Code-Web-<version>.zip` assets.

Update checks call the GitHub API, which allows 60 unauthenticated requests per hour per IP. Set a
token with no scopes in the `T3 Code Versions` dialog, or pass `T3_GATEWAY_GITHUB_TOKEN` to the
container (for example from a secret), to raise the quota to 5,000 requests per hour. The dialog
value is encrypted at rest with the gateway secret key, like environment tokens. When both are
set, the admin UI value wins; clearing it falls back to the environment variable.

Use an external Traefik instance with `/data/traefik/environments.yml`, or enable the bundled one
with `T3_GATEWAY_BUNDLED_TRAEFIK_ENABLED=true` and expose ports `80` and `443`.

## MCP relay

Agents connect to `https://<gateway host>/mcp` once and reach every environment they are allowed
to. Every T3 Code tool gets an `environment` argument naming the environment it runs in, and
`gateway_list_environments` lists them. The `Connections` page in the admin UI shows setup for
common agents and the connected agents; the `MCP` column on `Environments` shows the gateway's own
sign-in to each environment.

- Agents that support MCP OAuth sign in with just the URL. An admin approves them in the browser
  and picks their access level and environments.
- Other agents use a token created on the `Connections` page, sent as `Authorization: Bearer <token>`.

T3 Code enforces the access level itself: the gateway signs in to each environment once per access
level in use and relays every call with the matching credential. Environments need a T3 Code build
with MCP OAuth for outside agents (pingdotgg/t3code#16336).

### Following threads

Threads coordinate across environments through three relay tools. `gateway_follow_thread` makes
one thread follow another; both are named by environment slug and thread id, and both
environments must be ones the connection reaches. Each time the followed thread's turn ends, or it
waits on a question or an approval, the follower gets a notice from `gateway_yield` with the
turn's answer or the open request. A follower that is not inside `gateway_yield` is woken with one
queued `t3_thread_send` message, sent at the connection's access level, so that level must allow
sending messages. `gateway_unfollow_thread` ends a follow; archiving either thread or removing its
environment ends it too.

The gateway keeps a shell stream open, with its admin token, to each environment a follow has a
thread on. Follows are stored in the gateway database, so a turn that ends while the gateway is
down is reported after it starts again.

OAuth URLs come from the request, so the proxy in front of the gateway must pass `Host` (or
`X-Forwarded-Host`) and `X-Forwarded-Proto`. Behind a proxy that reports the wrong scheme (for
example a TLS-terminating CDN in front of a plain-HTTP hop), set `T3_GATEWAY_PUBLIC_URL` to the
gateway's public origin.

## Development

```sh
pnpm install
pnpm build
```

## License

MIT
