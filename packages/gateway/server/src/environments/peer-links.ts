import type {
  EnvironmentPeerLink,
  EnvironmentTag,
  SetEnvironmentPeerLinkRequest,
  SetEnvironmentTagAccessRequest,
  SetEnvironmentTagsRequest,
} from "@t3code-gateway/contracts/schemas";
import { EnvironmentFailure, McpAccess } from "@t3code-gateway/contracts/schemas";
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
import {
  EnvironmentTagRepository,
  type EnvironmentTagAssignmentRow,
  type EnvironmentTagRow,
} from "../db/environment-tag-repository.ts";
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
 * Keeps the desired pairs of environments linked: the source environment holds a link to the
 * target's public URL, made with a pairing code the gateway mints on the target. Environments that
 * share a tag are paired both ways at the tag's access, the highest of several; a pair set by hand
 * overrides that direction, including set not to link. A round lists each source's links, links a
 * pair again when its link is missing, expired, close to its end, at another access or at another
 * address, and unlinks links the gateway made for pairs no longer desired. Links the gateway did
 * not make are left alone unless their pair is desired.
 */
export class EnvironmentPeerLinks extends Context.Service<
  EnvironmentPeerLinks,
  {
    /**
     * The pairs whose source is `sourceEnvironmentId`, set by hand or derived from tags, with how
     * their links last stood.
     */
    readonly list: (
      sourceEnvironmentId: string,
    ) => Effect.Effect<ReadonlyArray<EnvironmentPeerLink>, EnvironmentFailure | DatabaseError>;
    /** Sets one pair by hand, or hands it back to tags, and wakes the upkeep. */
    readonly set: (
      input: SetEnvironmentPeerLinkRequest,
    ) => Effect.Effect<ReadonlyArray<EnvironmentPeerLink>, EnvironmentFailure | DatabaseError>;
    readonly listTags: Effect.Effect<ReadonlyArray<EnvironmentTag>, DatabaseError>;
    /** Replaces an environment's tags, and wakes the upkeep. */
    readonly setTags: (
      input: SetEnvironmentTagsRequest,
    ) => Effect.Effect<ReadonlyArray<EnvironmentTag>, EnvironmentFailure | DatabaseError>;
    /** Changes the access a tag links its environments at, and wakes the upkeep. */
    readonly setTagAccess: (
      input: SetEnvironmentTagAccessRequest,
    ) => Effect.Effect<ReadonlyArray<EnvironmentTag>, EnvironmentFailure | DatabaseError>;
    /** Takes a tag off every environment and forgets it, and wakes the upkeep. */
    readonly deleteTag: (
      name: string,
    ) => Effect.Effect<ReadonlyArray<EnvironmentTag>, DatabaseError>;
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

/** The tag a new name starts as: reading and following threads needs no more. */
const NEW_TAG_ACCESS: McpAccess = "read-only";

const TAG_MAX_LENGTH = 64;

const accessRank = (access: McpAccess) => McpAccess.literals.indexOf(access);

/** How one direction between two environments is decided, and what it comes to. */
interface PairPlan {
  readonly sourceEnvironmentId: string;
  readonly targetEnvironmentId: string;
  /** `null`: not linked. */
  readonly access: McpAccess | null;
  readonly manual: boolean;
  readonly tags: ReadonlyArray<string>;
  readonly tagAccess: McpAccess | null;
}

const pairKey = (source: string, target: string) => `${source}\u0000${target}`;

/**
 * Every pair tags derive or a hand-set pair decides, among `environmentIds`. Environments sharing a
 * tag pair both ways at the highest access of the tags they share; a hand-set pair replaces that
 * for its direction.
 */
const planPairs = (
  environmentIds: ReadonlySet<string>,
  tags: ReadonlyArray<EnvironmentTagRow>,
  assignments: ReadonlyArray<EnvironmentTagAssignmentRow>,
  manualPairs: ReadonlyArray<EnvironmentPeerLinkPairRow>,
): ReadonlyMap<string, PairPlan> => {
  const derived = new Map<
    string,
    { source: string; target: string; tags: Array<string>; access: McpAccess }
  >();
  for (const tag of tags) {
    const members = assignments
      .filter((assignment) => assignment.tag === tag.name)
      .map((assignment) => assignment.environmentId)
      .filter((environmentId) => environmentIds.has(environmentId));
    for (const source of members) {
      for (const target of members) {
        if (source === target) {
          continue;
        }
        const key = pairKey(source, target);
        const found = derived.get(key);
        if (found === undefined) {
          derived.set(key, { source, target, tags: [tag.name], access: tag.access });
        } else {
          found.tags.push(tag.name);
          if (accessRank(tag.access) > accessRank(found.access)) {
            found.access = tag.access;
          }
        }
      }
    }
  }

  const plans = new Map<string, PairPlan>();
  for (const [key, pair] of derived) {
    plans.set(key, {
      sourceEnvironmentId: pair.source,
      targetEnvironmentId: pair.target,
      access: pair.access,
      manual: false,
      tags: pair.tags.toSorted(),
      tagAccess: pair.access,
    });
  }
  for (const pair of manualPairs) {
    if (
      !environmentIds.has(pair.sourceEnvironmentId) ||
      !environmentIds.has(pair.targetEnvironmentId)
    ) {
      continue;
    }
    const key = pairKey(pair.sourceEnvironmentId, pair.targetEnvironmentId);
    const fromTags = derived.get(key);
    plans.set(key, {
      sourceEnvironmentId: pair.sourceEnvironmentId,
      targetEnvironmentId: pair.targetEnvironmentId,
      access: pair.access,
      manual: true,
      tags: fromTags?.tags.toSorted() ?? [],
      tagAccess: fromTags?.access ?? null,
    });
  }
  return plans;
};

const toPeerLink = (
  pair: PairPlan,
  state: EnvironmentPeerLinkStateRow | undefined,
): EnvironmentPeerLink => ({
  sourceEnvironmentId: pair.sourceEnvironmentId,
  targetEnvironmentId: pair.targetEnvironmentId,
  access: pair.access,
  manual: pair.manual,
  tags: pair.tags,
  tagAccess: pair.tagAccess,
  linkedAt: state?.linkedAt ?? null,
  expiresAt: state?.expiresAt ?? null,
  peerStatus: state?.peerStatus ?? null,
  lastAttemptAt: state?.lastAttemptAt ?? null,
  lastFailure: state?.lastFailure ?? null,
});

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
  const tagRepository = yield* EnvironmentTagRepository;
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
    pairs: ReadonlyArray<readonly [McpAccess, EnvironmentRow]>,
    states: ReadonlyMap<string, EnvironmentPeerLinkStateRow>,
  ) =>
    Effect.gen(function* () {
      const desired = new Set(pairs.map(([, target]) => target.environmentId));
      const stale = [...states.values()].filter((state) => !desired.has(state.targetEnvironmentId));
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
          ([, target]) =>
            recordFailure(
              stateOf(target.environmentId),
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

      for (const [access, target] of pairs) {
        const state = stateOf(target.environmentId);
        const current = listedByTarget.get(target.environmentId);
        // A paused target keeps whatever link it has, and is not linked again until it resumes.
        const reason = target.enabled
          ? relinkReason(current, access, publicUrlOf(target), now)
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
        yield* linkPair(session, source, target, access, state, reason);
      }
    }).pipe(Effect.scoped);

  const loadPlans = (rows: ReadonlyArray<EnvironmentRow>) =>
    Effect.gen(function* () {
      return planPairs(
        new Set(rows.map((row) => row.environmentId)),
        yield* tagRepository.listTags,
        yield* tagRepository.listAssignments,
        yield* repository.listPairs,
      );
    });

  const reconcile = lock
    .withPermit(
      Effect.gen(function* () {
        const rows = yield* environments.listEnvironments;
        const plans = yield* loadPlans(rows);
        const states = yield* repository.listStates;
        const byId = new Map(rows.map((row) => [row.environmentId, row] as const));

        yield* Effect.forEach(
          rows.filter((row) => row.enabled),
          (source) => {
            const sourcePairs = [...plans.values()].flatMap((pair) => {
              const target = byId.get(pair.targetEnvironmentId);
              return pair.sourceEnvironmentId === source.environmentId &&
                pair.access !== null &&
                target !== undefined
                ? [[pair.access, target] as const]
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
                Effect.catchTag("EnvironmentFailure", (error) =>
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
        Effect.catch((error) =>
          Effect.logWarning("Could not unlink a removed environment's links").pipe(
            Effect.annotateLogs({ sourceEnvironmentId, reason: error.message }),
          ),
        ),
      );

  const findOrFail = (environmentId: string) =>
    Effect.gen(function* () {
      const found = yield* environments.findEnvironment(environmentId);
      if (found === undefined) {
        return yield* new EnvironmentFailure({ message: "Environment not found", status: 404 });
      }
      return found;
    });

  // A changed pair is tried at once, not after the wait an earlier failure set.
  const clearRetryWaits = (affects: (state: EnvironmentPeerLinkStateRow) => boolean) =>
    Effect.gen(function* () {
      const waiting = (yield* repository.listStates).filter(
        (state) => state.lastAttemptAt !== null && affects(state),
      );
      yield* Effect.forEach(
        waiting,
        (state) => repository.saveState({ ...state, lastAttemptAt: null }),
        { discard: true },
      );
    });

  const list = (sourceEnvironmentId: string) =>
    Effect.gen(function* () {
      yield* findOrFail(sourceEnvironmentId);
      const plans = yield* loadPlans(yield* environments.listEnvironments);
      const states = new Map(
        (yield* repository.listStates).map(
          (state) =>
            [pairKey(state.sourceEnvironmentId, state.targetEnvironmentId), state] as const,
        ),
      );
      return [...plans.values()]
        .filter((pair) => pair.sourceEnvironmentId === sourceEnvironmentId)
        .map((pair) =>
          toPeerLink(pair, states.get(pairKey(pair.sourceEnvironmentId, pair.targetEnvironmentId))),
        );
    });

  const set = (input: SetEnvironmentPeerLinkRequest) =>
    Effect.gen(function* () {
      if (input.sourceEnvironmentId === input.targetEnvironmentId) {
        return yield* new EnvironmentFailure({ message: "An environment cannot link itself" });
      }
      yield* findOrFail(input.sourceEnvironmentId);
      yield* findOrFail(input.targetEnvironmentId);
      if (input.setting["_tag"] === "FromTags") {
        yield* repository.deletePair(input.sourceEnvironmentId, input.targetEnvironmentId);
      } else {
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        yield* repository.savePair({
          sourceEnvironmentId: input.sourceEnvironmentId,
          targetEnvironmentId: input.targetEnvironmentId,
          access: input.setting.access,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
      yield* clearRetryWaits(
        (state) =>
          state.sourceEnvironmentId === input.sourceEnvironmentId &&
          state.targetEnvironmentId === input.targetEnvironmentId,
      );
      yield* trigger;
      return yield* list(input.sourceEnvironmentId);
    });

  const listTags = Effect.gen(function* () {
    const environmentIds = new Set(
      (yield* environments.listEnvironments).map((row) => row.environmentId),
    );
    const assignments = yield* tagRepository.listAssignments;
    return (yield* tagRepository.listTags)
      .map((tag): EnvironmentTag => ({
        name: tag.name,
        access: tag.access,
        environmentIds: assignments
          .filter(
            (assignment) =>
              assignment.tag === tag.name && environmentIds.has(assignment.environmentId),
          )
          .map((assignment) => assignment.environmentId),
      }))
      .toSorted((left, right) => left.name.localeCompare(right.name));
  });

  const setTags = (input: SetEnvironmentTagsRequest) =>
    Effect.gen(function* () {
      yield* findOrFail(input.environmentId);
      const tags = [...new Set(input.tags.map((tag) => tag.trim()))];
      if (tags.some((tag) => tag.length === 0 || tag.length > TAG_MAX_LENGTH)) {
        return yield* new EnvironmentFailure({
          message: `A tag needs 1 to ${TAG_MAX_LENGTH} characters`,
        });
      }
      yield* tagRepository.setEnvironmentTags(
        input.environmentId,
        tags,
        NEW_TAG_ACCESS,
        DateTime.formatIso(yield* DateTime.now),
      );
      yield* clearRetryWaits(
        (state) =>
          state.sourceEnvironmentId === input.environmentId ||
          state.targetEnvironmentId === input.environmentId,
      );
      yield* trigger;
      return yield* listTags;
    });

  const setTagAccess = (input: SetEnvironmentTagAccessRequest) =>
    Effect.gen(function* () {
      const changed = yield* tagRepository.setTagAccess(
        input.name,
        input.access,
        DateTime.formatIso(yield* DateTime.now),
      );
      if (!changed) {
        return yield* new EnvironmentFailure({ message: "Tag not found", status: 404 });
      }
      const members = new Set(
        (yield* tagRepository.listAssignments)
          .filter((assignment) => assignment.tag === input.name)
          .map((assignment) => assignment.environmentId),
      );
      yield* clearRetryWaits(
        (state) => members.has(state.sourceEnvironmentId) && members.has(state.targetEnvironmentId),
      );
      yield* trigger;
      return yield* listTags;
    });

  const deleteTag = (name: string) =>
    Effect.gen(function* () {
      yield* tagRepository.deleteTag(name);
      yield* trigger;
      return yield* listTags;
    });

  return EnvironmentPeerLinks.of({
    list,
    set,
    listTags,
    setTags,
    setTagAccess,
    deleteTag,
    reconcile,
    trigger,
    forgetSource,
    run,
  });
});

export const layer = Layer.effect(EnvironmentPeerLinks, make);
