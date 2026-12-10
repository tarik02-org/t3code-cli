// The configured T3 Code server, reached through T3 Code's client runtime. The runtime starts on a
// command's first server call, not before, so commands that never talk to a server (`env`, `auth`,
// `--version`) do not pay for it, and it stops with the command, socket and pings included.

import {
  EnvironmentNotRegisteredError,
  EnvironmentRegistry,
  type SupervisorConnectionState,
} from "@tarik02/t3code-client/connection";
import type { EnvironmentSupervisor } from "@tarik02/t3code-client/connection";
import type { EnvironmentId } from "@tarik02/t3code-client/contracts";
import * as NodeHost from "@tarik02/t3code-client/node";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Config from "../config/config.ts";
import { RpcError } from "./error.ts";

const makeHostLayer = () =>
  NodeHost.layer({
    clientMetadata: { label: "t3cli", deviceType: "bot" },
    // The CLI reads no keybindings, and a server's own keybinding commands would not decode.
    connection: { omitKeybindings: true },
  });

/** The services client-runtime's state and requests read inside an environment. */
export type HostServices = Layer.Success<ReturnType<typeof makeHostLayer>>;

export type InEnvironment = EnvironmentSupervisor.EnvironmentSupervisor | HostServices;

// Connect attempts before a command gives up on a server that keeps failing; the supervisor
// alone would retry forever.
const MAX_CONNECT_ATTEMPTS = 3;

const unreachable = (state: SupervisorConnectionState) =>
  state.phase === "blocked" || (state.phase === "backoff" && state.attempt >= MAX_CONNECT_ATTEMPTS);

const toRpcError =
  (method: string | undefined) =>
  (cause: NonNullable<RpcError["cause"]>): RpcError =>
    new RpcError({
      message: cause.message,
      ...(method === undefined ? {} : { method }),
      cause,
    });

const failWithRpcError =
  (method: string | undefined) =>
  (cause: NonNullable<RpcError["cause"]>): Effect.Effect<never, RpcError> =>
    Effect.fail(toRpcError(method)(cause));

const isEnvironmentNotRegisteredError = Schema.is(EnvironmentNotRegisteredError);

const failureOf = (state: SupervisorConnectionState) =>
  new RpcError({
    message: state.lastFailure?.message ?? "the T3 Code server is not reachable",
    ...(state.lastFailure === null ? {} : { cause: state.lastFailure }),
  });

interface Connected {
  readonly environmentId: EnvironmentId;
  readonly registry: EnvironmentRegistry.EnvironmentRegistry["Service"];
  readonly context: Context.Context<HostServices>;
}

/** Waits for a live session, or fails as soon as the server is out of reach. */
const awaitConnected = ({ registry, environmentId }: Connected) =>
  registry.stateChanges(environmentId).pipe(
    Stream.filter((state) => state.phase === "connected" || unreachable(state)),
    Stream.runHead,
    Effect.catchTag("EnvironmentNotRegisteredError", failWithRpcError(undefined)),
    Effect.flatMap((state) =>
      Option.isSome(state) && state.value.phase === "connected"
        ? Effect.void
        : Effect.fail(
            Option.match(state, {
              onNone: () => new RpcError({ message: "the T3 Code server is not reachable" }),
              onSome: failureOf,
            }),
          ),
    ),
  );

/** Fails once the server is out of reach; never succeeds. */
const failWhenUnreachable = ({ registry, environmentId }: Connected) =>
  registry.stateChanges(environmentId).pipe(
    Stream.filter(unreachable),
    Stream.runHead,
    Effect.catchTag("EnvironmentNotRegisteredError", failWithRpcError(undefined)),
    Effect.flatMap((state) =>
      Option.isSome(state) ? Effect.fail(failureOf(state.value)) : Effect.never,
    ),
  );

export class T3Environment extends Context.Service<
  T3Environment,
  {
    /** Runs `effect` in the server's environment once it is connected. */
    readonly run: <A, E>(
      method: string,
      effect: Effect.Effect<A, E, InEnvironment>,
    ) => Effect.Effect<A, E | RpcError>;
    /** Runs `stream` in the server's environment; it fails if the server becomes unreachable. */
    readonly runStream: <A, E>(
      method: string,
      stream: Stream.Stream<A, E, InEnvironment>,
    ) => Stream.Stream<A, E | RpcError>;
  }
>()("t3cli/T3Environment") {}

export const makeT3Environment = Effect.fn("makeT3Environment")(function* () {
  const config = yield* Config.T3Config;
  const scope = yield* Effect.scope;

  const connect = Effect.gen(function* () {
    const resolved = yield* config.resolve().pipe(
      Effect.mapError(
        (cause) =>
          new RpcError({
            message: "failed to resolve T3 Code connection from CLI config",
            cause,
          }),
      ),
    );
    const context = yield* Layer.buildWithScope(makeHostLayer(), scope).pipe(
      Effect.catchTag(
        [
          "ConnectionPersistenceError",
          "ConnectionBlockedError",
          "ConnectionTransientError",
          "DpopKeyError",
        ],
        failWithRpcError(undefined),
      ),
    );
    const environmentId = yield* NodeHost.registerBearerEnvironment({
      httpBaseUrl: resolved.url,
      token: resolved.token,
    }).pipe(
      Effect.provideContext(context),
      Effect.catchTag(
        ["ConnectionPersistenceError", "ConnectionBlockedError", "ConnectionTransientError"],
        failWithRpcError(undefined),
      ),
    );
    return {
      environmentId,
      registry: Context.get(context, EnvironmentRegistry.EnvironmentRegistry),
      context,
    } satisfies Connected;
  });
  const connected = yield* Effect.cached(connect);

  const run: T3Environment["Service"]["run"] = (method, effect) =>
    Effect.gen(function* () {
      const environment = yield* connected;
      yield* awaitConnected(environment);
      const inEnvironment = environment.registry.run(environment.environmentId, effect).pipe(
        Effect.provideContext(environment.context),
        // By predicate: the request's own errors are a type parameter here, which `catchTag` cannot narrow.
        Effect.catchIf(isEnvironmentNotRegisteredError, (error) =>
          Effect.fail(toRpcError(method)(error)),
        ),
      );
      return yield* Effect.raceFirst(inEnvironment, failWhenUnreachable(environment));
    });

  const runStream: T3Environment["Service"]["runStream"] = (method, stream) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const environment = yield* connected;
        yield* awaitConnected(environment);
        const inEnvironment = environment.registry
          .runStream(environment.environmentId, stream)
          .pipe(
            Stream.provideContext(environment.context),
            Stream.catchIf(isEnvironmentNotRegisteredError, (error) =>
              Stream.fail(toRpcError(method)(error)),
            ),
          );
        return Stream.merge(inEnvironment, Stream.fromEffect(failWhenUnreachable(environment)), {
          haltStrategy: "left",
        });
      }),
    );

  return T3Environment.of({ run, runStream });
});

export const T3EnvironmentLive = Layer.effect(T3Environment, makeT3Environment());
