import type { ArchiveFailure } from './archive-run.types.ts';
import type { ArchiveFile } from './manifest.ts';
import type { DownloadStrategy } from './providers.ts';

/**
 * One page written to the archive.
 */
export type SavedPage = {
  /**
   * Canonical source URL.
   */
  readonly url: string;

  /**
   * Searchable document title.
   */
  readonly title: string;

  /**
   * How the page was acquired.
   */
  readonly strategy: DownloadStrategy;

  /**
   * Discovery position.
   */
  readonly order: number;
};

/**
 * One file written to the archive.
 */
export type SavedFile = {
  /**
   * Ownership record, including the digest of the content docsdown wrote.
   */
  readonly file: ArchiveFile;

  /**
   * Discovery position of the resource that owns the file.
   */
  readonly order: number;
};

/**
 * One media resource that is neither saved nor failed.
 */
export type PendingMedia = {
  /**
   * Remote media URL.
   */
  readonly url: string;

  /**
   * Discovery position.
   */
  readonly order: number;
};

/**
 * Archive results recorded so far, taken at one consistent moment.
 */
export type ArchiveProgress = {
  /**
   * Saved pages in the order they were written.
   */
  readonly pages: ReadonlyArray<SavedPage>;

  /**
   * Saved files in the order they were written.
   */
  readonly files: ReadonlyArray<SavedFile>;

  /**
   * Recoverable failures in discovery order.
   */
  readonly failures: ReadonlyArray<ArchiveFailure>;

  /**
   * Media still to be downloaded.
   */
  readonly pendingMedia: ReadonlyArray<PendingMedia>;

  /**
   * Outstanding cooldowns: epoch milliseconds by origin.
   */
  readonly cooldowns: ReadonlyMap<string, number>;
};

/**
 * Results of an earlier run that a new run continues from.
 */
export type RestoredArchive = Omit<ArchiveProgress, 'pendingMedia'> & {
  /**
   * Provider keys of the resources that must not be downloaded again.
   */
  readonly claims: ReadonlyArray<string>;
};

/**
 * Provider-defined document that describes an unfinished run.
 */
export type CheckpointDocument = {
  /**
   * Format of the document.
   */
  readonly schemaVersion: number;
};

/**
 * Lets an interrupted or deferred run be continued later.
 */
export type ArchiveCheckpointing = {
  /**
   * Adds the provider's own progress to the archive's and returns the document to save. Runs
   * synchronously, so both halves describe the same moment.
   */
  readonly describe: (progress: ArchiveProgress) => CheckpointDocument;

  /**
   * Results to continue from, or `undefined` for a new archive.
   */
  readonly restored: RestoredArchive | undefined;
};
