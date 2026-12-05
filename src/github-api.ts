import type { HttpClientError } from 'effect/http/HttpClientError';

import { Effect, Redacted, Schema } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';

import type { GitHubTarget } from './github-snapshot.ts';

import { DownloadError } from './errors.ts';
import { omitUndefined } from './omit-undefined.ts';
import { packageUserAgent } from './package.ts';

/**
 * Network origins used by the GitHub provider.
 *
 * Supplying these explicitly keeps production defaults out of tests and allows GitHub-compatible
 * servers later.
 */
export interface GitHubProviderConfig {
  /**
   * REST API origin without a trailing slash.
   */
  readonly apiBaseUrl: string;

  /**
   * Browser URL origin used in manifests and Markdown frontmatter.
   */
  readonly webBaseUrl: string;

  /**
   * Raw-content origin used for unauthenticated public file downloads.
   */
  readonly rawBaseUrl: string;
}

/**
 * The GitHub REST API version every request asks for.
 */
const GITHUB_API_VERSION = '2022-11-28';

/**
 * GitHub repository metadata required when an input URL does not select a ref.
 */
const RepositoryResponse = Schema.Struct({
  /**
   * Branch archived when the URL names no branch, tag or commit.
   */
  default_branch: Schema.String,
});

/**
 * One file or directory returned by GitHub's Git Trees endpoint.
 */
const TreeEntry = Schema.Struct({
  /**
   * Repository-relative path of the entry.
   */
  path: Schema.String,

  /**
   * Git object type: `blob` for files, `tree` for directories.
   */
  type: Schema.String,

  /**
   * Blob size in bytes; GitHub omits it for directories.
   */
  size: Schema.optional(Schema.Finite),
});

/**
 * Recursive repository tree used to discover Markdown without per-directory API limits.
 */
const TreeResponse = Schema.Struct({
  /**
   * Whether GitHub cut the tree short because the repository is too large.
   */
  truncated: Schema.Boolean,

  /**
   * Every file and directory GitHub returned for the ref.
   */
  tree: Schema.Array(TreeEntry),
});

/**
 * A recursive repository tree as GitHub returns it.
 */
type GitHubTreeResponse = typeof TreeResponse.Type;

/**
 * Why a GitHub REST request failed: an unsuccessful status, a transport or body failure, or a
 * response that does not match the expected schema.
 */
type GitHubRequestError = DownloadError | HttpClientError | Schema.SchemaError;

/**
 * Headers sent to the versioned GitHub REST API.
 */
type GitHubHeaders = {
  /**
   * Media type the endpoint should answer with.
   */
  readonly accept: string;

  /**
   * The docsdown user agent GitHub asks API clients to send.
   */
  readonly 'user-agent': string;

  /**
   * The pinned REST API version.
   */
  readonly 'x-github-api-version': string;

  /**
   * Bearer credential, sent only when a token was supplied.
   */
  readonly authorization?: string;
};

/**
 * Produces headers accepted by the versioned GitHub REST API. The token, when present, is sent as a
 * bearer credential.
 */
export const githubHeaders = (
  token: Redacted.Redacted | undefined,
  accept: string,
): GitHubHeaders =>
  omitUndefined({
    accept,
    'user-agent': packageUserAgent,
    'x-github-api-version': GITHUB_API_VERSION,
    authorization: token === undefined ? undefined : `Bearer ${Redacted.value(token)}`,
  });

/**
 * Converts unsuccessful REST responses into provider failures before reading their bodies.
 */
export const requireSuccess = (status: number, url: URL): Effect.Effect<void, DownloadError> =>
  status >= 200 && status < 300
    ? Effect.void
    : Effect.fail(new DownloadError({ url: url.href, message: `HTTP ${status} for ${url.href}` }));

/**
 * Fetches and validates JSON from a GitHub REST endpoint.
 */
const requestJson = <A, I, R>(
  url: URL,
  schema: Schema.Codec<A, I, R, unknown>,
  token: Redacted.Redacted | undefined,
): Effect.Effect<A, GitHubRequestError, HttpClient.HttpClient | R> =>
  Effect.gen(function* () {
    const response = yield* HttpClient.get(url, {
      headers: githubHeaders(token, 'application/vnd.github+json'),
    });
    yield* requireSuccess(response.status, url);

    const json = yield* response.json;
    return yield* Schema.decodeUnknownEffect(schema)(json);
  });

/**
 * Percent-encodes repository path segments while retaining their hierarchy.
 */
const encodeRepositoryPath = (value: string): string =>
  value.split('/').map(encodeURIComponent).join('/');

/**
 * Percent-encodes the `owner/repository` pair used by every GitHub URL shape.
 */
const repositorySlug = (target: GitHubTarget): string =>
  `${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`;

/**
 * Builds a REST endpoint beneath `/repos/{owner}/{repository}`.
 */
const repositoryApiUrl = (config: GitHubProviderConfig, target: GitHubTarget, suffix = ''): URL =>
  new URL(`${config.apiBaseUrl}/repos/${repositorySlug(target)}${suffix}`);

/**
 * Reads the repository's default branch, used when the input URL selects no ref.
 */
export const fetchDefaultBranch = (
  config: GitHubProviderConfig,
  target: GitHubTarget,
  token: Redacted.Redacted | undefined,
): Effect.Effect<string, GitHubRequestError, HttpClient.HttpClient> =>
  requestJson(repositoryApiUrl(config, target), RepositoryResponse, token).pipe(
    Effect.map((repository) => repository.default_branch),
  );

/**
 * The recursive tree endpoint for one ref. Its URL is also what a truncated tree is reported
 * against.
 */
export const treeUrlFor = (
  config: GitHubProviderConfig,
  target: GitHubTarget,
  ref: string,
): URL => {
  const url = repositoryApiUrl(config, target, `/git/trees/${encodeURIComponent(ref)}`);
  url.searchParams.set('recursive', '1');
  return url;
};

/**
 * Fetches the recursive Git tree at `url`, built with {@link treeUrlFor}.
 */
export const fetchTree = (
  url: URL,
  token: Redacted.Redacted | undefined,
): Effect.Effect<GitHubTreeResponse, GitHubRequestError, HttpClient.HttpClient> =>
  requestJson(url, TreeResponse, token);

/**
 * URL builders for files of one repository at one ref.
 */
export type GitHubFileUrls = {
  /**
   * Browser URL recorded in manifests and frontmatter as the page source.
   */
  readonly browser: (filePath: string) => URL;

  /**
   * Contents API endpoint used for authenticated downloads.
   */
  readonly contents: (filePath: string) => URL;

  /**
   * Raw-content endpoint used for unauthenticated public downloads.
   */
  readonly rawDownload: (filePath: string) => URL;

  /**
   * Canonical raw URL that relative links inside a Markdown file are resolved against.
   */
  readonly linkBase: (filePath: string) => URL;
};

/**
 * Builds the {@link GitHubFileUrls} for one repository at one ref.
 */
export const makeFileUrls = (
  config: GitHubProviderConfig,
  target: GitHubTarget,
  ref: string,
): GitHubFileUrls => {
  const slug = repositorySlug(target);
  const encodedRef = encodeURIComponent(ref);

  return {
    /**
     * Browser URL recorded in manifests and frontmatter as the page source.
     */
    browser: (filePath: string): URL =>
      new URL(`${config.webBaseUrl}/${slug}/blob/${encodedRef}/${encodeRepositoryPath(filePath)}`),

    /**
     * Contents API endpoint used for authenticated downloads.
     */
    contents: (filePath: string): URL => {
      const url = repositoryApiUrl(config, target, `/contents/${encodeRepositoryPath(filePath)}`);
      url.searchParams.set('ref', ref);
      return url;
    },

    /**
     * Raw-content endpoint used for unauthenticated public downloads.
     */
    rawDownload: (filePath: string): URL =>
      new URL(`${config.rawBaseUrl}/${slug}/${encodedRef}/${encodeRepositoryPath(filePath)}`),

    /**
     * Canonical raw URL that relative links inside a Markdown file are resolved against.
     *
     * This always uses the public GitHub host, independent of `config`, so links written as
     * absolute `raw.githubusercontent.com` or `github.com/.../blob/...` URLs are recognized as
     * repository files.
     */
    linkBase: (filePath: string): URL =>
      new URL(
        `https://raw.githubusercontent.com/${slug}/${encodedRef}/${encodeRepositoryPath(filePath)}`,
      ),
  };
};
