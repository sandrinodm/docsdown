import { Effect } from 'effect';

import type { DocumentSource } from './website-fetch.ts';

import { crawlPageKey } from './crawl-frontier.ts';
import { isInScope, markdownSuffixUrl } from './paths.ts';
import { fetchDocument, htmlRefreshTarget } from './website-fetch.ts';

/**
 * Pages a crawl may archive.
 */
export type CrawlScope = {
  /**
   * Normalized URL the crawl starts from.
   */
  readonly startUrl: URL;

  /**
   * Path prefix every page must stay within, on the start URL's origin.
   */
  readonly scopePath: string;
};

/**
 * Fetches a page, following an in-scope HTML meta refresh to the document it points at.
 *
 * Returns the source together with the URL its relative links must be resolved against, and the
 * page an HTTP redirect of the original request led to, if any. A meta refresh keeps the requested
 * page as the archive page.
 */
export const fetchPageSource = Effect.fnUntraced(function* (scope: CrawlScope, url: URL) {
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
    !isInScope(refreshTarget, scope.startUrl, scope.scopePath)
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
