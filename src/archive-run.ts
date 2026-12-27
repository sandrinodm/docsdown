import { Effect, FiberSet, Semaphore } from 'effect';
import * as path from 'node:path';

import type { ArchiveMedia } from './archive-media.ts';
import type {
  ArchiveAcquisition,
  ArchiveFailure,
  ArchiveRecorder,
  ArchiveRunOptions,
  ArchiveRunSummary,
} from './archive-run.types.ts';
import type { ArchiveFile } from './manifest.ts';
import type { OutputBoundary } from './output-boundary.ts';
import type { RequestActivity } from './request-policy.ts';

import { fetchMedia } from './archive-media.ts';
import { ArchiveRunError } from './archive-run.types.ts';
import { causeMessage } from './errors.ts';
import { describeArchiveFile, finalizeManifest } from './manifest.ts';
import { omitUndefined } from './omit-undefined.ts';
import { makeOutputBoundary } from './output-boundary.ts';
import { announceDeferrals, summarizeRateLimits } from './rate-limit-report.ts';
import {
  CurrentExecutionPermit,
  CurrentRequestLimits,
  DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS,
  deferralOf,
  makeRequestActivity,
  secondsToMs,
} from './request-policy.ts';

/**
 * Converts an unknown infrastructure failure into the archive module's typed error channel.
 */
const archiveRunError =
  (operation: string) =>
  (cause: unknown): ArchiveRunError =>
    new ArchiveRunError({
      operation,
      message: causeMessage(cause),
      cause,
    });

/**
 * Position of a resource in the provider's discovery order, used to decide which resource owns a
 * contested file.
 */
interface ResourceRank {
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
 * Whether `incumbent` keeps a destination that `challenger` also wants.
 *
 * The later discovery order wins, with the later claim breaking ties, so the file on disk matches
 * what a sequential run would leave behind no matter which concurrent write finishes first.
 */
const outranks = (incumbent: ResourceRank, challenger: ResourceRank): boolean =>
  incumbent.order > challenger.order ||
  (incumbent.order === challenger.order && incumbent.sequence > challenger.sequence);

/**
 * A resource that won its claim: where it goes and how it ranks against rivals for that file.
 */
type ResourceClaim = ResourceRank & {
  /**
   * Validated absolute destination beneath the archive root.
   */
  readonly destination: string;
};

/**
 * Everything one archive run accumulates while providers record resources, plus the claim
 * bookkeeping that keeps concurrent providers deterministic.
 */
type ArchiveState = {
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
  readonly pages: Array<{ readonly url: string; readonly title: string } & ResourceRank>;

  /**
   * The file that currently owns each archive-relative path, with its rank.
   */
  readonly files: Map<string, { readonly file: ArchiveFile } & ResourceRank>;

  /**
   * Recoverable failures in the order they happened.
   */
  readonly failures: Array<ArchiveFailure>;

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
   * Media claimed but neither saved nor failed.
   */
  readonly pendingMedia: Set<ArchiveMedia>;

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
 * Runs provider acquisition while owning persistence, accounting, cleanup, and manifest
 * finalization.
 */
export const runArchive = Effect.fn('runArchive')(function* <E, R>(
  options: ArchiveRunOptions,
  acquire: (archive: ArchiveRecorder) => Effect.Effect<ArchiveAcquisition, E, R>,
) {
  const rootDirectory = path.resolve(options.outputDirectory);
  const outputBoundary = yield* makeOutputBoundary(rootDirectory).pipe(
    Effect.mapError(archiveRunError('create archive root')),
  );
  const state: ArchiveState = {
    options,
    rootDirectory,
    outputBoundary,
    pages: [],
    files: new Map(),
    failures: [],
    strategies: Object.fromEntries((options.strategyKeys ?? []).map((strategy) => [strategy, 0])),
    counts: { mediaDownloaded: 0, indexesDownloaded: 0, resourceSequence: 0 },
    claimedResources: new Set(),
    destinationSemaphores: new Map(),
    mediaSemaphore: yield* Semaphore.make(options.concurrency),
    pendingMedia: new Set(),
    mediaFibers: yield* FiberSet.make<void>(),
    activity: makeRequestActivity(),
  };
  const recorder: ArchiveRecorder = {
    writePage: writePageWith(state),
    writeIndex: writeIndexWith(state),
    downloadMedia: downloadMediaWith(state),
    recordFailure: recordFailureWith(state),
  };
  const acquisition = yield* acquire(recorder).pipe(
    Effect.provideService(CurrentRequestLimits, {
      concurrency: options.concurrency,
      requestsPerSecond: options.requestsPerSecond,
      maxRateLimitWaitMs: secondsToMs(
        options.maxRateLimitWait ?? DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS,
      ),
      verbose: options.verbose ?? false,
      activity: state.activity,
      queued: () => countPending(state),
    }),
  );
  yield* FiberSet.awaitEmpty(state.mediaFibers);
  return yield* summarizeRun(state, acquisition);
}, Effect.scoped);

/**
 * Counts everything the run still has to do, including media.
 */
const countPending = (state: ArchiveState): number =>
  (state.options.countPending?.() ?? 0) + state.pendingMedia.size;

/**
 * Returns the per-destination permit that serializes ownership checks and writes.
 */
const destinationSemaphore = (state: ArchiveState, destination: string): Semaphore.Semaphore => {
  const existing = state.destinationSemaphores.get(destination);
  if (existing) {
    return existing;
  }

  const created = Semaphore.makeUnsafe(1);
  state.destinationSemaphores.set(destination, created);
  return created;
};

/**
 * Validates, deduplicates, and allocates deterministic ordering for one provider resource. Succeeds
 * with `undefined` when the resource was already claimed.
 *
 * Validation intentionally precedes duplicate suppression so an invalid destination can never be
 * hidden by a previously claimed provider key.
 */
const claimResource = (
  state: ArchiveState,
  candidate: string,
  providerKey: string | undefined,
  requestedOrder: number | undefined,
) =>
  Effect.gen(function* () {
    const destination = yield* state.outputBoundary
      .resolveFile(candidate)
      .pipe(Effect.mapError(archiveRunError('validate destination')));
    const dedupeKey =
      providerKey === undefined ? `destination:${destination}` : `provider:${providerKey}`;
    if (state.claimedResources.has(dedupeKey)) {
      return undefined;
    }

    state.claimedResources.add(dedupeKey);

    const sequence = state.counts.resourceSequence++;
    return { destination, sequence, order: requestedOrder ?? sequence } satisfies ResourceClaim;
  });

/**
 * Persists a candidate unless a higher-ranked resource already owns the destination.
 */
const writeOwnedFile = (
  state: ArchiveState,
  claim: ResourceClaim,
  file: ArchiveFile,
  content: string | Uint8Array,
) =>
  destinationSemaphore(state, claim.destination).withPermit(
    Effect.gen(function* () {
      const existing = state.files.get(file.path);
      if (existing && outranks(existing, claim)) {
        return;
      }

      yield* state.outputBoundary.writeFile(claim.destination, content);
      state.files.set(file.path, { file, order: claim.order, sequence: claim.sequence });
    }),
  );

/**
 * Claims and persists one normalized Markdown page.
 */
const writePageWith =
  (state: ArchiveState): ArchiveRecorder['writePage'] =>
  (page) =>
    Effect.gen(function* () {
      const claim = yield* claimResource(state, page.destination, page.dedupeKey, page.order);
      if (!claim) {
        return false;
      }

      const file = describeArchiveFile(state.rootDirectory, claim.destination, {
        kind: 'page',
        url: page.url,
        content: page.content,
      });
      yield* writeOwnedFile(state, claim, file, page.content).pipe(
        Effect.mapError(archiveRunError('write page')),
      );

      state.pages.push({
        url: page.url,
        title: page.title,
        order: claim.order,
        sequence: claim.sequence,
      });
      state.strategies[page.strategy] = (state.strategies[page.strategy] ?? 0) + 1;
      return true;
    });

/**
 * Claims and persists one site-supplied discovery index without counting it as a documentation
 * page.
 */
const writeIndexWith =
  (state: ArchiveState): ArchiveRecorder['writeIndex'] =>
  (index) =>
    Effect.gen(function* () {
      const claim = yield* claimResource(state, index.destination, index.dedupeKey, index.order);
      if (!claim) {
        return false;
      }

      const file = describeArchiveFile(state.rootDirectory, claim.destination, {
        kind: 'index',
        url: index.url,
        content: index.content,
      });
      yield* writeOwnedFile(state, claim, file, index.content).pipe(
        Effect.mapError(archiveRunError('write index')),
      );

      state.counts.indexesDownloaded += 1;
      return true;
    });

/**
 * Claims one media request and downloads it in the background under the run concurrency limit.
 *
 * Media failures are recorded and reported but never abort the run; the page that referenced the
 * media still succeeds.
 */
const downloadMediaWith =
  (state: ArchiveState): ArchiveRecorder['downloadMedia'] =>
  (media) =>
    Effect.gen(function* () {
      const claim = yield* claimResource(state, media.destination, media.dedupeKey, media.order);
      if (!claim) {
        return false;
      }

      state.pendingMedia.add(media);
      yield* FiberSet.run(state.mediaFibers, settleMedia(state, media, claim));
      return true;
    });

/**
 * Downloads one claimed media resource and settles it as saved or failed. Media of a paused origin
 * stays pending.
 */
const settleMedia = (state: ArchiveState, media: ArchiveMedia, claim: ResourceClaim) =>
  state.mediaSemaphore
    .withPermit(
      writeMedia(state, media, claim).pipe(
        Effect.provideService(CurrentExecutionPermit, state.mediaSemaphore),
      ),
    )
    .pipe(
      Effect.catch((error) =>
        deferralOf(error) ? Effect.void : recordMediaFailure(state, media, error),
      ),
    );

/**
 * Fetches one claimed media resource and writes it to its destination.
 */
const writeMedia = (state: ArchiveState, media: ArchiveMedia, claim: ResourceClaim) =>
  Effect.gen(function* () {
    const content = yield* fetchMedia(media, state.options.maxMediaBytes);
    const file = describeArchiveFile(state.rootDirectory, claim.destination, {
      kind: 'media',
      url: media.url,
      content,
    });
    yield* writeOwnedFile(state, claim, file, content);
    state.counts.mediaDownloaded += 1;
    state.pendingMedia.delete(media);
  });

/**
 * Records a media download failure and tells the run's observer about it.
 */
const recordMediaFailure = (state: ArchiveState, media: ArchiveMedia, error: unknown) =>
  Effect.gen(function* () {
    const failure = { url: media.url, message: causeMessage(error) };
    state.pendingMedia.delete(media);
    state.failures.push(failure);
    if (state.options.onMediaFailure) {
      yield* state.options.onMediaFailure(failure);
    }
  });

/**
 * Adds one provider-reported failure to the ordered run ledger.
 */
const recordFailureWith =
  (state: ArchiveState): ArchiveRecorder['recordFailure'] =>
  (failure) =>
    Effect.sync(() => {
      state.failures.push(failure);
    });

/**
 * Orders the written pages, finalizes the manifest and builds the run summary.
 */
const summarizeRun = (state: ArchiveState, acquisition: ArchiveAcquisition) =>
  Effect.gen(function* () {
    const { options, rootDirectory, failures } = state;
    const { mediaDownloaded, indexesDownloaded } = state.counts;
    const orderedPages = state.pages
      .toSorted((left, right) => left.order - right.order || left.sequence - right.sequence)
      .map(({ url, title }) => ({ url, title }));
    const rateLimit = summarizeRateLimits(state.activity, countPending(state));
    const manifest = yield* finalizeManifest(rootDirectory, {
      provider: options.provider,
      source: options.source,
      scopePath: options.scopePath,
      scopePaths: options.scopePaths,
      pagesDownloaded: orderedPages.length,
      mediaDownloaded,
      indexesDownloaded,
      pages: orderedPages,
      strategies: state.strategies,
      failures,
      files: [...state.files.values()].map(({ file }) => file),
      truncated: acquisition.truncated,
      cleanupEnabled: options.cleanupEnabled,
      ...omitUndefined({ rateLimit }),
    }).pipe(Effect.mapError(archiveRunError('finalize manifest')));
    yield* announceDeferrals(state.activity, orderedPages.length, countPending(state));

    return {
      provider: options.provider,
      rootDirectory,
      pagesDownloaded: orderedPages.length,
      mediaDownloaded,
      indexesDownloaded,
      filesRemoved: manifest.removed.length,
      filesPreserved: manifest.preserved.length,
      cleanupFailures: manifest.cleanupFailures.length,
      truncated: acquisition.truncated,
      pages: orderedPages,
      failures,
      ...omitUndefined({ rateLimit }),
    } satisfies ArchiveRunSummary;
  });
