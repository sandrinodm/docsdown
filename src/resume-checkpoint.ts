import { Schema } from 'effect';

import type { ArchiveProgress, CheckpointDocument, RestoredArchive } from './archive-progress.ts';
import type { ArchiveConfig } from './config.ts';
import type { FrontierPage, FrontierSnapshot } from './crawl-frontier.ts';

import { ArchiveConfigSchema } from './config.ts';
import { crawlPageKey } from './crawl-frontier.ts';
import { ArchiveFileSchema } from './manifest.ts';

/**
 * Protocols docsdown sends requests over.
 */
const HTTP_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * Returns whether a saved value is a URL docsdown may request.
 */
const isHttpUrl = (value: string): boolean =>
  URL.canParse(value) && HTTP_PROTOCOLS.has(new URL(value).protocol);

/**
 * URL of a page, media resource or origin.
 */
const HttpUrl = Schema.String.check(Schema.makeFilter(isHttpUrl));

/**
 * Discovery positions and counters.
 */
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * Resource that still has to be downloaded.
 */
const PendingResource = Schema.Struct({
  /**
   * Remote URL.
   */
  url: HttpUrl,

  /**
   * Discovery position.
   */
  order: Count,
});

/**
 * Progress of an unfinished website download, saved as `.docsdown-resume.json`.
 *
 * The file sits in a directory the user can edit or copy from elsewhere, so every path and URL is
 * checked before use. It never contains credentials.
 */
export const ResumeCheckpointSchema = Schema.Struct({
  /**
   * Checkpoint format; other versions cannot be resumed.
   */
  schemaVersion: Schema.Literal(1),

  /**
   * Source and options of the download, as in `docsdown.json`.
   */
  config: ArchiveConfigSchema,

  /**
   * Path prefix the crawl stays within.
   */
  scopePath: Schema.String,

  /**
   * Whether the `llms.txt` indexes still have to be looked up.
   */
  needsDiscovery: Schema.Boolean,

  /**
   * Saved pages.
   */
  pages: Schema.Array(
    Schema.Struct({
      /**
       * Canonical source URL.
       */
      url: HttpUrl,

      /**
       * Document title.
       */
      title: Schema.String,

      /**
       * How the page was acquired.
       */
      strategy: Schema.Literals([
        'markdown-suffix',
        'markdown-content-negotiation',
        'html-conversion',
      ]),

      /**
       * Discovery position.
       */
      order: Count,
    }),
  ),

  /**
   * Saved files with the digest of the content docsdown wrote.
   */
  files: Schema.Array(
    Schema.Struct({
      /**
       * Ownership record.
       */
      file: ArchiveFileSchema,

      /**
       * Discovery position of the resource that owns the file.
       */
      order: Count,
    }),
  ),

  /**
   * Resources that failed for good.
   */
  failures: Schema.Array(
    Schema.Struct({
      /**
       * Resource that could not be archived.
       */
      url: Schema.String,

      /**
       * Failure reason.
       */
      message: Schema.String,
    }),
  ),

  /**
   * Pages that were queued, in flight or deferred.
   */
  pendingPages: Schema.Array(PendingResource),

  /**
   * HTML navigation lookups still owed to saved pages.
   */
  pendingNavigation: Schema.Array(PendingResource),

  /**
   * Media that was queued, in flight or deferred.
   */
  pendingMedia: Schema.Array(PendingResource),

  /**
   * Links of saved pages that were not queued yet.
   */
  discoveredLinks: Schema.Array(HttpUrl),

  /**
   * Deduplication keys of every known page.
   */
  seenPages: Schema.Array(Schema.String),

  /**
   * Finished pages that count toward `--max-pages`.
   */
  dispatchedPages: Count,

  /**
   * Position of the next page to be discovered.
   */
  nextPageOrder: Count,

  /**
   * Position of the next media resource to be discovered.
   */
  nextMediaOrder: Count,

  /**
   * Origins that asked for a pause.
   */
  cooldowns: Schema.Array(
    Schema.Struct({
      /**
       * Normalized origin.
       */
      origin: HttpUrl,

      /**
       * Earliest time of the next request, in epoch milliseconds.
       */
      retryAt: Schema.Finite,
    }),
  ),
});

/**
 * Progress of an unfinished website download.
 */
export type ResumeCheckpoint = typeof ResumeCheckpointSchema.Type;

/**
 * Keys that identify website resources within one archive run.
 */
export const websiteResourceKey = {
  /**
   * Key shared by every alias of a page.
   */
  page: (url: URL): string => `website-page:${crawlPageKey(url)}`,

  /**
   * Key of a discovery index.
   */
  index: (url: string): string => `website-index:${url}`,

  /**
   * Key of a media resource.
   */
  media: (url: string): string => `website-media:${url}`,
};

/**
 * State of a crawl that is about to be saved.
 */
export type CrawlSnapshot = {
  /**
   * Source and options of the download.
   */
  readonly config: ArchiveConfig;

  /**
   * Path prefix the crawl stays within.
   */
  readonly scopePath: string;

  /**
   * Whether the `llms.txt` indexes still have to be looked up.
   */
  readonly needsDiscovery: boolean;

  /**
   * Position of the next media resource to be discovered.
   */
  readonly nextMediaOrder: number;

  /**
   * Queued, deferred and finished pages.
   */
  readonly frontier: FrontierSnapshot;

  /**
   * Saved and pending archive resources.
   */
  readonly progress: ArchiveProgress;
};

/**
 * Converts live pages to their saved form.
 */
const savedPending = (pages: ReadonlyArray<FrontierPage>) =>
  pages.map(({ url, order }) => ({ url: url.href, order }));

/**
 * Builds the checkpoint document of a running crawl.
 */
export const describeCheckpoint = (crawl: CrawlSnapshot): CheckpointDocument => {
  const { config, scopePath, needsDiscovery, nextMediaOrder, frontier, progress } = crawl;
  const checkpoint = {
    schemaVersion: 1,
    config,
    scopePath,
    needsDiscovery,
    pages: progress.pages,
    files: progress.files,
    failures: progress.failures,
    pendingPages: savedPending(frontier.pending),
    pendingNavigation: savedPending(frontier.navigation),
    pendingMedia: progress.pendingMedia,
    discoveredLinks: frontier.discovered,
    seenPages: frontier.seen,
    dispatchedPages: frontier.dispatched,
    nextPageOrder: frontier.nextOrder,
    nextMediaOrder,
    cooldowns: [...progress.cooldowns].map(([origin, retryAt]) => ({ origin, retryAt })),
  };
  return checkpoint;
};

/**
 * Converts saved pages back to their live form.
 */
const livePending = (pages: ResumeCheckpoint['pendingPages']): Array<FrontierPage> =>
  pages.map(({ url, order }) => ({ url: new URL(url), order }));

/**
 * Returns the crawl queue a checkpoint describes.
 */
export const restoredFrontier = (checkpoint: ResumeCheckpoint): FrontierSnapshot => ({
  pending: livePending(checkpoint.pendingPages),
  navigation: livePending(checkpoint.pendingNavigation),
  discovered: checkpoint.discoveredLinks,
  seen: checkpoint.seenPages,
  dispatched: checkpoint.dispatchedPages,
  nextOrder: checkpoint.nextPageOrder,
});

/**
 * Returns the archive results a checkpoint describes. Saved and failed resources stay claimed, so
 * pages that mention them again do not cause another download.
 */
export const restoredArchive = (checkpoint: ResumeCheckpoint): RestoredArchive => {
  const { pages, files, failures, cooldowns } = checkpoint;
  return {
    pages,
    files,
    failures,
    cooldowns: new Map(cooldowns.map(({ origin, retryAt }) => [origin, retryAt])),
    claims: [
      ...pages.map(({ url }) => websiteResourceKey.page(new URL(url))),
      ...files.map(({ file: { kind, url } }) =>
        kind === 'index' ? websiteResourceKey.index(url) : websiteResourceKey.media(url),
      ),
      ...failures.map(({ url }) => websiteResourceKey.media(url)),
    ],
  };
};

/**
 * Returns the checkpoint with the resources behind `missingPaths` queued again instead of saved.
 */
export const requeueMissingFiles = (
  checkpoint: ResumeCheckpoint,
  missingPaths: ReadonlySet<string>,
): ResumeCheckpoint => {
  const missing = checkpoint.files.filter(({ file }) => missingPaths.has(file.path));
  const missingPages = new Set(
    missing.flatMap(({ file }) => (file.kind === 'page' ? [file.url] : [])),
  );
  const requeuedPages = checkpoint.pages.filter(({ url }) => missingPages.has(url));
  const requeuedMedia = missing.filter(({ file }) => file.kind === 'media');
  return {
    ...checkpoint,
    needsDiscovery: checkpoint.needsDiscovery || missing.some(({ file }) => file.kind === 'index'),
    pages: checkpoint.pages.filter(({ url }) => !missingPages.has(url)),
    files: checkpoint.files.filter(({ file }) => !missingPaths.has(file.path)),
    pendingPages: [
      ...checkpoint.pendingPages,
      ...requeuedPages.map(({ url, order }) => ({ url, order })),
    ],
    pendingMedia: [
      ...checkpoint.pendingMedia,
      ...requeuedMedia.map(({ file, order }) => ({ url: file.url, order })),
    ],
    dispatchedPages: Math.max(0, checkpoint.dispatchedPages - requeuedPages.length),
  };
};
