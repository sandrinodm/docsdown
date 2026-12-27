import { isInScope, isMediaUrl, pageFilePath } from './paths.ts';

/**
 * Infrastructure endpoints that appear as links but do not represent documentation pages.
 */
const IGNORED_CRAWL_PATH_PATTERN = /\/cdn-cgi\/l\/email-protection\/?$/u;

/**
 * One page waiting to be crawled.
 */
export type FrontierPage = {
  /**
   * Page URL without its fragment.
   */
  readonly url: URL;

  /**
   * Discovery position, which orders the archive's pages.
   */
  readonly order: number;
};

/**
 * Breadth-first crawl queue that admits each page once, whichever alias it is reached through.
 */
export type CrawlFrontier = {
  /**
   * Whether discovered pages are still waiting to be crawled.
   */
  readonly hasPending: () => boolean;

  /**
   * Counts the work this run still has to do: queued pages the page limit allows, pages in flight,
   * deferred pages and deferred navigation lookups.
   */
  readonly countPending: () => number;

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
   * Removes up to `size` pages, never dispatching more than the page limit over the whole crawl.
   */
  readonly takeBatch: (size: number) => Array<FrontierPage>;

  /**
   * Marks a dispatched page as finished, successfully or not.
   */
  readonly settle: (page: FrontierPage) => void;

  /**
   * Records that a saved page still needs its HTML navigation looked up.
   */
  readonly awaitNavigation: (url: URL) => void;

  /**
   * Records that a saved page's navigation was looked up.
   */
  readonly settleNavigation: (url: URL) => void;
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
 * Limits and starting point of one crawl.
 */
export type CrawlFrontierOptions = {
  /**
   * Page the crawl starts from.
   */
  readonly startUrl: URL;

  /**
   * Path prefix later links must stay within, on the start URL's origin.
   */
  readonly scopePath: string;

  /**
   * Most pages to dispatch, or `undefined` for the whole scope.
   */
  readonly maxPages: number | undefined;
};

/**
 * Starts a crawl frontier holding only the start URL.
 */
export const makeCrawlFrontier = (options: CrawlFrontierOptions): CrawlFrontier => {
  const { startUrl, scopePath, maxPages = Number.POSITIVE_INFINITY } = options;
  const pending: Array<FrontierPage> = [{ url: startUrl, order: 0 }];
  const unsettled = new Set<FrontierPage>();
  const navigation = new Set<string>();
  const seen = new Set([crawlPageKey(startUrl)]);
  let dispatched = 0;
  let nextOrder = 1;

  return {
    hasPending: () => pending.length > 0,
    countPending: () =>
      Math.min(pending.length, maxPages - dispatched) + unsettled.size + navigation.size,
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
      pending.push({ url, order: nextOrder++ });
    },
    takeBatch: (size) => {
      const batch = pending.splice(0, Math.min(size, maxPages - dispatched));
      dispatched += batch.length;
      for (const page of batch) {
        unsettled.add(page);
      }

      return batch;
    },
    settle: (page) => {
      unsettled.delete(page);
    },
    awaitNavigation: (url) => {
      navigation.add(url.href);
    },
    settleNavigation: (url) => {
      navigation.delete(url.href);
    },
  };
};
