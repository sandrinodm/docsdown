import { Console, Effect, Result } from 'effect';
import * as path from 'node:path';

import type { ArchiveRecorder } from './archive-run.ts';
import type { CrawlFrontier } from './crawl-frontier.ts';
import type { LocalizationPolicy } from './markdown.ts';
import type { DownloadOptions } from './providers.ts';
import type { DocumentSource, DocumentStrategy } from './website-fetch.ts';

import { runArchive } from './archive-run.ts';
import { crawlPageKey, makeCrawlFrontier, pageDestination } from './crawl-frontier.ts';
import { DownloadError, parseInput } from './errors.ts';
import { localizeDocument } from './markdown.ts';
import { omitUndefined } from './omit-undefined.ts';
import { packageUserAgent } from './package.ts';
import {
  isInScope,
  isMediaUrl,
  markdownSuffixUrl,
  mediaFilePath,
  normalizeUrl,
  pageFilePath,
  safeDecode,
  scopePathFor,
} from './paths.ts';
import {
  discoverHtmlLinks,
  discoverLlmsIndexes,
  extractHtmlLinks,
  fetchDocument,
  htmlRefreshTarget,
} from './website-fetch.ts';

/**
 * Accept header sent for page media: images and video first, anything else as a last resort.
 */
const MEDIA_ACCEPT = 'image/*,video/*,*/*;q=0.1';

/**
 * A page file extension at the end of a URL segment, dropped from derived titles.
 */
const PAGE_EXTENSION_PATTERN = /\.(?:html?|md|markdown)$/i;

/**
 * Runs of dashes and underscores, which become spaces in derived titles.
 */
const WORD_SEPARATOR_PATTERN = /[-_]+/g;

/**
 * The strategies a website archive always reports, even when no page used them.
 */
const WEBSITE_STRATEGIES: ReadonlyArray<DocumentStrategy> = [
  'markdown-suffix',
  'markdown-content-negotiation',
  'html-conversion',
];

/**
 * State shared by the steps of one website download.
 */
type SiteCrawl = {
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
};

/**
 * Archives one documentation subtree, localizes its media, and finalizes safe ownership metadata.
 *
 * Cleanup occurs only after a failure-free, untruncated crawl. The returned Effect requires
 * filesystem and HTTP adapters, and fails with an `InvalidOptionsError` for a malformed URL or a
 * `DownloadError` when no page could be downloaded.
 */
export const downloadSite = Effect.fn('downloadSite')(function* (options: DownloadOptions) {
  const startUrl = yield* parseInput(() => normalizeUrl(options.url));
  const crawl = makeSiteCrawl(options, startUrl);
  return yield* runArchive(
    omitUndefined({
      provider: 'website' as const,
      source: startUrl.href,
      scopePath: crawl.scopePath,
      scopePaths: [crawl.scopePath],
      outputDirectory: crawl.rootDirectory,
      concurrency: options.concurrency,
      maxMediaBytes: options.maxMediaBytes,
      cleanupEnabled: !options.keepStale,
      strategyKeys: WEBSITE_STRATEGIES,
      onMediaFailure: options.verbose ? reportMediaFailure : undefined,
    }),
    (archive) => crawlSite(crawl, archive),
  );
});

/**
 * Builds the shared crawl state for a download starting at `startUrl`.
 */
const makeSiteCrawl = (options: DownloadOptions, startUrl: URL): SiteCrawl => {
  const scopePath = scopePathFor(startUrl);
  const rootDirectory = path.resolve(options.outputDirectory);
  let mediaOrder = 0;
  return {
    options,
    startUrl,
    scopePath,
    rootDirectory,
    frontier: makeCrawlFrontier(startUrl, scopePath),
    localizationPolicy: {
      pageFile: (url) =>
        isInScope(url, startUrl, scopePath) && !isMediaUrl(url)
          ? pageDestination(rootDirectory, url)
          : undefined,
      mediaFile: (url) => mediaFilePath(rootDirectory, url),
    },
    nextMediaOrder: () => mediaOrder++,
  };
};

/**
 * Reports recoverable media failures without changing the run result.
 */
const reportMediaFailure = (failure: { readonly url: string; readonly message: string }) =>
  Console.log(`Skipped media ${failure.url}: ${failure.message}`);

/**
 * Crawls the site into `archive`: first the `llms.txt` indexes, then pages in breadth-first batches
 * where the links found in one batch feed the next.
 *
 * Fails with a `DownloadError` when no page could be downloaded.
 */
const crawlSite = Effect.fnUntraced(function* (crawl: SiteCrawl, archive: ArchiveRecorder) {
  const { options, frontier, startUrl } = crawl;
  if (!options.singlePage) {
    yield* archiveLlmsIndexes(crawl, archive);
  }

  let hasSuccessfulPage = false;
  let nextPageOrder = 0;
  while (frontier.hasPending()) {
    const batch = frontier.takeBatch(options.concurrency, options.maxPages);
    if (batch.length === 0) {
      break;
    }

    const results = yield* Effect.forEach(
      batch.map((url) => ({ url, order: nextPageOrder++ })),
      ({ url, order }) =>
        Effect.result(processPage(crawl, archive, url, order)).pipe(
          Effect.map((result) => ({ url, result })),
        ),
      { concurrency: options.concurrency },
    );
    for (const { url, result } of results) {
      if (Result.isFailure(result)) {
        const message = result.failure.message;
        yield* archive.recordFailure({ url: url.href, message });
        yield* Console.log(`Failed ${url.href}: ${message}`);
        continue;
      }

      hasSuccessfulPage = true;
      for (const link of result.success) {
        frontier.enqueue(link);
      }
    }
  }

  if (!hasSuccessfulPage) {
    return yield* new DownloadError({
      url: startUrl.href,
      message: `No pages could be downloaded from ${startUrl.href}`,
    });
  }

  return { truncated: frontier.hasPending() };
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
      dedupeKey: `website-index:${index.url.href}`,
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
 * URL that redirects to the same document yields one archive page. Returns every link found on the
 * page, including HTML navigation when the content came from Markdown, or no links for a
 * single-page download or a redirect to a page that is already archived.
 */
const processPage = Effect.fnUntraced(function* (
  crawl: SiteCrawl,
  archive: ArchiveRecorder,
  requestedUrl: URL,
  order: number,
) {
  const { options } = crawl;
  if (options.verbose) {
    yield* Console.log(`Fetching ${requestedUrl.href}`);
  }

  const { source, sourceUrl, redirectTarget } = yield* fetchPageSource(crawl, requestedUrl);
  const url =
    redirectTarget && isInScope(redirectTarget, crawl.startUrl, crawl.scopePath)
      ? redirectTarget
      : requestedUrl;
  if (url !== requestedUrl) {
    crawl.frontier.exclude(url);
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
  const written = yield* archive.writePage({
    url: url.href,
    title,
    strategy: source.strategy,
    order,
    dedupeKey: `website-page:${crawlPageKey(url)}`,
    destination: pageFile,
    content: withFrontmatter(localized.markdown, {
      source: url,
      title,
      contentType: source.contentType,
      strategy: source.strategy,
    }),
  });
  if (!written) {
    yield* Console.log(`Skipped ${requestedUrl.href}: redirects to archived ${url.href}`);
    return [];
  }

  if (!options.verbose) {
    yield* Console.log(`Downloaded ${url.href}`);
  }

  if (options.singlePage) {
    return [];
  }

  const navigationLinks = isHtml
    ? extractHtmlLinks(source.body, sourceUrl)
    : yield* discoverHtmlLinks(redirectTarget ?? requestedUrl);
  return [...navigationLinks, ...localized.links];
});

/**
 * Fetches a page, following an in-scope HTML meta refresh to the document it points at.
 *
 * Returns the source together with the URL its relative links must be resolved against, and the
 * page an HTTP redirect of the original request led to, if any. A meta refresh keeps the requested
 * page as the archive page.
 */
const fetchPageSource = Effect.fnUntraced(function* (crawl: SiteCrawl, url: URL) {
  const source = yield* fetchDocument(url);
  const redirectTarget = redirectedPage(url, source);
  const sourceUrl = linkBase(url, source);
  if (source.strategy !== 'html-conversion') {
    return { source, sourceUrl, redirectTarget };
  }

  const refreshTarget = htmlRefreshTarget(source.body, sourceUrl);
  if (
    !refreshTarget ||
    refreshTarget.href === sourceUrl.href ||
    !isInScope(refreshTarget, crawl.startUrl, crawl.scopePath)
  ) {
    return { source, sourceUrl, redirectTarget };
  }

  const refreshed = yield* fetchDocument(refreshTarget);
  return {
    source: refreshed,
    sourceUrl: linkBase(refreshTarget, refreshed),
    redirectTarget,
  };
});

/**
 * Returns the URL relative links in `source` resolve against: the URL that served it after a
 * redirect, otherwise the page URL itself.
 */
const linkBase = (url: URL, source: DocumentSource): URL =>
  redirectedPage(url, source) ? source.url : url;

/**
 * Returns the page an HTTP redirect led to when `source` was served from a URL other than the one
 * probed for `url`, or `undefined` when it was not redirected.
 *
 * A `.md` probe that was redirected maps back to the page it represents by dropping the suffix.
 */
const redirectedPage = (url: URL, source: DocumentSource): URL | undefined => {
  const probe = source.strategy === 'markdown-suffix' ? markdownSuffixUrl(url) : new URL(url);
  probe.hash = '';
  if (source.url.href === probe.href) {
    return undefined;
  }

  return source.strategy === 'markdown-suffix' ? new URL(crawlPageKey(source.url)) : source.url;
};

/**
 * Downloads the media one page references.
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
    ({ mediaUrl, mediaOrder }) =>
      archive.downloadMedia({
        url: mediaUrl.href,
        order: mediaOrder,
        dedupeKey: `website-media:${mediaUrl.href}`,
        destination: mediaFilePath(crawl.rootDirectory, mediaUrl),
        headers: { accept: MEDIA_ACCEPT, 'user-agent': packageUserAgent },
      }),
    { concurrency: crawl.options.concurrency },
  );
};

/**
 * Serializes frontmatter scalar values using JSON's YAML-compatible string escaping.
 */
const yamlString = (value: string): string => JSON.stringify(value);

/**
 * Prepends source provenance to normalized Markdown without changing its leading content.
 */
const withFrontmatter = (
  markdown: string,
  options: {
    readonly source: URL;
    readonly title: string;
    readonly contentType: string;
    readonly strategy: DocumentStrategy;
  },
): string => {
  const fields = [
    '---',
    `source: ${yamlString(options.source.href)}`,
    `title: ${yamlString(options.title)}`,
    `downloaded_at: ${yamlString(new Date().toISOString())}`,
    `content_type: ${yamlString(options.contentType || 'unknown')}`,
    `download_strategy: ${yamlString(options.strategy)}`,
    '---',
    '',
  ];
  return `${fields.join('\n')}${markdown.trimStart()}`;
};

/**
 * Derives a readable title from the final URL segment when source content provides none.
 */
const fallbackTitle = (url: URL): string => {
  const lastSegment = url.pathname.split('/').findLast(Boolean);
  const value = lastSegment ? safeDecode(lastSegment) : url.hostname;
  return (
    value.replace(PAGE_EXTENSION_PATTERN, '').replaceAll(WORD_SEPARATOR_PATTERN, ' ').trim() ||
    url.href
  );
};
