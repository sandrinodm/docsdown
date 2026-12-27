import type { Redacted } from 'effect';

import { Console, Effect, Result } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as path from 'node:path';

import type { ArchiveRecorder } from './archive-run.types.ts';
import type { GitHubFileUrls, GitHubProviderConfig } from './github-api.ts';
import type { GitHubSnapshotPlan, GitHubTarget } from './github-snapshot.ts';
import type { LocalizationPolicy } from './markdown.ts';
import type { DownloadOptions } from './providers.ts';

import { runArchive } from './archive-run.ts';
import { DownloadError, parseInput } from './errors.ts';
import {
  fetchDefaultBranch,
  fetchTree,
  githubHeaders,
  makeFileUrls,
  requireSuccess,
  treeUrlFor,
} from './github-api.ts';
import {
  isSafeGitHubPath,
  parseGitHubUrl,
  planGitHubSnapshot,
  resolveGitHubScopes,
} from './github-snapshot.ts';
import { localizeDocument } from './markdown.ts';
import { omitUndefined } from './omit-undefined.ts';
import { packageUserAgent } from './package.ts';
import { mediaFilePath, safeDecode } from './paths.ts';
import { deferralOf } from './request-policy.ts';

/**
 * Production GitHub endpoints used by automatic provider dispatch.
 */
export const githubProviderConfig: GitHubProviderConfig = {
  /**
   * Public GitHub REST API origin.
   */
  apiBaseUrl: 'https://api.github.com',

  /**
   * Public GitHub browser origin.
   */
  webBaseUrl: 'https://github.com',

  /**
   * Public GitHub raw-content origin.
   */
  rawBaseUrl: 'https://raw.githubusercontent.com',
};

/**
 * Accept header for page downloads from public raw content.
 */
const PAGE_ACCEPT = 'text/markdown, text/plain;q=0.9';

/**
 * Accept header for referenced images and videos.
 */
const MEDIA_ACCEPT = 'image/*,video/*,*/*;q=0.1';

/**
 * Download options of the GitHub provider: the shared options plus the token and the folders to
 * include.
 */
type GitHubDownloadOptions = DownloadOptions & {
  /**
   * Token sent to the GitHub API, never to other hosts.
   */
  readonly githubToken?: Redacted.Redacted;

  /**
   * Repository-relative folders to include; empty or missing archives the URL's whole scope.
   */
  readonly githubPaths?: ReadonlyArray<string>;
};

/**
 * Everything the page and media downloads of one GitHub snapshot share.
 */
type GitHubSnapshotRun = {
  /**
   * Options the user started the download with.
   */
  readonly options: GitHubDownloadOptions;

  /**
   * Recorder that writes pages, media and failures into the archive.
   */
  readonly archive: ArchiveRecorder;

  /**
   * Repository the URL points at.
   */
  readonly target: GitHubTarget;

  /**
   * Branch, tag or commit every file is read from.
   */
  readonly ref: string;

  /**
   * Absolute archive root.
   */
  readonly rootDirectory: string;

  /**
   * Markdown files and blob sizes selected for this snapshot.
   */
  readonly plan: GitHubSnapshotPlan;

  /**
   * URL builders for files of the repository at `ref`.
   */
  readonly fileUrls: GitHubFileUrls;

  /**
   * Repository paths of the planned Markdown files, which links may be rewritten to.
   */
  readonly selectedPaths: ReadonlySet<string>;

  /**
   * Work left besides media: the repository lookup at first, then the planned pages.
   */
  readonly progress: {
    /**
     * Number of unfinished steps.
     */
    pending: number;
  };
};

/**
 * Downloads Markdown files and their referenced media from one GitHub repository scope.
 *
 * The recursive Git tree discovers files without the Contents endpoint's 1,000-entry directory
 * limit. A truncated tree produces a partial manifest and suppresses stale cleanup, preventing
 * incomplete discovery from deleting prior files.
 */
export const downloadGitHubRepository = Effect.fn('downloadGitHubRepository')(function* (
  options: GitHubDownloadOptions,
  config: GitHubProviderConfig,
) {
  const target = yield* parseInput(() => parseGitHubUrl(options.url));
  const requestedScopes = yield* parseInput(() =>
    resolveGitHubScopes(target, options.githubPaths ?? []),
  );
  const rootDirectory = path.resolve(options.outputDirectory);
  const progress = { pending: 1 };
  return yield* runArchive(
    omitUndefined({
      provider: 'github' as const,
      source: options.url,
      scopePath: target.repositoryPath || '/',
      scopePaths: requestedScopes.length === 0 ? ['/'] : requestedScopes,
      outputDirectory: rootDirectory,
      concurrency: options.concurrency,
      requestsPerSecond: options.requestsPerSecond,
      maxRateLimitWait: options.maxRateLimitWait,
      verbose: options.verbose,
      countPending: () => progress.pending,
      maxMediaBytes: options.maxMediaBytes,
      cleanupEnabled: !options.keepStale,
      onMediaFailure: options.verbose ? reportMediaFailure : undefined,
    }),
    (archive) =>
      acquireGitHubSnapshot({ options, config, target, rootDirectory, archive, progress }).pipe(
        // GitHub paused before the snapshot was planned: there is nothing to download yet.
        Effect.catchIf(
          (error) => deferralOf(error) !== undefined,
          () => Effect.succeed({ truncated: false }),
        ),
      ),
  );
});

/**
 * Reports recoverable media failures without changing the run result.
 */
const reportMediaFailure = (failure: { readonly url: string; readonly message: string }) =>
  Console.log(`Skipped media ${failure.url}: ${failure.message}`);

/**
 * Resolves the ref and tree, plans the snapshot and downloads every planned page. Fails when the
 * scope holds no Markdown or no page could be downloaded.
 */
const acquireGitHubSnapshot = Effect.fn('acquireGitHubSnapshot')(function* (
  request: Pick<
    GitHubSnapshotRun,
    'options' | 'target' | 'rootDirectory' | 'archive' | 'progress'
  > & {
    readonly config: GitHubProviderConfig;
  },
) {
  const { options, config, target, archive } = request;
  const token = options.githubToken;
  // URLs without a branch, tag, or commit archive the repository's default branch.
  const ref = target.ref ?? (yield* fetchDefaultBranch(config, target, token));
  const treeUrl = treeUrlFor(config, target, ref);
  const tree = yield* fetchTree(treeUrl, token);
  const plan = yield* parseInput(() =>
    planGitHubSnapshot(
      omitUndefined({
        url: options.url,
        defaultRef: ref,
        includes: options.githubPaths ?? [],
        maxPages: options.maxPages,
        singlePage: options.singlePage,
        tree: { truncated: tree.truncated, entries: tree.tree },
      }),
    ),
  );
  if (plan.markdown.length === 0) {
    return yield* new DownloadError({
      url: options.url,
      message: `No Markdown files found in ${options.url}`,
    });
  }

  if (tree.truncated) {
    yield* archive.recordFailure({
      url: treeUrl.href,
      message: 'GitHub truncated the recursive repository tree',
    });
  }

  const run: GitHubSnapshotRun = {
    ...request,
    ref,
    plan,
    fileUrls: makeFileUrls(config, target, ref),
    selectedPaths: new Set(plan.markdown.map((entry) => entry.path)),
  };
  request.progress.pending = plan.markdown.length;

  const pagesDownloaded = yield* downloadGitHubPages(run);
  if (pagesDownloaded === 0 && request.progress.pending === 0) {
    return yield* new DownloadError({
      url: options.url,
      message: `No Markdown files could be downloaded from ${options.url}`,
    });
  }

  return { truncated: plan.truncated };
});

/**
 * Downloads every planned page, recording and printing each failure. Pages of a paused origin stay
 * pending. Returns how many pages were written.
 */
const downloadGitHubPages = Effect.fn('downloadGitHubPages')(function* (run: GitHubSnapshotRun) {
  const results = yield* Effect.forEach(
    run.plan.markdown,
    ({ path: filePath }, order) =>
      Effect.result(downloadGitHubPage(run, filePath, order)).pipe(
        Effect.map((result) => {
          if (Result.isSuccess(result) || !deferralOf(result.failure)) {
            run.progress.pending -= 1;
          }

          return { filePath, result };
        }),
      ),
    { concurrency: run.options.concurrency },
  );

  let pagesDownloaded = 0;
  for (const { filePath, result } of results) {
    if (Result.isSuccess(result)) {
      pagesDownloaded += 1;
      continue;
    }

    if (deferralOf(result.failure)) {
      continue;
    }

    const url = run.fileUrls.browser(filePath).href;
    yield* run.archive.recordFailure({ url, message: result.failure.message });
    yield* Console.log(`Failed ${url}: ${result.failure.message}`);
  }

  return pagesDownloaded;
});

/**
 * Downloads, localizes, and records one planned repository Markdown file.
 */
const downloadGitHubPage = Effect.fn('downloadGitHubPage')(function* (
  run: GitHubSnapshotRun,
  filePath: string,
  order: number,
) {
  const { options } = run;
  if (options.verbose) {
    yield* Console.log(`Fetching ${filePath}`);
  }

  const request = repositoryFileRequest(run, filePath, PAGE_ACCEPT);
  const response = yield* HttpClient.get(request.url, { headers: request.headers });
  yield* requireSuccess(response.status, request.url);

  const pageFile = pageDestination(run.rootDirectory, filePath);
  const localized = localizeDocument(
    {
      format: filePath.toLowerCase().endsWith('.mdx') ? 'mdx' : 'markdown',
      source: yield* response.text,
      url: run.fileUrls.linkBase(filePath),
      file: pageFile,
    },
    localizationPolicy(run),
  );
  yield* Effect.forEach(localized.media, (mediaUrl) => downloadMedia(run, mediaUrl), {
    concurrency: options.concurrency,
  });

  const title = localized.title ?? fallbackTitle(filePath);
  const sourceUrl = run.fileUrls.browser(filePath);
  yield* run.archive.writePage({
    url: sourceUrl.href,
    title,
    strategy: 'github-raw',
    order,
    destination: pageFile,
    content: withGitHubFrontmatter(localized.markdown, sourceUrl, title, run.ref),
  });

  if (!options.verbose) {
    yield* Console.log(`Downloaded ${filePath}`);
  }
});

/**
 * Where links in a downloaded page point: pages of this snapshot and mirrored media.
 */
const localizationPolicy = (run: GitHubSnapshotRun): LocalizationPolicy => ({
  /**
   * Rewrites links only when their repository documents belong to this snapshot.
   */
  pageFile: (url) => {
    const repositoryPath = repositoryPathFromUrl(url, run.target, run.ref);
    return repositoryPath && run.selectedPaths.has(repositoryPath)
      ? pageDestination(run.rootDirectory, repositoryPath)
      : undefined;
  },

  /**
   * Mirrors repository media separately from external media grouped by origin.
   */
  mediaFile: (url) => mediaDestination(run, url),
});

/**
 * Local file for a media URL: repository files keep their hierarchy under a reserved subtree,
 * external media is grouped by origin.
 */
const mediaDestination = (run: GitHubSnapshotRun, url: URL): string => {
  const repositoryPath = repositoryPathFromUrl(url, run.target, run.ref);
  return repositoryPath
    ? repositoryMediaDestination(run.rootDirectory, repositoryPath)
    : mediaFilePath(run.rootDirectory, url);
};

/**
 * Chooses how to fetch a repository file: the Contents API with the token, or public raw content
 * without it.
 */
const repositoryFileRequest = (run: GitHubSnapshotRun, filePath: string, publicAccept: string) => {
  const token = run.options.githubToken;
  if (token) {
    return {
      url: run.fileUrls.contents(filePath),
      headers: githubHeaders(token, 'application/vnd.github.raw+json'),
    };
  }

  return {
    url: run.fileUrls.rawDownload(filePath),
    headers: { accept: publicAccept, 'user-agent': packageUserAgent },
  };
};

/**
 * Downloads one referenced image or video, reading repository files through the same channel as
 * pages.
 *
 * The repository token is never sent to external media hosts.
 */
const downloadMedia = (run: GitHubSnapshotRun, mediaUrl: URL) => {
  const repositoryPath = repositoryPathFromUrl(mediaUrl, run.target, run.ref);
  const request =
    repositoryPath === undefined
      ? { url: mediaUrl, headers: { accept: MEDIA_ACCEPT, 'user-agent': packageUserAgent } }
      : repositoryFileRequest(run, repositoryPath, MEDIA_ACCEPT);
  return run.archive.downloadMedia(
    omitUndefined({
      url: mediaUrl.href,
      requestUrl: request.url.href,
      httpErrorUrl: request.url.href,
      destination: mediaDestination(run, mediaUrl),
      headers: request.headers,
      knownBytes: repositoryPath === undefined ? undefined : run.plan.blobSize(repositoryPath),
    }),
  );
};

/**
 * Recovers a repository-relative path from raw-content or GitHub blob URLs for the selected
 * repository and ref.
 */
const repositoryPathFromUrl = (url: URL, target: GitHubTarget, ref: string): string | undefined => {
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => safeDecode(segment));

  let candidate: string | undefined;
  if (
    url.hostname === 'raw.githubusercontent.com' &&
    segments[0] === target.owner &&
    segments[1] === target.repository &&
    segments[2] === ref
  ) {
    candidate = segments.slice(3).join('/');
  } else if (
    url.hostname === 'github.com' &&
    segments[0] === target.owner &&
    segments[1] === target.repository &&
    segments[2] === 'blob' &&
    segments[3] === ref
  ) {
    candidate = segments.slice(4).join('/');
  }

  return candidate && isSafeGitHubPath(candidate) ? candidate : undefined;
};

/**
 * Converts a repository path into a safe absolute page destination.
 */
const pageDestination = (rootDirectory: string, repositoryPath: string): string =>
  path.resolve(rootDirectory, 'content', ...repositoryPath.split('/'));

/**
 * Places repository-owned media under a reserved subtree while preserving its original hierarchy.
 */
const repositoryMediaDestination = (rootDirectory: string, repositoryPath: string): string =>
  path.resolve(rootDirectory, 'media', 'repository', ...repositoryPath.split('/'));

/**
 * Derives a searchable title when a Markdown document has no heading.
 */
const fallbackTitle = (repositoryPath: string): string => {
  const filename = path.posix.basename(repositoryPath).replace(/\.(?:md|mdx|markdown)$/i, '');
  return filename.replaceAll(/[-_]+/g, ' ').trim() || repositoryPath;
};

/**
 * Adds repository provenance to archived Markdown.
 */
const withGitHubFrontmatter = (markdown: string, source: URL, title: string, ref: string): string =>
  [
    '---',
    `source: ${JSON.stringify(source.href)}`,
    `title: ${JSON.stringify(title)}`,
    `downloaded_at: ${JSON.stringify(new Date().toISOString())}`,
    'content_type: "text/markdown"',
    'download_strategy: "github-raw"',
    `github_ref: ${JSON.stringify(ref)}`,
    '---',
    '',
    markdown.trimStart(),
  ].join('\n');
