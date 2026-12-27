import type { FileSystem, Effect } from 'effect';
import type * as HttpClient from 'effect/http/HttpClient';

import { Data } from 'effect';

import type { ArchiveMedia } from './archive-media.ts';
import type { ArchiveCheckpointing } from './archive-progress.ts';
import type { DownloadStrategy, ProviderKind } from './providers.ts';
import type { RateLimitReport } from './rate-limit-report.ts';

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
   * Maximum number of concurrent media downloads, and of requests to one origin.
   */
  readonly concurrency: number;

  /**
   * Request starts per second and origin; omission leaves normal traffic unpaced.
   */
  readonly requestsPerSecond?: number;

  /**
   * Seconds to wait out cooldowns of one origin before deferring it.
   */
  readonly maxRateLimitWait?: number;

  /**
   * Whether every failed request attempt is printed.
   */
  readonly verbose?: boolean;

  /**
   * Counts provider work besides media that is queued or deferred.
   */
  readonly countPending?: () => number;

  /**
   * Makes the run resumable; omission saves no checkpoint.
   */
  readonly checkpointing?: ArchiveCheckpointing;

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

  /**
   * Runs in the same step that records the page as saved, so a checkpoint sees both or neither.
   */
  readonly onSaved?: () => void;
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
   * Queues one media resource unless its destination was already claimed. The download runs in the
   * background and is finished, failed or deferred by the time the archive run ends.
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

  /**
   * Rate-limit outcome, present when a server throttled the run or work was deferred.
   */
  readonly rateLimit?: RateLimitReport;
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
