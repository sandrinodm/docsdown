import { isInScope, isMediaUrl, pageFilePath } from './paths.ts';

/**
 * Infrastructure endpoints that appear as links but do not represent documentation pages.
 */
const IGNORED_CRAWL_PATH_PATTERN = /\/cdn-cgi\/l\/email-protection\/?$/u;

/**
 * Breadth-first crawl queue that admits each page once, whichever alias it is reached through.
 */
export type CrawlFrontier = {
  /**
   * Whether discovered pages are still waiting to be crawled.
   */
  readonly hasPending: () => boolean;

  /**
   * Marks a URL as handled without crawling it, such as a preserved `llms.txt` index.
   */
  readonly exclude: (url: URL) => void;

  /**
   * Queues an in-scope page link unless it is media, an infrastructure endpoint, or an alias
   * already seen.
   */
  readonly enqueue: (link: URL) => void;

  /**
   * Removes up to `size` pages, never dispatching more than `maxPages` pages over the whole crawl.
   */
  readonly takeBatch: (size: number, maxPages: number | undefined) => Array<URL>;
};

/**
 * Collapses common documentation page aliases for crawl deduplication while preserving the fetched
 * URL.
 */
export const crawlPageKey = (url: URL): string => {
  const canonical = new URL(url);
  canonical.hash = '';
  canonical.pathname =
    canonical.pathname
      .replace(/\/index\.(?:html?|md|markdown)$/iu, '/')
      .replace(/\.(?:html?|md|markdown)$/iu, '')
      .replace(/\/+$/u, '') || '/';

  return canonical.href;
};

/**
 * Maps a page to the archive file shared by every alias collapsed by {@link crawlPageKey}.
 *
 * Using one canonical destination keeps rewritten links consistent no matter which alias (`/guide`,
 * `/guide/`, `/guide.md`, or `/guide/index.html`) was crawled first and which alias another page
 * links to.
 */
export const pageDestination = (rootDirectory: string, url: URL): string =>
  pageFilePath(rootDirectory, new URL(crawlPageKey(url)));

/**
 * Starts a crawl frontier holding only `startUrl`, admitting later links that stay within
 * `scopePath` on the start URL's origin.
 */
export const makeCrawlFrontier = (startUrl: URL, scopePath: string): CrawlFrontier => {
  const pending: Array<URL> = [startUrl];
  const seen = new Set([crawlPageKey(startUrl)]);
  let dispatched = 0;

  return {
    hasPending: () => pending.length > 0,
    exclude: (url) => {
      seen.add(crawlPageKey(url));
    },
    enqueue: (link) => {
      const url = new URL(link);
      url.hash = '';

      const key = crawlPageKey(url);
      if (
        !isInScope(url, startUrl, scopePath) ||
        isMediaUrl(url) ||
        IGNORED_CRAWL_PATH_PATTERN.test(url.pathname) ||
        seen.has(key)
      ) {
        return;
      }

      seen.add(key);
      pending.push(url);
    },
    takeBatch: (size, maxPages) => {
      const remaining = maxPages === undefined ? size : Math.min(size, maxPages - dispatched);
      const batch = pending.splice(0, remaining);
      dispatched += batch.length;
      return batch;
    },
  };
};
