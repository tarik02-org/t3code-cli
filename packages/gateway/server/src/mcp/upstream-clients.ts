import { McpAccess } from "@t3code-gateway/contracts/schemas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { EnvironmentRow } from "../db/environment-repository.ts";
import { joinBaseUrl } from "../environments/urls.ts";
import { GATEWAY_VERSION } from "../version.ts";
import { McpUpstreamCredentials } from "./upstream-credentials.ts";

const MCP_ACCESS_LEVELS = McpAccess.literals;
export const UPSTREAM_TOOL_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * A JSON-RPC error for the relay client. The SDK server sends `code` and
 * `message` as they are; `McpError` would prefix its message a second time.
 */
export class RelayRpcError extends Error {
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
  /** What the MCP SDK or the network threw: a rejection, so its type is not known. */
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export const relayError = (cause: unknown, fallback: string) =>
  new McpRelayError({ message: cause instanceof Error ? cause.message : fallback, cause });

/** The message of an Effect failure, for an MCP reply. */
export const failureMessage = (cause: Cause.Cause<{ readonly message: string }>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => "The gateway failed to reach the environment",
    onSome: (error) => error.message,
  });

/** Session expiry and token rejection end an upstream client; anything else is the call's own outcome. */
const isStaleConnection = (error: unknown) =>
  error instanceof StreamableHTTPError && (error.code === 401 || error.code === 404);

export const upstreamClientKey = (environment: EnvironmentRow, access: McpAccess) =>
  `${environment.environmentId}\u0000${environment.endpoint}\u0000${access}`;

// The 401 reaches the caller either way; a token left stored is rejected and dropped next time.
const logInvalidateFailure = (environment: EnvironmentRow, error: { readonly message: string }) =>
  Effect.logWarning("Could not invalidate a rejected MCP token").pipe(
    Effect.annotateLogs({ environmentId: environment.environmentId, reason: error.message }),
  );

/** A shared upstream client; an evicted one closes once its last call finishes. */
interface PooledClient {
  readonly client: Promise<Client>;
  inFlight: number;
  evicted: boolean;
}

const closeIfIdle = (pooled: PooledClient) => {
  if (pooled.evicted && pooled.inFlight === 0) {
    // Best effort: an evicted client is unused, and its session expires on the environment anyway.
    void pooled.client.then((connected) => connected.close()).catch(() => undefined);
  }
};

/** The gateway's MCP clients to its environments, one per environment and access level. */
export class McpUpstreamClients extends Context.Service<
  McpUpstreamClients,
  {
    /** Runs `use` on a pooled client; a stale session or rejected token reconnects once. */
    readonly use: <A>(
      environment: EnvironmentRow,
      access: McpAccess,
      use: (client: Client) => Promise<A>,
    ) => Effect.Effect<A, RelayRpcError | McpRelayError>;
    /** Drops clients of environments that were removed, disabled or moved to another endpoint. */
    readonly prune: (rows: ReadonlyArray<EnvironmentRow>) => Effect.Effect<ReadonlySet<string>>;
  }
>()("@t3code-gateway/server/mcp/upstream-clients/McpUpstreamClients") {}

export const make = Effect.gen(function* () {
  const credentials = yield* McpUpstreamCredentials;
  const upstreamClients = new Map<string, PooledClient>();
  const context = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(context);
  const runExit = Effect.runPromiseExitWith(context);

  const runToken = async (effect: Effect.Effect<string, { readonly message: string }>) => {
    const exit = await runExit(effect);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    throw new Error(failureMessage(exit.cause), { cause: exit.cause });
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
                Effect.catchTags({
                  DatabaseError: (error) => logInvalidateFailure(environment, error),
                  SecretEncryptionError: (error) => logInvalidateFailure(environment, error),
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

  const prune = (rows: ReadonlyArray<EnvironmentRow>) =>
    Effect.sync(() => {
      const live = new Set(
        rows
          .filter((row) => row.enabled && row.mcpEnabled)
          .flatMap((row) => MCP_ACCESS_LEVELS.map((access) => upstreamClientKey(row, access))),
      );
      for (const [key, pooled] of upstreamClients) {
        if (!live.has(key)) {
          evict(key, pooled);
        }
      }
      return live as ReadonlySet<string>;
    });

  const use = <A>(
    environment: EnvironmentRow,
    access: McpAccess,
    use: (client: Client) => Promise<A>,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const key = upstreamClientKey(environment, access);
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

  yield* Effect.addFinalizer(() =>
    Effect.promise(() =>
      Promise.allSettled(
        [...upstreamClients.values()].map((pooled) =>
          pooled.client.then((connected) => connected.close()),
        ),
      ),
    ),
  );

  return McpUpstreamClients.of({ use, prune });
});

export const layer = Layer.effect(McpUpstreamClients, make);
