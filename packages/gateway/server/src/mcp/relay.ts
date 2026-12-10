import { McpAccess } from "@t3code-gateway/contracts/schemas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import * as Clock from "effect/Clock";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { EnvironmentRepository, type EnvironmentRow } from "../db/environment-repository.ts";
import { joinBaseUrl } from "../environments/urls.ts";
import { GATEWAY_VERSION } from "../version.ts";
import type { McpCaller } from "./grants.ts";
import { McpUpstreamCredentials } from "./upstream-credentials.ts";

const ENVIRONMENT_ARGUMENT = "environment";
const MCP_ACCESS_LEVELS = McpAccess.literals;
const LIST_ENVIRONMENTS_TOOL = "gateway_list_environments";
const TOOL_CACHE_REVALIDATE_MS = 24 * 60 * 60 * 1_000;
const TOOL_CACHE_UNAVAILABLE_RETRY_MS = 5 * 60 * 1_000;
const UPSTREAM_TOOL_DISCOVERY_TIMEOUT_MS = 10_000;
// `t3_thread_wait` holds a call open for as long as the agent asks; the agent's own client bounds it.
const UPSTREAM_CALL_TIMEOUT_MS = 60 * 60 * 1_000;

/**
 * T3 Code tools that act for a calling thread. A relay client has none, so
 * T3 Code refuses every call; listing them would only invite failures.
 */
const callerThreadTools = new Set([
  "create_threads",
  "delegate_task",
  "request_secret",
  "t3_identity",
  "task_cancel",
  "task_status",
  "t3_worktree_handoff",
  "t3_worktree_status",
]);
const callerThreadToolPrefixes = ["device_", "html_", "preview_", "t3_preview_"];

const ATTACHMENT_UPLOAD_TOOL = "t3_attachment_prepare_upload";
const UPSTREAM_ATTACHMENT_UPLOAD_PREFIX = "/api/attachments/upload/";
// A signed upload token is `<base64url claims>.<base64url signature>`; nothing else reaches the environment.
const UPLOAD_TOKEN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Where a relay client posts an upload: the gateway, which passes it to the environment that signed it. */
// The token is a wildcard: the router drops path parameters over 100 characters, and tokens run longer.
export const RELAY_ATTACHMENT_UPLOAD_ROUTE = "/mcp/environments/:slug/attachments/upload/*";

const relayAttachmentUploadPath = (slug: string, token: string) =>
  `/mcp/environments/${encodeURIComponent(slug)}/attachments/upload/${token}`;

const UploadUrlResult = Schema.StructWithRest(Schema.Struct({ relativeUrl: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
const decodeUploadUrlResult = Schema.decodeUnknownOption(UploadUrlResult);
const decodeUploadUrlResultJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(UploadUrlResult),
);

/**
 * T3 Code tells the agent to post the upload to `relativeUrl` on the MCP
 * server's origin, which for a relay client is the gateway. Points it at the
 * gateway's upload route for the environment.
 */
const withRelayedUploadUrl = (slug: string, result: CallToolResult): CallToolResult => {
  const rewrite = (value: typeof UploadUrlResult.Type) => {
    if (!value.relativeUrl.startsWith(UPSTREAM_ATTACHMENT_UPLOAD_PREFIX)) {
      return value;
    }
    const token = value.relativeUrl.slice(UPSTREAM_ATTACHMENT_UPLOAD_PREFIX.length);
    return UPLOAD_TOKEN_PATTERN.test(token)
      ? { ...value, relativeUrl: relayAttachmentUploadPath(slug, token) }
      : value;
  };
  const structuredContent = Option.match(decodeUploadUrlResult(result.structuredContent), {
    onNone: () => result.structuredContent,
    onSome: rewrite,
  });
  return {
    ...result,
    ...(structuredContent === undefined ? {} : { structuredContent }),
    content: result.content.map((block) =>
      block.type !== "text"
        ? block
        : Option.match(decodeUploadUrlResultJson(block.text), {
            onNone: () => block,
            onSome: (value) => ({ ...block, text: JSON.stringify(rewrite(value)) }),
          }),
    ),
  };
};

/** An attachment upload's body, streamed through to the environment unread. */
export interface AttachmentUpload {
  readonly body: Stream.Stream<Uint8Array, HttpServerError.HttpServerError>;
  readonly contentType: string | undefined;
  readonly contentLength: number | undefined;
}

const notFound = HttpServerResponse.text("Not Found", { status: 404 });

const isRelayedTool = (name: string) =>
  !callerThreadTools.has(name) &&
  !callerThreadToolPrefixes.some((prefix) => name.startsWith(prefix));

const INSTRUCTIONS = [
  "This server relays T3 Code environments through T3 Code Gateway.",
  `Every T3 Code tool takes an \`${ENVIRONMENT_ARGUMENT}\` argument naming the environment it runs in;`,
  `\`${LIST_ENVIRONMENTS_TOOL}\` lists the environments this connection reaches.`,
].join(" ");

/**
 * A JSON-RPC error for the relay client. The SDK server sends `code` and
 * `message` as they are; `McpError` would prefix its message a second time.
 */
class RelayRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Passes an environment's JSON-RPC error on without the prefix its `McpError` added. */
const fromUpstream = (error: McpError) =>
  new RelayRpcError(error.code, error.message.replace(/^MCP error -?\d+: /, ""), error.data);

export class McpRelayError extends Schema.TaggedError<McpRelayError>()("McpRelayError", {
  message: Schema.String,
  // The MCP SDK rejects with whatever its transport threw.
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const relayError = (cause: unknown, fallback: string) =>
  new McpRelayError({ message: cause instanceof Error ? cause.message : fallback, cause });

/** The message of an Effect failure, for an MCP reply. */
const failureMessage = (cause: Cause.Cause<{ readonly message: string }>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => "The gateway failed to reach the environment",
    onSome: (error) => error.message,
  });

const toolError = (message: string): CallToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

/** Session expiry and token rejection end an upstream client; anything else is the call's own outcome. */
const isStaleConnection = (error: unknown) =>
  error instanceof StreamableHTTPError && (error.code === 401 || error.code === 404);

const clientKey = (environment: EnvironmentRow, access: McpAccess) =>
  `${environment.environmentId}\u0000${environment.endpoint}\u0000${access}`;

/** A shared upstream client; an evicted one closes once its last call finishes. */
interface PooledClient {
  readonly client: Promise<Client>;
  inFlight: number;
  evicted: boolean;
}

const closeIfIdle = (pooled: PooledClient) => {
  if (pooled.evicted && pooled.inFlight === 0) {
    // Best effort: an evicted client is already out of the pool, and a failed connect has no
    // session left to close.
    void pooled.client.then((connected) => connected.close()).catch(() => undefined);
  }
};

interface CachedTools {
  readonly tools: ReadonlyArray<Tool>;
  readonly availability: "available" | "unavailable";
  readonly revalidateAfter: number;
  refreshing: boolean;
}

// No slug enum: it would leave out every environment whose tool listing failed and go stale as
// environments change. callTool validates the slug and names the reachable ones instead.
const withEnvironmentArgument = (tool: Tool): Tool => ({
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      [ENVIRONMENT_ARGUMENT]: {
        type: "string",
        description: `Slug of the T3 Code environment to run in. \`${LIST_ENVIRONMENTS_TOOL}\` lists them.`,
      },
      ...tool.inputSchema.properties,
    },
    required: [ENVIRONMENT_ARGUMENT, ...(tool.inputSchema.required ?? [])],
  },
});

const listEnvironmentsTool: Tool = {
  name: LIST_ENVIRONMENTS_TOOL,
  title: "List T3 Code environments",
  description:
    "List the T3 Code environments this connection reaches, with the slug every other tool takes.",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
};

export class McpRelay extends Context.Service<
  McpRelay,
  {
    /** Answers one streamable-HTTP MCP request for an authenticated caller. */
    readonly handle: (
      request: Request,
      caller: McpCaller,
    ) => Effect.Effect<Response, McpRelayError>;
    /**
     * Passes an attachment upload to the environment that signed its token.
     * The signed token is the upload's only credential, as it is in T3 Code.
     */
    readonly uploadAttachment: (
      slug: string,
      token: string,
      upload: AttachmentUpload,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, McpRelayError>;
  }
>()("@t3code-gateway/server/mcp/relay/McpRelay") {}

export const make = Effect.gen(function* () {
  const environments = yield* EnvironmentRepository;
  const credentials = yield* McpUpstreamCredentials;
  const httpClient = yield* HttpClient.HttpClient;
  const upstreamClients = new Map<string, PooledClient>();
  const toolCache = new Map<string, CachedTools>();
  const context = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(context);
  const runExit = Effect.runPromiseExitWith(context);

  const runToken = async (effect: Effect.Effect<string, { readonly message: string }>) => {
    const exit = await runExit(effect);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    throw new Error(failureMessage(exit.cause));
  };

  const connect = async (environment: EnvironmentRow, access: McpAccess) => {
    let connecting = true;
    const transport = new StreamableHTTPClientTransport(
      new URL(joinBaseUrl(environment.endpoint, "/mcp")),
      {
        // Asks for the token on every request, so rotation needs no reconnect.
        fetch: async (url, init) => {
          const token = await runToken(credentials.ensure(environment.environmentId, access));
          const headers = new Headers(init?.headers);
          headers.set("authorization", `Bearer ${token}`);
          const requestInit: RequestInit = { ...init, headers };
          if (connecting) {
            const signals = [AbortSignal.timeout(UPSTREAM_TOOL_DISCOVERY_TIMEOUT_MS)];
            if (init?.signal != null) {
              signals.push(init.signal);
            }
            requestInit.signal = AbortSignal.any(signals);
          }
          // @effect-diagnostics-next-line globalFetch:off -- the SDK transport takes a fetch function.
          const response = await fetch(url, requestInit);
          if (response.status === 401) {
            await run(
              credentials.invalidate(environment.environmentId, access, token).pipe(
                // The 401 reaches the SDK either way; a token left stored is rejected again.
                Effect.catchTags({
                  DatabaseError: (error) =>
                    Effect.logWarning("Could not drop rejected MCP relay token").pipe(
                      Effect.annotateLogs({
                        environmentId: environment.environmentId,
                        reason: error.message,
                      }),
                    ),
                  SecretEncryptionError: (error) =>
                    Effect.logWarning("Could not drop rejected MCP relay token").pipe(
                      Effect.annotateLogs({
                        environmentId: environment.environmentId,
                        reason: error.message,
                      }),
                    ),
                }),
              ),
            );
          }
          return response;
        },
      },
    );
    const client = new Client({ name: "t3code-gateway", version: GATEWAY_VERSION });
    // The SDK's own transport declares `sessionId?: string`, which `exactOptionalPropertyTypes` rejects for `Transport`.
    try {
      await client.connect(transport as Transport);
    } finally {
      connecting = false;
    }
    return client;
  };

  // Eviction leaves other callers' calls running: closing the client would cancel them all.
  const evict = (key: string, pooled: PooledClient) => {
    if (upstreamClients.get(key) === pooled) {
      upstreamClients.delete(key);
    }
    pooled.evicted = true;
    closeIfIdle(pooled);
  };

  const pooledClient = (key: string, environment: EnvironmentRow, access: McpAccess) => {
    const existing = upstreamClients.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const pooled: PooledClient = {
      client: connect(environment, access),
      inFlight: 0,
      evicted: false,
    };
    // A failed connect must not stay pooled, or every later call fails with its error.
    pooled.client.catch(() => evict(key, pooled));
    upstreamClients.set(key, pooled);
    return pooled;
  };

  /** Drops state for environments that were removed, disabled or moved to another endpoint. */
  const pruneUpstreams = (rows: ReadonlyArray<EnvironmentRow>) => {
    const live = new Set(
      rows
        .filter((row) => row.enabled && row.mcpEnabled)
        .flatMap((row) => MCP_ACCESS_LEVELS.map((access) => clientKey(row, access))),
    );
    for (const [key, pooled] of upstreamClients) {
      if (!live.has(key)) {
        evict(key, pooled);
      }
    }
    for (const key of toolCache.keys()) {
      if (!live.has(key)) {
        toolCache.delete(key);
      }
    }
  };

  /** Runs `use` on a pooled client; a stale session or rejected token reconnects once. */
  const withUpstream = <A>(
    environment: EnvironmentRow,
    access: McpAccess,
    use: (client: Client) => Promise<A>,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const key = clientKey(environment, access);
        for (let attempt = 0; ; attempt++) {
          const pooled = pooledClient(key, environment, access);
          pooled.inFlight++;
          try {
            return await use(await pooled.client);
          } catch (error) {
            // A tool error is the call's outcome; anything else may have broken the client.
            if (!(error instanceof McpError) || error.code === ErrorCode.ConnectionClosed) {
              evict(key, pooled);
            }
            // The environment never ran a call it answered 401 or 404 to, so retrying is safe.
            if (attempt === 0 && isStaleConnection(error)) {
              continue;
            }
            throw error;
          } finally {
            pooled.inFlight--;
            closeIfIdle(pooled);
          }
        }
      },
      catch: (cause) =>
        cause instanceof McpError
          ? fromUpstream(cause)
          : relayError(cause, "The environment did not answer"),
    });

  const callerEnvironments = (caller: McpCaller) =>
    environments.listEnvironments.pipe(
      Effect.tap((rows) => Effect.sync(() => pruneUpstreams(rows))),
      Effect.map((rows) =>
        rows.filter(
          (row) =>
            row.enabled &&
            row.mcpEnabled &&
            (caller.environmentIds === null || caller.environmentIds.includes(row.environmentId)),
        ),
      ),
      Effect.mapError(
        (error) =>
          new McpRelayError({
            message: `Could not load environments: ${error.message}`,
            cause: error,
          }),
      ),
    );

  const fetchEnvironmentTools = (environment: EnvironmentRow, access: McpAccess) =>
    withUpstream(environment, access, async (client) => {
      const tools: Array<Tool> = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor === undefined ? {} : { cursor }, {
          timeout: UPSTREAM_TOOL_DISCOVERY_TIMEOUT_MS,
        });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    });

  const revalidateEnvironmentTools = (
    environment: EnvironmentRow,
    access: McpAccess,
    cacheKey: string,
    cached: CachedTools,
  ) => {
    cached.refreshing = true;
    void runExit(fetchEnvironmentTools(environment, access)).then(async (exit) => {
      if (toolCache.get(cacheKey) !== cached) {
        return;
      }
      const now = await run(Clock.currentTimeMillis);
      if (Exit.isSuccess(exit)) {
        toolCache.set(cacheKey, {
          tools: exit.value,
          availability: "available",
          revalidateAfter: now + TOOL_CACHE_REVALIDATE_MS,
          refreshing: false,
        });
        return;
      }
      toolCache.set(cacheKey, {
        tools: cached.tools,
        availability: "unavailable",
        revalidateAfter: now + TOOL_CACHE_UNAVAILABLE_RETRY_MS,
        refreshing: false,
      });
      void run(
        Effect.logWarning("Could not revalidate MCP tools of environment").pipe(
          Effect.annotateLogs({
            environmentId: environment.environmentId,
            reason: failureMessage(exit.cause),
          }),
        ),
      );
    });
  };

  const environmentTools = (environment: EnvironmentRow, access: McpAccess) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cacheKey = clientKey(environment, access);
      let cached = toolCache.get(cacheKey);
      if (cached === undefined) {
        cached = {
          tools: [],
          availability: "unavailable",
          revalidateAfter: now,
          refreshing: false,
        };
        toolCache.set(cacheKey, cached);
      }
      if (!cached.refreshing && now >= cached.revalidateAfter) {
        revalidateEnvironmentTools(environment, access, cacheKey, cached);
      }
      return cached.tools;
    });

  const listTools = (caller: McpCaller) =>
    Effect.gen(function* () {
      const reachable = yield* callerEnvironments(caller);
      const listed = yield* Effect.forEach(reachable, (environment) =>
        environmentTools(environment, caller.access),
      );

      const byName = new Map<string, Tool>();
      for (const tools of listed) {
        for (const tool of tools) {
          if (isRelayedTool(tool.name) && !byName.has(tool.name)) {
            byName.set(tool.name, tool);
          }
        }
      }
      return [listEnvironmentsTool, ...[...byName.values()].map(withEnvironmentArgument)];
    });

  const listEnvironments = (caller: McpCaller) =>
    callerEnvironments(caller).pipe(
      Effect.map((rows): CallToolResult => {
        const listed = rows.map((row) => ({ slug: row.slug, label: row.label }));
        return {
          content: [{ type: "text", text: JSON.stringify(listed, null, 2) }],
          structuredContent: { environments: listed },
        };
      }),
    );

  const callTool = (
    caller: McpCaller,
    name: string,
    args: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Effect.Effect<CallToolResult, RelayRpcError | McpRelayError> =>
    Effect.gen(function* () {
      if (name === LIST_ENVIRONMENTS_TOOL) {
        return yield* listEnvironments(caller);
      }
      if (!isRelayedTool(name)) {
        return yield* Effect.fail(
          new RelayRpcError(
            ErrorCode.InvalidParams,
            `Tool ${name} is not available through the gateway`,
          ),
        );
      }
      const { [ENVIRONMENT_ARGUMENT]: slug, ...forwarded } = args ?? {};
      if (typeof slug !== "string") {
        return yield* Effect.fail(
          new RelayRpcError(
            ErrorCode.InvalidParams,
            `Missing required argument ${ENVIRONMENT_ARGUMENT}`,
          ),
        );
      }
      const reachable = yield* callerEnvironments(caller);
      const environment = reachable.find((row) => row.slug === slug);
      if (environment === undefined) {
        // A client may hold a tool list from before an environment was renamed or removed.
        return yield* Effect.fail(
          new RelayRpcError(
            ErrorCode.InvalidParams,
            `Unknown environment ${slug}; reachable environments: ${
              reachable.map((row) => row.slug).join(", ") || "none"
            }`,
          ),
        );
      }

      return yield* withUpstream(
        environment,
        caller.access,
        (client) =>
          client.callTool({ name, arguments: forwarded }, undefined, {
            signal,
            timeout: UPSTREAM_CALL_TIMEOUT_MS,
            resetTimeoutOnProgress: true,
          }) as Promise<CallToolResult>,
      ).pipe(
        Effect.map((result) =>
          name === ATTACHMENT_UPLOAD_TOOL && result.isError !== true
            ? withRelayedUploadUrl(environment.slug, result)
            : result,
        ),
        // The cause names internal endpoints; the agent only needs to know the call did not run.
        Effect.catchTag("McpRelayError", (error) =>
          Effect.logWarning("MCP relay call failed").pipe(
            Effect.annotateLogs({
              environmentId: environment.environmentId,
              reason: error.message,
            }),
            Effect.as(toolError(`Environment ${slug} is unavailable; try again later`)),
          ),
        ),
      );
    });

  /** Runs an Effect from an SDK handler, rethrowing MCP errors so their codes reach the client. */
  const runHandler = async <A>(effect: Effect.Effect<A, RelayRpcError | McpRelayError>) => {
    const exit = await runExit(effect);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    if (error instanceof RelayRpcError) {
      throw error;
    }
    throw new RelayRpcError(ErrorCode.InternalError, failureMessage(exit.cause));
  };

  const createServer = (caller: McpCaller) => {
    const server = new Server(
      { name: "t3code-gateway", title: "T3 Code Gateway", version: GATEWAY_VERSION },
      { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
    );
    server.setRequestHandler(ListToolsRequestSchema, () =>
      runHandler(listTools(caller).pipe(Effect.map((tools) => ({ tools })))),
    );
    server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
      runHandler(callTool(caller, request.params.name, request.params.arguments, extra.signal)),
    );
    return server;
  };

  // Stateless: every request gets its own server, so the gateway keeps no downstream sessions.
  const handle = (request: Request, caller: McpCaller) =>
    Effect.tryPromise({
      try: async () => {
        const server = createServer(caller);
        // Without `sessionIdGenerator` the transport is stateless.
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
        await server.connect(transport);
        try {
          return await transport.handleRequest(request);
        } finally {
          await server.close();
        }
      },
      catch: (cause) => relayError(cause, "MCP request failed"),
    });

  const uploadAttachment = (slug: string, token: string, upload: AttachmentUpload) =>
    Effect.gen(function* () {
      if (!UPLOAD_TOKEN_PATTERN.test(token)) {
        return notFound;
      }
      const rows = yield* environments.listEnvironments.pipe(
        Effect.mapError(
          (error) =>
            new McpRelayError({
              message: `Could not load environments: ${error.message}`,
              cause: error,
            }),
        ),
      );
      const environment = rows.find((row) => row.slug === slug && row.enabled && row.mcpEnabled);
      if (environment === undefined) {
        return notFound;
      }
      const response = yield* httpClient
        .post(joinBaseUrl(environment.endpoint, `${UPSTREAM_ATTACHMENT_UPLOAD_PREFIX}${token}`), {
          body: HttpBody.stream(upload.body, upload.contentType, upload.contentLength),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new McpRelayError({ message: "The environment did not accept the upload", cause }),
          ),
        );
      // T3 Code answers 204 or a short text explaining the refusal.
      if (response.status === 204) {
        return HttpServerResponse.empty({ status: 204 });
      }
      const detail = yield* response.text.pipe(
        Effect.mapError(
          (cause) =>
            new McpRelayError({ message: "The environment did not answer the upload", cause }),
        ),
      );
      return HttpServerResponse.text(detail, { status: response.status });
    });

  yield* Effect.addFinalizer(() =>
    Effect.promise(() =>
      Promise.allSettled(
        [...upstreamClients.values()].map((pooled) =>
          pooled.client.then((connected) => connected.close()),
        ),
      ),
    ),
  );

  return McpRelay.of({ handle, uploadAttachment });
});

export const layer = Layer.effect(McpRelay, make);
