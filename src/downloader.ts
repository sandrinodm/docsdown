import { Console, Effect, Result } from 'effect';

import type { ArchiveMedia } from './archive-media.ts';
import type { ArchiveRecorder } from './archive-run.types.ts';
import type { FrontierPage } from './crawl-frontier.ts';
import type { DownloadOptions } from './providers.ts';
import type { ResumeCheckpoint } from './resume-checkpoint.ts';
import type { SiteCrawl } from './site-crawl.ts';
import type { DocumentStrategy } from './website-fetch.ts';

import { runArchive } from './archive-run.ts';
import { pageDestination } from './crawl-frontier.ts';
import { DownloadError, parseInput } from './errors.ts';
import { localizeDocument } from './markdown.ts';
import { omitUndefined } from './omit-undefined.ts';
import { packageUserAgent } from './package.ts';
import { fallbackTitle, withFrontmatter } from './page-metadata.ts';
import { fetchPageSource } from './page-source.ts';
import { isInScope, mediaFilePath, normalizeUrl, pageFilePath } from './paths.ts';
import { CurrentRetryBudget } from './request-policy.ts';
import { websiteResourceKey } from './resume-checkpoint.ts';
import { countPendingWork, makeSiteCrawl } from './site-crawl.ts';
import { discoverHtmlLinks, discoverLlmsIndexes, extractHtmlLinks } from './website-fetch.ts';

/**
 * Accept header sent for page media: images and video first, anything else as a last resort.
 */
const MEDIA_ACCEPT = 'image/*,video/*,*/*;q=0.1';

/**
 * The strategies a website archive always reports, even when no page used them.
 */
const WEBSITE_STRATEGIES: ReadonlyArray<DocumentStrategy> = [
  'markdown-suffix',
  'markdown-content-negotiation',
  'html-conversion',
];

/**
 * Archives one documentation subtree, localizes its media, and finalizes safe ownership metadata.
 *
 * Cleanup occurs only after a failure-free, untruncated crawl. The returned Effect requires
 * filesystem and HTTP adapters, and fails with an `InvalidOptionsError` for a malformed URL or a
 * `DownloadError` when no page could be downloaded. A site that stays rate limited produces a
 * partial archive instead, even without any page. With `checkpoint`, it continues that download and
 * reports the combined archive.
 */
export const downloadSite = Effect.fn('downloadSite')(function* (
  options: DownloadOptions,
  checkpoint?: ResumeCheckpoint,
) {
  const startUrl = yield* parseInput(() => normalizeUrl(options.url));
  const crawl = makeSiteCrawl(options, startUrl, checkpoint);
  return yield* runArchive(
    omitUndefined({
      provider: 'website' as const,
      source: startUrl.href,
      scopePath: crawl.scopePath,
      scopePaths: [crawl.scopePath],
      outputDirectory: crawl.rootDirectory,
      concurrency: options.concurrency,
      requestsPerSecond: options.requestsPerSecond,
      maxRateLimitWait: options.maxRateLimitWait,
      verbose: options.verbose,
      countPending: () => countPendingWork(crawl),
      checkpointing: crawl.checkpointing,
      maxMediaBytes: options.maxMediaBytes,
      cleanupEnabled: !options.keepStale,
      strategyKeys: WEBSITE_STRATEGIES,
      onMediaFailure: options.verbose ? reportMediaFailure : undefined,
    }),
    (archive) =>
      Effect.gen(function* () {
        if (checkpoint) {
          yield* finishSavedPages(crawl, archive, checkpoint);
        }

        return yield* crawlSite(crawl, archive);
      }),
  );
});

/**
 * Reports recoverable media failures without changing the run result.
 */
const reportMediaFailure = (failure: { readonly url: string; readonly message: string }) =>
  Console.log(`Skipped media ${failure.url}: ${failure.message}`);

/**
 * Downloads the media and looks up the navigation that pages saved by an earlier run still need,
 * without requesting those pages again.
 */
const finishSavedPages = Effect.fnUntraced(function* (
  crawl: SiteCrawl,
  archive: ArchiveRecorder,
  checkpoint: ResumeCheckpoint,
) {
  const { frontier, options } = crawl;
  yield* Effect.forEach(
    checkpoint.pendingMedia,
    ({ url, order }) => archive.downloadMedia(websiteMedia(crawl, new URL(url), order)),
    { discard: true },
  );
  yield* Effect.forEach(
    frontier.pendingNavigation(),
    ([page, url]) => lookUpNavigation(crawl, page, url),
    { concurrency: options.concurrency, discard: true },
  );
  frontier.queueDiscovered();
});

/**
 * Crawls the site into `archive`: first the `llms.txt` indexes, then pages in breadth-first batches
 * where the links found in one batch feed the next.
 *
 * Stops early, leaving the rest pending, once the site itself is paused for too long. Fails with a
 * `DownloadError` when no page could be downloaded for any other reason.
 */
const crawlSite = Effect.fnUntraced(function* (crawl: SiteCrawl, archive: ArchiveRecorder) {
  const { frontier, startUrl, progress } = crawl;
  if (progress.needsDiscovery) {
    progress.isPaused = yield* archiveLlmsIndexes(crawl, archive).pipe(
      Effect.as(false),
      Effect.catchTag('OriginDeferredError', () => Effect.succeed(true)),
    );
    progress.needsDiscovery = progress.isPaused;
  }

  while (!progress.isPaused && frontier.hasPending()) {
    const dispatched = yield* crawlBatch(crawl, archive);
    if (dispatched === 0) {
      break;
    }
  }

  if (!progress.hasSuccessfulPage && countPendingWork(crawl) === 0) {
    return yield* new DownloadError({
      url: startUrl.href,
      message: `No pages could be downloaded from ${startUrl.href}`,
    });
  }

  return { truncated: !progress.isPaused && frontier.hasPending() };
});

/**
 * Crawls the next batch of pages and queues the links it found. Pages of a paused origin stay
 * pending. Returns how many pages were dispatched, which is 0 once `--max-pages` is reached.
 */
const crawlBatch = Effect.fnUntraced(function* (crawl: SiteCrawl, archive: ArchiveRecorder) {
  const { options, frontier, startUrl, progress } = crawl;
  const batch = frontier.takeBatch(options.concurrency);
  const results = yield* Effect.forEach(
    batch,
    (page) =>
      Effect.result(processPage(crawl, archive, page)).pipe(
        Effect.map((result) => ({ page, result })),
      ),
    { concurrency: options.concurrency },
  );
  for (const { page, result } of results) {
    if (Result.isSuccess(result)) {
      progress.hasSuccessfulPage = true;
    } else if (result.failure._tag === 'OriginDeferredError') {
      progress.isPaused ||= result.failure.origin === startUrl.origin;
    } else {
      yield* recordPageFailure(crawl, archive, page, result.failure.message);
    }
  }

  frontier.queueDiscovered();
  return batch.length;
});

/**
 * Records a page that could not be archived and finishes it.
 */
const recordPageFailure = Effect.fnUntraced(function* (
  crawl: SiteCrawl,
  archive: ArchiveRecorder,
  page: FrontierPage,
  message: string,
) {
  yield* archive.recordFailure({ url: page.url.href, message });
  crawl.frontier.settle(page, []);
  yield* Console.log(`Failed ${page.url.href}: ${message}`);
});

/**
 * Preserves discovered `llms.txt` indexes and queues the in-scope pages they reference, warning
 * once about each reference that cannot join the crawl.
 */
const archiveLlmsIndexes = Effect.fnUntraced(function* (
  crawl: SiteCrawl,
  archive: ArchiveRecorder,
) {
  const indexes = yield* discoverLlmsIndexes(
    crawl.startUrl,
    crawl.scopePath,
    crawl.options.concurrency,
  );
  const warned = new Set<string>();
  for (const [order, index] of indexes.entries()) {
    yield* archive.writeIndex({
      url: index.url.href,
      order,
      dedupeKey: websiteResourceKey.index(index.url.href),
      destination: pageFilePath(crawl.rootDirectory, index.url),
      content: index.body,
    });

    crawl.frontier.exclude(index.url);
    for (const reference of index.links) {
      const link = new URL(reference);
      link.hash = '';
      const skipReason = indexLinkSkipReason(crawl, link);
      if (skipReason === undefined) {
        crawl.frontier.enqueue(link);
      } else if (!warned.has(link.href)) {
        warned.add(link.href);
        yield* Console.warn(
          `Skipped LLM index reference ${link.href} from ${index.url.href}: ${skipReason}`,
        );
      }
    }
  }
});

/**
 * Explains why an `llms.txt` reference cannot join the crawl, or returns `undefined` when it can.
 */
const indexLinkSkipReason = (crawl: SiteCrawl, link: URL): string | undefined => {
  if (link.origin !== crawl.startUrl.origin) {
    return `outside allowed origin ${crawl.startUrl.origin}`;
  }

  if (!isInScope(link, crawl.startUrl, crawl.scopePath)) {
    return `outside allowed path ${crawl.scopePath}`;
  }

  return undefined;
};

/**
 * Fetches, localizes, and archives one page together with its media.
 *
 * A page whose request was redirected to another in-scope page is archived as that target, so every
 * URL that redirects to the same document yields one archive page. The frontier receives every link
 * found on the page, including HTML navigation when the content came from Markdown, except for a
 * single-page download or a redirect to a page that is already archived.
 */
const processPage = Effect.fnUntraced(function* (
  crawl: SiteCrawl,
  archive: ArchiveRecorder,
  page: FrontierPage,
) {
  const { options, frontier } = crawl;
  const { url: requestedUrl, order } = page;
  if (options.verbose) {
    yield* Console.log(`Fetching ${requestedUrl.href}`);
  }

  const { source, sourceUrl, redirectTarget } = yield* fetchPageSource(crawl, requestedUrl).pipe(
    Effect.provideService(CurrentRetryBudget, { used: 0 }),
  );
  const url =
    redirectTarget && isInScope(redirectTarget, crawl.startUrl, crawl.scopePath)
      ? redirectTarget
      : requestedUrl;
  if (url !== requestedUrl) {
    frontier.exclude(url);
  }

  const isHtml = source.strategy === 'html-conversion';
  const pageFile = pageDestination(crawl.rootDirectory, url);
  const localized = localizeDocument(
    {
      format: isHtml ? 'html' : 'markdown',
      source: source.body,
      url: sourceUrl,
      file: pageFile,
    },
    crawl.localizationPolicy,
  );
  yield* archivePageMedia(crawl, archive, localized.media);

  const title = localized.title ?? fallbackTitle(url);
  const htmlLinks = isHtml ? extractHtmlLinks(source.body, sourceUrl) : [];
  const links = options.singlePage ? [] : [...htmlLinks, ...localized.links];
  const needsNavigation = !options.singlePage && !isHtml;
  const navigationUrl = redirectTarget ?? requestedUrl;
  const written = yield* archive.writePage({
    url: url.href,
    title,
    strategy: source.strategy,
    order,
    dedupeKey: websiteResourceKey.page(url),
    destination: pageFile,
    content: withFrontmatter(localized.markdown, {
      source: url,
      title,
      contentType: source.contentType,
      strategy: source.strategy,
    }),
    onSaved: () => {
      frontier.settle(page, links);
      if (needsNavigation) {
        frontier.awaitNavigation(page, navigationUrl);
      }
    },
  });
  if (!written) {
    frontier.settle(page, []);
    yield* Console.log(`Skipped ${requestedUrl.href}: redirects to archived ${url.href}`);
    return;
  }

  if (!options.verbose) {
    yield* Console.log(`Downloaded ${url.href}`);
  }

  if (needsNavigation) {
    yield* lookUpNavigation(crawl, page, navigationUrl);
  }
});

/**
 * Finds the navigation links of a saved Markdown page. While its origin is paused the lookup stays
 * pending, so the saved page is never fetched again for it.
 */
const lookUpNavigation = (crawl: SiteCrawl, page: FrontierPage, url: URL) =>
  discoverHtmlLinks(url).pipe(
    Effect.map((links) => crawl.frontier.settleNavigation(page, links)),
    Effect.catchTag('OriginDeferredError', () => Effect.void),
  );

/**
 * Describes one media request of a website archive.
 */
const websiteMedia = (crawl: SiteCrawl, url: URL, order: number): ArchiveMedia => ({
  url: url.href,
  order,
  dedupeKey: websiteResourceKey.media(url.href),
  destination: mediaFilePath(crawl.rootDirectory, url),
  headers: { accept: MEDIA_ACCEPT, 'user-agent': packageUserAgent },
});

/**
 * Queues the media one page references. Downloads continue in the background, so a page never waits
 * for a paused media host.
 */
const archivePageMedia = (
  crawl: SiteCrawl,
  archive: ArchiveRecorder,
  media: ReadonlyArray<URL>,
) => {
  // Orders are reserved before dispatch so each page claims a contiguous, deterministic block.
  const dispatches = media.map((mediaUrl) => ({ mediaUrl, mediaOrder: crawl.nextMediaOrder() }));
  return Effect.forEach(
    dispatches,
    ({ mediaUrl, mediaOrder }) => archive.downloadMedia(websiteMedia(crawl, mediaUrl, mediaOrder)),
    { concurrency: crawl.options.concurrency },
  );
};
