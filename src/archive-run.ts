import type { FileSystem } from 'effect';
import type * as HttpClient from 'effect/http/HttpClient';

import { Data, Effect, Semaphore } from 'effect';
import * as path from 'node:path';

import type { ArchiveMedia } from './archive-media.ts';
import type { ArchiveFile } from './manifest.ts';
import type { OutputBoundary } from './output-boundary.ts';
import type { DownloadStrategy, ProviderKind } from './providers.ts';

import { fetchMedia } from './archive-media.ts';
import { causeMessage } from './errors.ts';
import { describeArchiveFile, finalizeManifest } from './manifest.ts';
import { makeOutputBoundary } from './output-boundary.ts';

/**
 * Inputs that remain constant throughout one archive attempt.
 */
export interface ArchiveRunOptions {
  /**
   * Provider adapter discovering resources for this run.
   */
  readonly provider: ProviderKind;

  /**
   * Canonical source URL persisted in the manifest.
   */
  readonly source: string;

  /**
   * Primary discovery scope retained for schema compatibility.
   */
  readonly scopePath: string;

  /**
   * Exact scopes represented by the archive.
   */
  readonly scopePaths: ReadonlyArray<string>;

  /**
   * Exact destination directory for the archive.
   */
  readonly outputDirectory: string;

  /**
   * Maximum number of concurrent media requests.
   */
  readonly concurrency: number;

  /**
   * Maximum accepted size for one media resource.
   */
  readonly maxMediaBytes: number;

  /**
   * Whether a complete run may remove stale owned files.
   */
  readonly cleanupEnabled: boolean;

  /**
   * Strategy keys that must remain visible even when no page uses them.
   */
  readonly strategyKeys?: ReadonlyArray<DownloadStrategy>;

  /**
   * Optional progress observer invoked when one media resource fails.
   */
  readonly onMediaFailure?: (failure: ArchiveFailure) => Effect.Effect<void>;
}

/**
 * One normalized page ready to be persisted by the archive module.
 */
export interface ArchivePage {
  /**
   * Provider discovery order retained despite concurrent acquisition.
   */
  readonly order?: number;

  /**
   * Provider-supplied resource key used instead of the destination for duplicate suppression.
   */
  readonly dedupeKey?: string;

  /**
   * Canonical source URL.
   */
  readonly url: string;

  /**
   * Searchable document title.
   */
  readonly title: string;

  /**
   * Acquisition strategy used by the provider.
   */
  readonly strategy: DownloadStrategy;

  /**
   * Absolute path selected beneath the archive root.
   */
  readonly destination: string;

  /**
   * Complete Markdown document to write.
   */
  readonly content: string;
}

/**
 * One optional site-supplied discovery index preserved verbatim in the archive.
 */
export interface ArchiveIndex {
  /**
   * Provider discovery order used to resolve destination collisions deterministically.
   */
  readonly order?: number;

  /**
   * Provider-supplied resource key used instead of the destination for duplicate suppression.
   */
  readonly dedupeKey?: string;

  /**
   * Canonical source URL.
   */
  readonly url: string;

  /**
   * Absolute path selected beneath the archive root.
   */
  readonly destination: string;

  /**
   * Unmodified index content supplied by the documentation site.
   */
  readonly content: string;
}

/**
 * Recoverable provider or resource failure included in a partial manifest.
 */
export interface ArchiveFailure {
  /**
   * Resource that could not be archived.
   */
  readonly url: string;

  /**
   * Human-readable normalized failure reason.
   */
  readonly message: string;
}

/**
 * Provider-facing interface for recording resources without owning archive state.
 */
export interface ArchiveRecorder {
  /**
   * Writes one normalized page unless its destination was already claimed.
   */
  readonly writePage: (
    page: ArchivePage,
  ) => Effect.Effect<boolean, ArchiveRunError, FileSystem.FileSystem>;

  /**
   * Writes one site-supplied discovery index unless its destination was already claimed.
   */
  readonly writeIndex: (
    index: ArchiveIndex,
  ) => Effect.Effect<boolean, ArchiveRunError, FileSystem.FileSystem>;

  /**
   * Queues one media resource unless its destination was already claimed.
   */
  readonly downloadMedia: (
    media: ArchiveMedia,
  ) => Effect.Effect<boolean, ArchiveRunError, FileSystem.FileSystem | HttpClient.HttpClient>;

  /**
   * Records a recoverable provider failure without aborting the archive attempt.
   */
  readonly recordFailure: (failure: ArchiveFailure) => Effect.Effect<void>;
}

/**
 * Completion metadata returned by provider acquisition.
 */
export interface ArchiveAcquisition {
  /**
   * Whether undispatched pages or repository entries remained.
   */
  readonly truncated: boolean;
}

/**
 * Stable user-facing result shared by provider adapters.
 */
export interface ArchiveRunSummary {
  /**
   * Provider adapter that produced this archive.
   */
  readonly provider: ProviderKind;

  /**
   * Absolute archive directory.
   */
  readonly rootDirectory: string;

  /**
   * Number of page files successfully written.
   */
  readonly pagesDownloaded: number;

  /**
   * Number of media files successfully written.
   */
  readonly mediaDownloaded: number;

  /**
   * Number of optional site-supplied discovery indexes successfully written.
   */
  readonly indexesDownloaded: number;

  /**
   * Number of stale owned files removed.
   */
  readonly filesRemoved: number;

  /**
   * Number of locally modified stale files preserved.
   */
  readonly filesPreserved: number;

  /**
   * Number of stale-file cleanup operations that failed.
   */
  readonly cleanupFailures: number;

  /**
   * Whether the provider left resources undispatched.
   */
  readonly truncated: boolean;

  /**
   * Search index entries for pages written by this run.
   */
  readonly pages: ReadonlyArray<{ readonly url: string; readonly title: string }>;

  /**
   * Recoverable resource failures that made the run partial.
   */
  readonly failures: ReadonlyArray<{ readonly url: string; readonly message: string }>;
}

/**
 * Typed infrastructure or archive-policy failure that aborts a run.
 */
export class ArchiveRunError extends Data.TaggedError('ArchiveRunError')<{
  /**
   * Operation that could not be completed.
   */
  readonly operation: string;

  /**
   * Human-readable failure reason.
   */
  readonly message: string;

  /**
   * Original failure retained for diagnostics.
   */
  readonly cause: unknown;
}> {}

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
  };
  const recorder: ArchiveRecorder = {
    writePage: writePageWith(state),
    writeIndex: writeIndexWith(state),
    downloadMedia: downloadMediaWith(state),
    recordFailure: recordFailureWith(state),
  };
  const acquisition = yield* acquire(recorder);
  return yield* summarizeRun(state, acquisition);
});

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
 * Claims and downloads one media request under the run concurrency limit.
 *
 * Media failures are recorded and reported but never abort the run; the page that referenced the
 * media still succeeds and keeps its remote link.
 */
const downloadMediaWith =
  (state: ArchiveState): ArchiveRecorder['downloadMedia'] =>
  (media) =>
    Effect.gen(function* () {
      const claim = yield* claimResource(state, media.destination, media.dedupeKey, media.order);
      if (!claim) {
        return false;
      }

      return yield* state.mediaSemaphore
        .withPermit(writeMedia(state, media, claim))
        .pipe(Effect.catch((error) => recordMediaFailure(state, media, error)));
    });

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
    return true;
  });

/**
 * Records a media download failure, tells the run's observer about it and reports the media as not
 * written.
 */
const recordMediaFailure = (state: ArchiveState, media: ArchiveMedia, error: unknown) =>
  Effect.gen(function* () {
    const failure = { url: media.url, message: causeMessage(error) };
    state.failures.push(failure);
    if (state.options.onMediaFailure) {
      yield* state.options.onMediaFailure(failure);
    }

    return false;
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
    }).pipe(Effect.mapError(archiveRunError('finalize manifest')));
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
    } satisfies ArchiveRunSummary;
  });
