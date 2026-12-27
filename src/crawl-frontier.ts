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
 * Everything needed to continue a crawl later, taken at one consistent moment.
 */
export type FrontierSnapshot = {
  /**
   * Pages that are queued, in flight or deferred.
   */
  readonly pending: ReadonlyArray<FrontierPage>;

  /**
   * HTML navigation lookups still owed to saved pages, with the order of the saved page.
   */
  readonly navigation: ReadonlyArray<FrontierPage>;

  /**
   * Links of saved pages that were not queued yet.
   */
  readonly discovered: ReadonlyArray<string>;

  /**
   * Deduplication keys of every page admitted or excluded so far.
   */
  readonly seen: ReadonlyArray<string>;

  /**
   * Finished pages that count toward the page limit.
   */
  readonly dispatched: number;

  /**
   * Order of the next page to be discovered.
   */
  readonly nextOrder: number;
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
   * Marks a dispatched page as finished, successfully or not, and holds the links it contained
   * until {@link CrawlFrontier.queueDiscovered}.
   */
  readonly settle: (page: FrontierPage, links: ReadonlyArray<URL>) => void;

  /**
   * Records that a saved page still needs its HTML navigation looked up at `url`.
   */
  readonly awaitNavigation: (page: FrontierPage, url: URL) => void;

  /**
   * Returns the saved pages whose navigation is still unknown, each with the URL to look it up at.
   */
  readonly pendingNavigation: () => ReadonlyArray<readonly [FrontierPage, URL]>;

  /**
   * Records the links found by a navigation lookup, ahead of the page's own links.
   */
  readonly settleNavigation: (page: FrontierPage, links: ReadonlyArray<URL>) => void;

  /**
   * Queues the links of finished pages in page order, so concurrent pages cannot change the order.
   */
  readonly queueDiscovered: () => void;

  /**
   * Describes the crawl so {@link makeCrawlFrontier} can continue it later.
   */
  readonly snapshot: () => FrontierSnapshot;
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

  /**
   * Earlier crawl to continue, or `undefined` to start with the start URL.
   */
  readonly resumeFrom?: FrontierSnapshot | undefined;
};

/**
 * Describes a crawl that has not started yet.
 */
const initialSnapshot = (startUrl: URL): FrontierSnapshot => ({
  pending: [{ url: startUrl, order: 0 }],
  navigation: [],
  discovered: [],
  seen: [crawlPageKey(startUrl)],
  dispatched: 0,
  nextOrder: 1,
});

/**
 * Orders pages by discovery.
 */
const byOrder = (left: FrontierPage, right: FrontierPage): number => left.order - right.order;

/**
 * Starts a crawl frontier holding only the start URL, or continues an earlier crawl.
 */
export const makeCrawlFrontier = (options: CrawlFrontierOptions): CrawlFrontier => {
  const { startUrl, scopePath, maxPages = Number.POSITIVE_INFINITY } = options;
  const start = options.resumeFrom ?? initialSnapshot(startUrl);
  const pending = start.pending.toSorted(byOrder);
  const unsettled = new Set<FrontierPage>();
  const navigation = new Map(start.navigation.map((page) => [page, page.url]));
  const discovered = new Map<FrontierPage, ReadonlyArray<URL>>();
  const seen = new Set(start.seen);
  let { dispatched, nextOrder } = start;

  /**
   * Links held back until the current batch is finished, in page order.
   */
  const discoveredLinks = (): Array<URL> =>
    [...discovered]
      .toSorted(([left], [right]) => byOrder(left, right))
      .flatMap(([, links]) => links);

  /**
   * Admits one link unless it is out of scope, not a page, or already seen.
   */
  const enqueue = (link: URL): void => {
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
  };

  for (const link of start.discovered) {
    enqueue(new URL(link));
  }

  return {
    hasPending: () => pending.length > 0,
    countPending: () =>
      Math.min(pending.length, maxPages - dispatched) + unsettled.size + navigation.size,
    exclude: (url) => {
      seen.add(crawlPageKey(url));
    },
    enqueue,
    takeBatch: (size) => {
      const batch = pending.splice(0, Math.min(size, maxPages - dispatched));
      dispatched += batch.length;
      for (const page of batch) {
        unsettled.add(page);
      }

      return batch;
    },
    settle: (page, links) => {
      unsettled.delete(page);
      discovered.set(page, links);
    },
    awaitNavigation: (page, url) => {
      navigation.set(page, url);
    },
    pendingNavigation: () => [...navigation],
    settleNavigation: (page, links) => {
      navigation.delete(page);
      discovered.set(page, [...links, ...(discovered.get(page) ?? [])]);
    },
    queueDiscovered: () => {
      const links = discoveredLinks();
      discovered.clear();
      for (const link of links) {
        enqueue(link);
      }
    },
    snapshot: () => ({
      pending: [...unsettled, ...pending].toSorted(byOrder),
      navigation: [...navigation].map(([{ order }, url]) => ({ url, order })),
      discovered: discoveredLinks().map(({ href }) => href),
      seen: [...seen],
      dispatched: dispatched - unsettled.size,
      nextOrder,
    }),
  };
};
