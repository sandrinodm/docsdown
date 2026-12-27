import { Cause, Console, Effect, FiberSet, Semaphore } from 'effect';
import * as path from 'node:path';

import type { ArchiveMedia } from './archive-media.ts';
import type {
  ArchiveAcquisition,
  ArchiveRecorder,
  ArchiveRunOptions,
  ArchiveRunSummary,
} from './archive-run.types.ts';
import type { ArchiveState, ResourceRank } from './archive-state.ts';
import type { CheckpointWriter } from './checkpoint-writer.ts';
import type { ArchiveFile } from './manifest.ts';
import type { RequestLimits } from './request-policy.ts';

import { fetchMedia } from './archive-media.ts';
import { ArchiveRunError } from './archive-run.types.ts';
import {
  archiveProgress,
  countPending,
  countStrategy,
  makeArchiveState,
  orderedFailures,
} from './archive-state.ts';
import { makeCheckpointWriter } from './checkpoint-writer.ts';
import { causeMessage } from './errors.ts';
import { describeArchiveFile, finalizeManifest } from './manifest.ts';
import { omitUndefined } from './omit-undefined.ts';
import { makeOutputBoundary } from './output-boundary.ts';
import { announceDeferrals, resumeCommand, summarizeRateLimits } from './rate-limit-report.ts';
import {
  CurrentExecutionPermit,
  CurrentRequestLimits,
  DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS,
  deferralOf,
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
  const state = yield* makeArchiveState(options, outputBoundary);
  const checkpoint = checkpointWriter(state);
  const recorder: ArchiveRecorder = {
    writePage: writePageWith(state),
    writeIndex: writeIndexWith(state),
    downloadMedia: downloadMediaWith(state),
    recordFailure: recordFailureWith(state),
  };
  const limits: RequestLimits = {
    concurrency: options.concurrency,
    requestsPerSecond: options.requestsPerSecond,
    maxRateLimitWaitMs: secondsToMs(
      options.maxRateLimitWait ?? DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS,
    ),
    verbose: options.verbose ?? false,
    activity: state.activity,
    queued: () => countPending(state),
    knownCooldowns: options.checkpointing?.restored?.cooldowns ?? new Map(),
  };
  const work = Effect.gen(function* () {
    const acquisition = yield* acquire(recorder);
    yield* FiberSet.awaitEmpty(state.mediaFibers);
    return acquisition;
  }).pipe(Effect.provideService(CurrentRequestLimits, limits));
  const acquisition = yield* checkpoint === undefined
    ? work
    : checkpoint.saveWhile(work).pipe(
        Effect.catchTag('OutputBoundaryError', (error) =>
          Effect.fail(archiveRunError('save checkpoint')(error)),
        ),
        Effect.onError((cause) => keepProgress(state, checkpoint, cause)),
      );
  return yield* summarizeRun(state, acquisition, checkpoint);
}, Effect.scoped);

/**
 * Creates the checkpoint writer of a resumable run, or returns `undefined` for other runs.
 */
const checkpointWriter = (state: ArchiveState): CheckpointWriter | undefined => {
  const { checkpointing } = state.options;
  return (
    checkpointing &&
    makeCheckpointWriter(state.outputBoundary, () =>
      checkpointing.describe(archiveProgress(state, checkpointing.restored?.cooldowns)),
    )
  );
};

/**
 * Stops background downloads of a failed or interrupted run and saves what is left to do, or
 * removes the checkpoint when resuming could not achieve anything.
 */
const keepProgress = (
  state: ArchiveState,
  checkpoint: CheckpointWriter,
  cause: Cause.Cause<unknown>,
) =>
  Effect.gen(function* () {
    yield* FiberSet.clear(state.mediaFibers);
    if (countPending(state) === 0) {
      yield* checkpoint.remove;
      return;
    }

    yield* checkpoint.save;
    if (Cause.hasInterrupts(cause)) {
      yield* Console.log(`Interrupted. Resume with ${resumeCommand(state.rootDirectory)}`);
    }
  }).pipe(Effect.ignore);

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
    // Reserved before the asynchronous validation, so request order decides ties, not disk timing.
    const sequence = state.counts.resourceSequence++;
    const destination = yield* state.outputBoundary
      .resolveFile(candidate)
      .pipe(Effect.mapError(archiveRunError('validate destination')));
    const dedupeKey =
      providerKey === undefined ? `destination:${destination}` : `provider:${providerKey}`;
    if (state.claimedResources.has(dedupeKey)) {
      return undefined;
    }

    state.claimedResources.add(dedupeKey);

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
        strategy: page.strategy,
        order: claim.order,
        sequence: claim.sequence,
      });
      countStrategy(state, page.strategy);
      page.onSaved?.();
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

      state.pendingMedia.set(media, claim.order);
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
        deferralOf(error)
          ? Effect.void
          : recordMediaFailure(state, media, { sequence: claim.sequence, error }),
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
const recordMediaFailure = (
  state: ArchiveState,
  media: ArchiveMedia,
  { sequence, error }: Pick<ResourceClaim, 'sequence'> & { readonly error: unknown },
) =>
  Effect.gen(function* () {
    const failure = { url: media.url, message: causeMessage(error) };
    state.pendingMedia.delete(media);
    state.failures.push({ ...failure, sequence });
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
      state.failures.push({ ...failure, sequence: state.counts.resourceSequence++ });
    });

/**
 * Orders the written pages, finalizes the manifest and builds the run summary.
 */
const summarizeRun = (
  state: ArchiveState,
  acquisition: ArchiveAcquisition,
  checkpoint: CheckpointWriter | undefined,
) =>
  Effect.gen(function* () {
    const { options, rootDirectory } = state;
    const failures = orderedFailures(state);
    const { mediaDownloaded, indexesDownloaded } = state.counts;
    const orderedPages = state.pages
      .toSorted((left, right) => left.order - right.order || left.sequence - right.sequence)
      .map(({ url, title }) => ({ url, title }));
    const pending = countPending(state);
    const isResumable = checkpoint !== undefined && pending > 0;
    const rateLimit = summarizeRateLimits(state.activity, pending, isResumable);
    if (checkpoint) {
      yield* checkpoint.save.pipe(Effect.mapError(archiveRunError('save checkpoint')));
    }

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
    if (checkpoint && !isResumable) {
      yield* checkpoint.remove.pipe(Effect.mapError(archiveRunError('remove checkpoint')));
    }

    yield* announceDeferrals(state.activity, orderedPages.length, pending);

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
