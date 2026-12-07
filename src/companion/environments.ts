import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { T3Application } from "../application/service.ts";
import { T3Config } from "../config/config.ts";
import type { ConfigError } from "../config/error.ts";
import { T3Orchestration } from "../orchestration/service.ts";
import type { AgentSender } from "./agent-sender.ts";
import { CompanionUnknownEnvironmentError } from "./error.ts";

export interface CompanionEnvironment {
  /** Canonical name; every stored name that points at the same server URL resolves to it. */
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly url: string;
  readonly orchestration: T3Orchestration["Service"];
  readonly application: T3Application["Service"];
  /** Owns the environment's connection; closed when the environment leaves the config. */
  readonly scope: Scope.Closeable;
  /** Sends notices as agent messages; none where the companion can hold no MCP client session. */
  readonly agentSender: Option.Option<AgentSender>;
}

/** Builds the t3cli service stack bound to one stored environment. */
export type ConnectEnvironment<E, R> = (
  environmentName: string,
) => Layer.Layer<T3Orchestration | T3Application, E, R>;

/** Sets up agent-marked sends for a stored environment, where this machine can. */
export type MakeAgentSender<R> = (environment: {
  readonly name: string;
  readonly url: string;
  readonly local: boolean;
}) => Effect.Effect<Option.Option<AgentSender>, never, R>;

export const environmentKey = (environment: Pick<CompanionEnvironment, "name" | "url">) =>
  `${environment.name}|${environment.url}`;

interface EnvironmentSet {
  readonly all: ReadonlyArray<CompanionEnvironment>;
  readonly defaultName: string;
}

export class CompanionEnvironments extends Context.Service<
  CompanionEnvironments,
  {
    /** The current set, then every set a reload produces. */
    readonly changes: Stream.Stream<ReadonlyArray<CompanionEnvironment>>;
    /** The named environment, or the default; re-reads the stored ones once for an unknown name. */
    readonly resolve: (
      name: string | undefined,
    ) => Effect.Effect<CompanionEnvironment, CompanionUnknownEnvironmentError | ConfigError>;
  }
>()("t3cli/companion/CompanionEnvironments") {}

export const makeCompanionEnvironments = Effect.fn("makeCompanionEnvironments")(function* <
  E,
  R,
  RA,
>(connect: ConnectEnvironment<E, R>, makeAgentSender: MakeAgentSender<RA>) {
  const config = yield* T3Config;
  const parentScope = yield* Scope.Scope;
  const context = yield* Effect.context<R | RA>();
  const state = yield* SubscriptionRef.make<EnvironmentSet>({ all: [], defaultName: "" });
  const reloading = yield* Semaphore.make(1);

  const build = Effect.fn("CompanionEnvironments.build")(function* (
    name: string,
    url: string,
    local: boolean,
    aliases: ReadonlyArray<string>,
  ) {
    const scope = yield* Scope.fork(parentScope);
    // A fresh memo map per environment: `buildWithScope` forks the caller's, which would reuse
    // the CLI's already built config and RPC layers, all bound to the default environment.
    const built = yield* Layer.buildWithMemoMap(
      connect(name),
      yield* Layer.makeMemoMap,
      scope,
    ).pipe(
      Effect.provide(context),
      Effect.tapError((error) =>
        Effect.logWarning(`failed to prepare environment ${name}`, error).pipe(
          Effect.andThen(Scope.close(scope, Exit.void)),
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(built)) {
      return Option.none<CompanionEnvironment>();
    }
    return Option.some<CompanionEnvironment>({
      name,
      aliases,
      url,
      orchestration: Context.get(built.value, T3Orchestration),
      application: Context.get(built.value, T3Application),
      scope,
      agentSender: yield* makeAgentSender({ name, url, local }).pipe(Effect.provide(context)),
    });
  });

  const reload = Effect.gen(function* () {
    const stored = yield* config.listEnvironments();

    // Several stored names can point at one server; one connection serves them all.
    const byUrl = new Map<string, Array<(typeof stored)[number]>>();
    for (const env of stored) {
      byUrl.set(env.url, [...(byUrl.get(env.url) ?? []), env]);
    }

    const previous = (yield* SubscriptionRef.get(state)).all;
    const next: Array<CompanionEnvironment> = [];
    for (const [url, group] of byUrl) {
      const preferred = group.find((env) => env.default) ?? group[0];
      if (preferred === undefined) {
        continue;
      }
      const aliases = group.map((env) => env.name).filter((name) => name !== preferred.name);
      const kept = previous.find((env) => env.name === preferred.name && env.url === url);
      if (kept !== undefined) {
        next.push({ ...kept, aliases });
        continue;
      }
      const built = yield* build(preferred.name, url, preferred.local, aliases);
      if (Option.isSome(built)) {
        yield* Effect.logInfo(`environment ${preferred.name} added (${url})`);
        next.push(built.value);
      }
    }

    const defaultName =
      next.find((env) =>
        stored.some((s) => s.default && (s.name === env.name || env.aliases.includes(s.name))),
      )?.name ??
      next[0]?.name ??
      "";
    yield* SubscriptionRef.set(state, { all: next, defaultName });

    // Publish first so the watcher stops following a removed environment before it closes.
    for (const env of previous) {
      if (!next.some((candidate) => candidate.scope === env.scope)) {
        yield* Effect.logInfo(`environment ${env.name} removed (${env.url})`);
        yield* Scope.close(env.scope, Exit.void);
      }
    }
  }).pipe(Semaphore.withPermits(reloading, 1));

  yield* reload;

  const find = (current: EnvironmentSet, name: string | undefined) => {
    const wanted = name === undefined || name.length === 0 ? current.defaultName : name;
    return current.all.find((env) => env.name === wanted || env.aliases.includes(wanted));
  };

  const resolve = Effect.fn("CompanionEnvironments.resolve")(function* (name: string | undefined) {
    const known = find(yield* SubscriptionRef.get(state), name);
    if (known !== undefined) {
      return known;
    }
    // `t3cli env` or `auth` may have added it since the companion started.
    yield* reload;
    const found = find(yield* SubscriptionRef.get(state), name);
    if (found === undefined) {
      return yield* new CompanionUnknownEnvironmentError({
        message: `no stored t3cli environment ${name ?? "(default)"}`,
        environment: name ?? "",
      });
    }
    return found;
  });

  return CompanionEnvironments.of({
    changes: SubscriptionRef.changes(state).pipe(Stream.map((current) => current.all)),
    resolve,
  });
});

export const CompanionEnvironmentsLive = <E, R, RA>(
  connect: ConnectEnvironment<E, R>,
  makeAgentSender: MakeAgentSender<RA>,
) => Layer.effect(CompanionEnvironments, makeCompanionEnvironments(connect, makeAgentSender));
