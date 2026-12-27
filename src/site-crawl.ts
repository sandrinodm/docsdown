import * as path from 'node:path';

import type { ArchiveCheckpointing } from './archive-progress.ts';
import type { CrawlFrontier } from './crawl-frontier.ts';
import type { LocalizationPolicy } from './markdown.ts';
import type { DownloadOptions } from './providers.ts';
import type { ResumeCheckpoint } from './resume-checkpoint.ts';

import { makeArchiveConfig } from './config.ts';
import { makeCrawlFrontier, pageDestination } from './crawl-frontier.ts';
import { isInScope, isMediaUrl, mediaFilePath, scopePathFor } from './paths.ts';
import { describeCheckpoint, restoredArchive, restoredFrontier } from './resume-checkpoint.ts';

/**
 * State shared by the steps of one website download.
 */
export type SiteCrawl = {
  /**
   * Options the download was started with.
   */
  readonly options: DownloadOptions;

  /**
   * Normalized URL the crawl starts from.
   */
  readonly startUrl: URL;

  /**
   * Path prefix every crawled page must stay within.
   */
  readonly scopePath: string;

  /**
   * Absolute archive directory.
   */
  readonly rootDirectory: string;

  /**
   * Pages waiting to be crawled.
   */
  readonly frontier: CrawlFrontier;

  /**
   * Where localized pages and media are written.
   */
  readonly localizationPolicy: LocalizationPolicy;

  /**
   * Reserves the next media order, so media keep the order in which pages referenced them.
   */
  readonly nextMediaOrder: () => number;

  /**
   * Makes the crawl resumable.
   */
  readonly checkpointing: ArchiveCheckpointing;

  /**
   * How far the crawl got.
   */
  readonly progress: {
    /**
     * Whether the discovery indexes still have to be looked up.
     */
    needsDiscovery: boolean;

    /**
     * Whether at least one page was archived.
     */
    hasSuccessfulPage: boolean;

    /**
     * Whether the site stayed rate limited for longer than the run waits.
     */
    isPaused: boolean;
  };
};

/**
 * Counts what the crawl has left to do besides media.
 */
export const countPendingWork = ({ frontier, progress }: SiteCrawl): number =>
  frontier.countPending() + (progress.needsDiscovery ? 1 : 0);

/**
 * Builds the shared crawl state for a download starting at `startUrl`, continuing `checkpoint` when
 * given.
 */
export const makeSiteCrawl = (
  options: DownloadOptions,
  startUrl: URL,
  checkpoint: ResumeCheckpoint | undefined,
): SiteCrawl => {
  const scopePath = scopePathFor(startUrl);
  const rootDirectory = path.resolve(options.outputDirectory);
  const config = makeArchiveConfig({ ...options, provider: 'website' }, 'website');
  const frontier = makeCrawlFrontier({
    startUrl,
    scopePath,
    maxPages: options.maxPages,
    resumeFrom: checkpoint && restoredFrontier(checkpoint),
  });
  const progress = {
    needsDiscovery: checkpoint?.needsDiscovery ?? !options.singlePage,
    hasSuccessfulPage: (checkpoint?.pages.length ?? 0) > 0,
    isPaused: false,
  };
  let mediaOrder = checkpoint?.nextMediaOrder ?? 0;
  return {
    options,
    startUrl,
    scopePath,
    rootDirectory,
    frontier,
    progress,
    localizationPolicy: {
      pageFile: (url) =>
        isInScope(url, startUrl, scopePath) && !isMediaUrl(url)
          ? pageDestination(rootDirectory, url)
          : undefined,
      mediaFile: (url) => mediaFilePath(rootDirectory, url),
    },
    nextMediaOrder: () => mediaOrder++,
    checkpointing: {
      restored: checkpoint && restoredArchive(checkpoint),
      describe: (archiveProgress) =>
        describeCheckpoint({
          config,
          scopePath,
          needsDiscovery: progress.needsDiscovery,
          nextMediaOrder: mediaOrder,
          frontier: frontier.snapshot(),
          progress: archiveProgress,
        }),
    },
  };
};
