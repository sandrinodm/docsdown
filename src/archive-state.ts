import { Effect, FiberSet, Semaphore } from 'effect';

import type { ArchiveMedia } from './archive-media.ts';
import type { ArchiveProgress, RestoredArchive, SavedPage } from './archive-progress.ts';
import type { ArchiveFailure, ArchiveRunOptions } from './archive-run.types.ts';
import type { ArchiveFile } from './manifest.ts';
import type { OutputBoundary } from './output-boundary.ts';
import type { DownloadStrategy } from './providers.ts';
import type { RequestActivity } from './request-policy.ts';

import { makeRequestActivity } from './request-policy.ts';

/**
 * Position of a resource in the provider's discovery order, used to decide which resource owns a
 * contested file.
 */
export interface ResourceRank {
  /**
   * Provider-supplied discovery order.
   */
  readonly order: number;

  /**
   * Claim sequence that breaks ties between resources with the same order.
   */
  readonly sequence: number;
}

/**
 * Everything one archive run accumulates while providers record resources, plus the claim
 * bookkeeping that keeps concurrent providers deterministic.
 */
export type ArchiveState = {
  /**
   * Inputs of this run.
   */
  readonly options: ArchiveRunOptions;

  /**
   * Absolute archive directory.
   */
  readonly rootDirectory: string;

  /**
   * Filesystem boundary every write goes through.
   */
  readonly outputBoundary: OutputBoundary;

  /**
   * Pages written so far, with their rank for ordering the manifest.
   */
  readonly pages: Array<SavedPage & ResourceRank>;

  /**
   * The file that currently owns each archive-relative path, with its rank.
   */
  readonly files: Map<string, { readonly file: ArchiveFile } & ResourceRank>;

  /**
   * Recoverable failures with their position among all resources. Background downloads finish in
   * any order; {@link orderedFailures} puts their failures back in discovery order.
   */
  readonly failures: Array<ArchiveFailure & Pick<ResourceRank, 'sequence'>>;

  /**
   * Pages written per acquisition strategy.
   */
  readonly strategies: Record<string, number>;

  /**
   * Counters that grow as resources are claimed and written.
   */
  readonly counts: {
    /**
     * Media files written.
     */
    mediaDownloaded: number;

    /**
     * Discovery indexes written.
     */
    indexesDownloaded: number;

    /**
     * Next claim sequence number.
     */
    resourceSequence: number;
  };

  /**
   * Provider keys and destinations already claimed.
   */
  readonly claimedResources: Set<string>;

  /**
   * One permit per destination, serializing ownership checks and writes.
   */
  readonly destinationSemaphores: Map<string, Semaphore.Semaphore>;

  /**
   * Limits concurrent media downloads to the run's concurrency.
   */
  readonly mediaSemaphore: Semaphore.Semaphore;

  /**
   * Media claimed but neither saved nor failed, with the discovery order of each.
   */
  readonly pendingMedia: Map<ArchiveMedia, number>;

  /**
   * Background media downloads.
   */
  readonly mediaFibers: FiberSet.FiberSet<void>;

  /**
   * Rate-limit bookkeeping of this run.
   */
  readonly activity: RequestActivity;
};

/**
 * Creates the state of one run, filled with the results of the run it continues, if any.
 */
export const makeArchiveState = Effect.fnUntraced(function* (
  options: ArchiveRunOptions,
  outputBoundary: OutputBoundary,
) {
  const state: ArchiveState = {
    options,
    rootDirectory: outputBoundary.rootDirectory,
    outputBoundary,
    pages: [],
    files: new Map(),
    failures: [],
    strategies: Object.fromEntries((options.strategyKeys ?? []).map((strategy) => [strategy, 0])),
    counts: { mediaDownloaded: 0, indexesDownloaded: 0, resourceSequence: 0 },
    claimedResources: new Set(),
    destinationSemaphores: new Map(),
    mediaSemaphore: yield* Semaphore.make(options.concurrency),
    pendingMedia: new Map(),
    mediaFibers: yield* FiberSet.make<void>(),
    activity: makeRequestActivity(),
  };
  const restored = options.checkpointing?.restored;
  if (restored) {
    restoreResults(state, restored);
  }

  return state;
});

/**
 * Counts one saved page toward its acquisition strategy.
 */
export const countStrategy = ({ strategies }: ArchiveState, strategy: DownloadStrategy): void => {
  strategies[strategy] = (strategies[strategy] ?? 0) + 1;
};

/**
 * Adds the results of an earlier run, so this run reports and finalizes the combined archive.
 */
const restoreResults = (state: ArchiveState, restored: RestoredArchive): void => {
  const { counts } = state;
  for (const [sequence, page] of restored.pages.entries()) {
    state.pages.push({ ...page, sequence });
    countStrategy(state, page.strategy);
  }

  for (const [sequence, { file, order }] of restored.files.entries()) {
    state.files.set(file.path, { file, order, sequence });
    counts.mediaDownloaded += file.kind === 'media' ? 1 : 0;
    counts.indexesDownloaded += file.kind === 'index' ? 1 : 0;
  }

  for (const [sequence, failure] of restored.failures.entries()) {
    state.failures.push({ ...failure, sequence });
  }

  for (const claim of restored.claims) {
    state.claimedResources.add(`provider:${claim}`);
  }

  // Restored resources were claimed first, whatever is claimed from here on.
  counts.resourceSequence = Math.max(
    restored.pages.length,
    restored.files.length,
    restored.failures.length,
  );
};

/**
 * Returns the failures in discovery order, so equal runs write equal manifests.
 */
export const orderedFailures = ({ failures }: ArchiveState): Array<ArchiveFailure> =>
  failures
    .toSorted((left, right) => left.sequence - right.sequence)
    .map(({ url, message }) => ({ url, message }));

/**
 * Describes the results recorded so far.
 */
export const archiveProgress = (
  state: ArchiveState,
  earlierCooldowns: ReadonlyMap<string, number> | undefined,
): ArchiveProgress => ({
  pages: state.pages.map(({ url, title, strategy, order }) => ({ url, title, strategy, order })),
  files: [...state.files.values()].map(({ file, order }) => ({ file, order })),
  failures: orderedFailures(state),
  pendingMedia: [...state.pendingMedia].map(([{ url }, order]) => ({ url, order })),
  cooldowns: new Map([
    ...(earlierCooldowns ?? []),
    ...[...state.activity.deferred.values()].map(
      ({ origin, retryAt }) => [origin, retryAt] as const,
    ),
  ]),
});

/**
 * Counts everything the run still has to do, including media.
 */
export const countPending = (state: ArchiveState): number =>
  (state.options.countPending?.() ?? 0) + state.pendingMedia.size;
