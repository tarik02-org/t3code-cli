import type {
  EnvironmentPeerLink,
  McpAccess,
  SetEnvironmentPeerLinkRequest,
} from "@t3code-gateway/contracts/schemas";
import { EnvironmentFailure } from "@t3code-gateway/contracts/schemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { GatewayRuntimeConfig } from "../config.ts";
import {
  EnvironmentPeerLinkRepository,
  type EnvironmentPeerLinkPairRow,
  type EnvironmentPeerLinkStateRow,
} from "../db/environment-peer-link-repository.ts";
import { EnvironmentRepository, type EnvironmentRow } from "../db/environment-repository.ts";
import type { DatabaseError } from "../db/errors.ts";
import {
  PEER_LINKS_CALL_TIMEOUT,
  PEER_LINKS_CONCURRENCY,
  PEER_LINKS_FORGET_TIMEOUT,
  PEER_LINKS_RECONCILE_INTERVAL,
  PEER_LINKS_RELINK_WINDOW,
  PEER_LINKS_RETRY_INTERVAL,
  PEER_LINKS_SOURCE_TIMEOUT,
} from "./constants.ts";
import { PeerLinkClient, type PeerLinkListing, type PeerLinkSession } from "./peer-link-client.ts";
import { computePublicUrls } from "./urls.ts";

/**
 * Keeps the configured pairs of environments linked: the source environment holds a link to the
 * target's public URL, made with a pairing code the gateway mints on the target. A round lists each
 * source's links, links a pair again when its link is missing, expired, close to its end, at
 * another access or at another address, and unlinks links the gateway made for pairs no longer
 * configured. Links the gateway did not make are left alone unless their pair is configured.
 */
export class EnvironmentPeerLinks extends Context.Service<
  EnvironmentPeerLinks,
  {
    /** Every pair, with how its link last stood. */
    readonly list: Effect.Effect<ReadonlyArray<EnvironmentPeerLink>, DatabaseError>;
    /** Starts, changes or stops linking one pair, and wakes the upkeep. */
    readonly set: (
      input: SetEnvironmentPeerLinkRequest,
    ) => Effect.Effect<ReadonlyArray<EnvironmentPeerLink>, EnvironmentFailure | DatabaseError>;
    /** One round over every enabled source. */
    readonly reconcile: Effect.Effect<void>;
    /** Asks for a round soon, without waiting for it. */
    readonly trigger: Effect.Effect<void>;
    /**
     * Unlinks what the gateway linked on a source about to be removed, as far as it can within a
     * short wait: once removed, the gateway can no longer reach it.
     */
    readonly forgetSource: (sourceEnvironmentId: string) => Effect.Effect<void>;
    /** Rounds now, then periodically and on `trigger`, for the lifetime of the calling scope. */
    readonly run: Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3code-gateway/server/environments/peer-links/EnvironmentPeerLinks") {}

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    // An address that does not parse only ever matches itself.
    return url;
  }
};

const parseTime = (value: string | null) =>
  value === null ? Option.none() : DateTime.make(value).pipe(Option.map(DateTime.toUtc));

type RelinkReason = "missing" | "expired" | "expiring" | "access" | "address";

/** Why the pair's link must be made again, or `undefined` while it holds. */
const relinkReason = (
  listed: PeerLinkListing | undefined,
  access: McpAccess,
  url: string,
  now: DateTime.Utc,
): RelinkReason | undefined => {
  if (listed === undefined) {
    return "missing";
  }
  if (listed.status === "expired") {
    return "expired";
  }
  const expiresAt = parseTime(listed.expiresAt);
  if (
    Option.isNone(expiresAt) ||
    DateTime.isLessThanOrEqualTo(
      expiresAt.value,
      DateTime.addDuration(now, PEER_LINKS_RELINK_WINDOW),
    )
  ) {
    return "expiring";
  }
  if (listed.access !== access) {
    return "access";
  }
  if (!listed.urls.some((linked) => originOf(linked) === originOf(url))) {
    return "address";
  }
  return undefined;
};

/** Whether a pair failed recently enough that the next attempt waits. */
const retryPending = (state: EnvironmentPeerLinkStateRow | undefined, now: DateTime.Utc) => {
  if (state === undefined || state.lastFailure === null) {
    return false;
  }
  const lastAttemptAt = parseTime(state.lastAttemptAt);
  return (
    Option.isSome(lastAttemptAt) &&
    DateTime.isLessThan(now, DateTime.addDuration(lastAttemptAt.value, PEER_LINKS_RETRY_INTERVAL))
  );
};

const emptyState = (source: string, target: string): EnvironmentPeerLinkStateRow => ({
  sourceEnvironmentId: source,
  targetEnvironmentId: target,
  access: null,
  linkedUrl: null,
  linkedAt: null,
  expiresAt: null,
  peerStatus: null,
  lastAttemptAt: null,
  lastFailure: null,
});

const toPeerLink = (
  pair: EnvironmentPeerLinkPairRow,
  state: EnvironmentPeerLinkStateRow | undefined,
): EnvironmentPeerLink => ({
  sourceEnvironmentId: pair.sourceEnvironmentId,
  targetEnvironmentId: pair.targetEnvironmentId,
  access: pair.access,
  linkedAt: state?.linkedAt ?? null,
  expiresAt: state?.expiresAt ?? null,
  peerStatus: state?.peerStatus ?? null,
  lastAttemptAt: state?.lastAttemptAt ?? null,
  lastFailure: state?.lastFailure ?? null,
});

const pairKey = (source: string, target: string) => `${source}\u0000${target}`;

/** One call to an environment, failing like any other answer when it takes too long. */
const withinCallTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: PEER_LINKS_CALL_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new EnvironmentFailure({
            message: `The environment did not answer within ${PEER_LINKS_CALL_TIMEOUT}`,
          }),
        ),
    }),
  );

export const make = Effect.gen(function* () {
  const repository = yield* EnvironmentPeerLinkRepository;
  const environments = yield* EnvironmentRepository;
  const client = yield* PeerLinkClient;
  const config = yield* GatewayRuntimeConfig;
  const lock = yield* Semaphore.make(1);
  const wakeups = yield* Queue.sliding<void>(1);

  const publicUrlOf = (row: EnvironmentRow) =>
    computePublicUrls(row.slug, config.publicBaseDomain).publicHttpBaseUrl;

  const recordFailure = (
    state: EnvironmentPeerLinkStateRow,
    message: string,
    attemptedAt: string,
    log: string,
  ) =>
    Effect.gen(function* () {
      // A pair that keeps failing the same way is logged once, not every round.
      if (state.lastFailure !== message) {
        yield* Effect.logWarning(log).pipe(
          Effect.annotateLogs({
            sourceEnvironmentId: state.sourceEnvironmentId,
            targetEnvironmentId: state.targetEnvironmentId,
            reason: message,
          }),
        );
      }
      yield* repository.saveState({ ...state, lastAttemptAt: attemptedAt, lastFailure: message });
    });

  const linkPair = (
    session: PeerLinkSession,
    source: EnvironmentRow,
    target: EnvironmentRow,
    access: McpAccess,
    state: EnvironmentPeerLinkStateRow,
    reason: RelinkReason,
  ) =>
    Effect.gen(function* () {
      const url = publicUrlOf(target);
      const attemptedAt = DateTime.formatIso(yield* DateTime.now);
      const linked = yield* withinCallTimeout(
        client.createLinkPairingCode(target, {
          label: `T3 Code Gateway: ${source.label}`,
          access,
        }),
      ).pipe(
        Effect.flatMap((pairingCode) =>
          withinCallTimeout(
            session.link({
              url,
              pairingCode,
              access,
              expectedEnvironmentId: target.environmentId,
              expectedLabel: target.label,
            }),
          ),
        ),
        Effect.result,
      );
      if (Result.isFailure(linked)) {
        return yield* recordFailure(
          state,
          linked.failure.message,
          attemptedAt,
          "Could not link environments",
        );
      }
      yield* repository.saveState({
        ...state,
        access,
        linkedUrl: url,
        linkedAt: attemptedAt,
        expiresAt: linked.success.expiresAt,
        peerStatus: "reachable",
        lastAttemptAt: attemptedAt,
        lastFailure: null,
      });
      yield* Effect.logInfo("Linked environments").pipe(
        Effect.annotateLogs({
          sourceEnvironmentId: source.environmentId,
          targetEnvironmentId: target.environmentId,
          access,
          reason,
          expiresAt: linked.success.expiresAt,
        }),
      );
    });

  const reconcileSource = (
    source: EnvironmentRow,
    pairs: ReadonlyArray<readonly [EnvironmentPeerLinkPairRow, EnvironmentRow]>,
    states: ReadonlyMap<string, EnvironmentPeerLinkStateRow>,
  ) =>
    Effect.gen(function* () {
      const configured = new Set(pairs.map(([pair]) => pair.targetEnvironmentId));
      const stale = [...states.values()].filter(
        (state) => !configured.has(state.targetEnvironmentId),
      );
      const stateOf = (target: string) =>
        states.get(target) ?? emptyState(source.environmentId, target);
      const active = pairs.filter(([, target]) => target.enabled);
      const now = yield* DateTime.now;

      const opened = yield* Effect.gen(function* () {
        const session = yield* client.connect(source);
        const listed = yield* withinCallTimeout(session.list);
        return { session, listed };
      }).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        // Recorded on the active pairs only; with none, the source is retried next round anyway.
        const attemptedAt = DateTime.formatIso(now);
        yield* Effect.forEach(
          active,
          ([pair]) =>
            recordFailure(
              stateOf(pair.targetEnvironmentId),
              opened.failure.message,
              attemptedAt,
              "Could not reach environment to keep its links",
            ),
          { discard: true },
        );
        return;
      }
      const { session, listed } = opened.success;
      const listedByTarget = new Map(listed.map((link) => [link.environmentId, link] as const));

      for (const state of stale) {
        if (!listedByTarget.has(state.targetEnvironmentId)) {
          yield* repository.deleteState(source.environmentId, state.targetEnvironmentId);
          continue;
        }
        const unlinked = yield* withinCallTimeout(session.unlink(state.targetEnvironmentId)).pipe(
          Effect.result,
        );
        if (Result.isFailure(unlinked)) {
          yield* recordFailure(
            state,
            unlinked.failure.message,
            DateTime.formatIso(now),
            "Could not unlink environments",
          );
          continue;
        }
        yield* repository.deleteState(source.environmentId, state.targetEnvironmentId);
        yield* Effect.logInfo("Unlinked environments").pipe(
          Effect.annotateLogs({
            sourceEnvironmentId: source.environmentId,
            targetEnvironmentId: state.targetEnvironmentId,
          }),
        );
      }

      for (const [pair, target] of pairs) {
        const state = stateOf(target.environmentId);
        const current = listedByTarget.get(target.environmentId);
        // A paused target keeps whatever link it has, and is not linked again until it resumes.
        const reason = target.enabled
          ? relinkReason(current, pair.access, publicUrlOf(target), now)
          : undefined;
        if (reason === undefined) {
          if (current !== undefined) {
            yield* repository.saveState({
              ...state,
              access: current.access,
              expiresAt: current.expiresAt,
              peerStatus: current.status,
              lastFailure: target.enabled ? null : state.lastFailure,
            });
          }
          continue;
        }
        if (retryPending(state, now)) {
          continue;
        }
        yield* linkPair(session, source, target, pair.access, state, reason);
      }
    }).pipe(Effect.scoped);

  const reconcile = lock
    .withPermit(
      Effect.gen(function* () {
        const rows = yield* environments.listEnvironments;
        const pairs = yield* repository.listPairs;
        const states = yield* repository.listStates;
        const byId = new Map(rows.map((row) => [row.environmentId, row] as const));

        yield* Effect.forEach(
          rows.filter((row) => row.enabled),
          (source) => {
            const sourcePairs = pairs.flatMap((pair) => {
              const target = byId.get(pair.targetEnvironmentId);
              return pair.sourceEnvironmentId === source.environmentId && target !== undefined
                ? [[pair, target] as const]
                : [];
            });
            const sourceStates = new Map(
              states
                .filter((state) => state.sourceEnvironmentId === source.environmentId)
                .map((state) => [state.targetEnvironmentId, state] as const),
            );
            if (sourcePairs.length === 0 && sourceStates.size === 0) {
              return Effect.void;
            }
            return reconcileSource(source, sourcePairs, sourceStates).pipe(
              Effect.timeout(PEER_LINKS_SOURCE_TIMEOUT),
              Effect.catchTags({
                DatabaseError: (error) =>
                  Effect.logError("Could not record environment links").pipe(
                    Effect.annotateLogs({
                      sourceEnvironmentId: source.environmentId,
                      reason: error.message,
                    }),
                  ),
                TimeoutError: () =>
                  Effect.logWarning("Keeping environment links timed out").pipe(
                    Effect.annotateLogs({ sourceEnvironmentId: source.environmentId }),
                  ),
              }),
            );
          },
          { concurrency: PEER_LINKS_CONCURRENCY, discard: true },
        );
      }),
    )
    .pipe(
      Effect.catchTag("DatabaseError", (error) =>
        Effect.logError("Could not load environment links").pipe(
          Effect.annotateLogs({ reason: error.message }),
        ),
      ),
    );

  const trigger = Queue.offer(wakeups, undefined).pipe(Effect.asVoid);

  const run = reconcile.pipe(
    Effect.andThen(
      Effect.raceFirst(Effect.sleep(PEER_LINKS_RECONCILE_INTERVAL), Queue.take(wakeups)),
    ),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
    Effect.asVoid,
  );

  const forgetSource = (sourceEnvironmentId: string) =>
    lock
      .withPermit(
        Effect.gen(function* () {
          const source = yield* environments.findEnvironment(sourceEnvironmentId);
          const states = (yield* repository.listStates).filter(
            (state) => state.sourceEnvironmentId === sourceEnvironmentId,
          );
          if (source === undefined || states.length === 0) {
            return;
          }
          const session = yield* client.connect(source);
          yield* Effect.forEach(
            states,
            (state) =>
              session.unlink(state.targetEnvironmentId).pipe(
                // One link the source refuses to drop does not keep the others.
                Effect.catchTag(
                  [
                    "EnvironmentFailure",
                    "EnvironmentNotRegisteredError",
                    "EnvironmentAuthorizationError",
                    "EnvironmentRpcUnavailableError",
                    "PeerLinkError",
                    "RpcClientError",
                  ],
                  (error) =>
                  Effect.logWarning("Could not unlink environments").pipe(
                    Effect.annotateLogs({
                      sourceEnvironmentId,
                      targetEnvironmentId: state.targetEnvironmentId,
                      reason: error.message,
                    }),
                  ),
                ),
              ),
            { discard: true },
          );
        }).pipe(Effect.scoped),
      )
      .pipe(
        // The wait for a reconciliation to let go of the lock counts too: removing an environment
        // must not stall behind unrelated environments that are slow to answer.
        Effect.timeout(PEER_LINKS_FORGET_TIMEOUT),
        // Removal goes ahead whatever failed here: the gateway cannot reach the environment once
        // it is removed anyway, so the worst left behind is a stale link on that environment.
        Effect.catch((error) =>
          Effect.logWarning("Could not unlink a removed environment's links").pipe(
            Effect.annotateLogs({ sourceEnvironmentId, error: error._tag, reason: error.message }),
          ),
        ),
      );

  const list = Effect.gen(function* () {
    const states = new Map(
      (yield* repository.listStates).map(
        (state) => [pairKey(state.sourceEnvironmentId, state.targetEnvironmentId), state] as const,
      ),
    );
    return (yield* repository.listPairs).map((pair) =>
      toPeerLink(pair, states.get(pairKey(pair.sourceEnvironmentId, pair.targetEnvironmentId))),
    );
  });

  const set = (input: SetEnvironmentPeerLinkRequest) =>
    Effect.gen(function* () {
      if (input.sourceEnvironmentId === input.targetEnvironmentId) {
        return yield* new EnvironmentFailure({ message: "An environment cannot link itself" });
      }
      for (const environmentId of [input.sourceEnvironmentId, input.targetEnvironmentId]) {
        if ((yield* environments.findEnvironment(environmentId)) === undefined) {
          return yield* new EnvironmentFailure({ message: "Environment not found", status: 404 });
        }
      }
      if (input.access === null) {
        yield* repository.deletePair(input.sourceEnvironmentId, input.targetEnvironmentId);
      } else {
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        yield* repository.savePair({
          sourceEnvironmentId: input.sourceEnvironmentId,
          targetEnvironmentId: input.targetEnvironmentId,
          access: input.access,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        // A changed pair is tried at once, not after the wait an earlier failure set.
        const state = (yield* repository.listStates).find(
          (state) =>
            state.sourceEnvironmentId === input.sourceEnvironmentId &&
            state.targetEnvironmentId === input.targetEnvironmentId,
        );
        if (state !== undefined && state.lastAttemptAt !== null) {
          yield* repository.saveState({ ...state, lastAttemptAt: null });
        }
      }
      yield* trigger;
      return yield* list;
    });

  return EnvironmentPeerLinks.of({ list, set, reconcile, trigger, forgetSource, run });
});

export const layer = Layer.effect(EnvironmentPeerLinks, make);
