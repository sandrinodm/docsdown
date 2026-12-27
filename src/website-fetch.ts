import { load } from 'cheerio';
import { Effect } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';

import type { DownloadStrategy } from './providers.ts';

import { DownloadError } from './errors.ts';
import { extractLlmsIndexLinks, llmsIndexCandidates, looksLikeLlmsIndex } from './llms-index.ts';
import { resolveHttpReference } from './markdown.ts';
import { packageUserAgent } from './package.ts';
import { markdownSuffixUrl } from './paths.ts';
import { CurrentRequestStrategy, deferralOf } from './request-policy.ts';

/**
 * How much of a response body is inspected when deciding whether it is a complete HTML document.
 */
const HTML_SNIFF_LENGTH = 2000;

/**
 * Registered and conventional Markdown response media types.
 */
const MARKDOWN_CONTENT_TYPE_PATTERN = /(?:text|application)\/(?:x-)?markdown\b/;

/**
 * Markers that only appear in complete HTML documents, not in Markdown embedding HTML fragments.
 */
const HTML_DOCUMENT_PATTERN = /<!doctype\s+html|<html[\s>]|<body[\s>]/i;

/**
 * Unresolved image variables left in Markdown that was exported from a template.
 */
const IMAGE_PLACEHOLDER_PATTERN = /\{__img\d+\}/u;

/**
 * An immediate meta refresh such as `0; url=/target`, capturing the target.
 */
const META_REFRESH_PATTERN = /^\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*(.+?)\s*$/iu;

/**
 * A refresh target wrapped in double or single quotes, capturing the unquoted target.
 */
const QUOTED_TARGET_PATTERN = /^(?:"([\s\S]*)"|'([\s\S]*)')$/u;

/**
 * Ordered acquisition strategies from lossless native Markdown to converted HTML.
 */
export type DocumentStrategy = Exclude<DownloadStrategy, 'github-raw'>;

/**
 * Successful source response selected for one documentation page.
 */
export type DocumentSource = {
  /**
   * Unmodified response body supplied to the Markdown normalization pipeline.
   */
  readonly body: string;

  /**
   * Lower-cased response content type retained for archive provenance.
   */
  readonly contentType: string;

  /**
   * Probe that produced the selected response.
   */
  readonly strategy: DocumentStrategy;

  /**
   * URL that served the response after HTTP redirects, which can differ from the probed URL.
   */
  readonly url: URL;
};

/**
 * Minimal text response retained across document probes.
 */
type HttpTextResponse = {
  /**
   * HTTP status code used to determine whether the probe succeeded.
   */
  readonly status: number;

  /**
   * Normalized content type used to distinguish Markdown from HTML.
   */
  readonly contentType: string;

  /**
   * Decoded response text.
   */
  readonly body: string;

  /**
   * URL that served the response after HTTP redirects, or the requested URL when unknown.
   */
  readonly url: URL;
};

/**
 * Successfully discovered LLM index plus the page references extracted from its structural entries.
 */
export type LlmsIndexResult = {
  /**
   * Conventional index filename, retained at the corresponding archive path.
   */
  readonly filename: 'llms.txt' | 'llms-full.txt';

  /**
   * Canonical source URL.
   */
  readonly url: URL;

  /**
   * Unmodified remote content written to the archive.
   */
  readonly body: string;

  /**
   * Structured page references contributed to crawl discovery.
   */
  readonly links: ReadonlyArray<URL>;
};

/**
 * Probes optional root and selected-scope LLM indexes without turning absence into a crawl failure.
 */
export const discoverLlmsIndexes = Effect.fnUntraced(function* (
  startUrl: URL,
  scopePath: string,
  concurrency: number,
) {
  const responses = yield* Effect.forEach(
    llmsIndexCandidates(startUrl, scopePath),
    (candidate) =>
      optionalRequestText(candidate.url, 'text/markdown, text/plain;q=0.9', 'llms-index').pipe(
        Effect.map((response) => ({ ...candidate, response })),
      ),
    { concurrency },
  );

  const indexes: Array<LlmsIndexResult> = [];
  for (const { filename, url, response } of responses) {
    // Soft-404 pages return 200 with HTML, so the body itself must look like an index.
    if (!isSuccess(response) || !looksLikeLlmsIndex(response.body)) {
      continue;
    }

    indexes.push({
      filename,
      url,
      body: response.body,
      links: extractLlmsIndexLinks(response.body, url, filename),
    });
  }

  return indexes;
});

/**
 * Selects the best available representation of a page, trying each strategy in order:
 *
 * 1. `page.md`, accepting Markdown or non-HTML plain text.
 * 2. The page itself with `Accept: text/markdown`, accepting only a Markdown content type.
 * 3. The page itself as HTML, which is converted unless the server answered with Markdown after all.
 *
 * Fails with a `DownloadError` listing the HTTP statuses seen when no strategy succeeds, and with
 * an `OriginDeferredError` as soon as the origin is paused for too long: another representation
 * comes from the same origin.
 */
export const fetchDocument = Effect.fn('fetchDocument')(function* (url: URL) {
  const suffixResponse = yield* optionalRequestText(
    markdownSuffixUrl(url),
    'text/markdown, text/plain;q=0.9, text/html;q=0.2',
    'markdown-suffix',
  );
  if (isSuccess(suffixResponse) && isUsableMarkdown(suffixResponse, false)) {
    return documentSource(suffixResponse, 'markdown-suffix');
  }

  const negotiatedResponse = yield* optionalRequestText(
    url,
    'text/markdown',
    'markdown-content-negotiation',
  );
  if (isSuccess(negotiatedResponse) && isUsableMarkdown(negotiatedResponse, true)) {
    return documentSource(negotiatedResponse, 'markdown-content-negotiation');
  }

  const htmlResponse = yield* optionalRequestText(
    url,
    'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5',
    'html-conversion',
  );
  if (!isSuccess(htmlResponse)) {
    const statuses = [suffixResponse, negotiatedResponse, htmlResponse]
      .values()
      .filter((response) => response !== undefined)
      .map((response) => response.status)
      .toArray()
      .join(', ');
    return yield* new DownloadError({
      url: url.href,
      message: `Unable to download ${url.href}${statuses ? ` (HTTP ${statuses})` : ''}`,
    });
  }

  const servedMarkdown =
    isMarkdownContentType(htmlResponse.contentType) || !looksLikeHtml(htmlResponse.body);
  return documentSource(
    htmlResponse,
    servedMarkdown ? 'markdown-content-negotiation' : 'html-conversion',
  );
});

/**
 * Extracts crawl links from an HTML representation without replacing preferred native Markdown
 * content. References that are not HTTP(S) URLs are left out.
 */
export const extractHtmlLinks = (html: string, base: URL): ReadonlyArray<URL> => {
  const $ = load(html);
  const hrefs = $('a[href]')
    .map((_, element) => $(element).attr('href'))
    .toArray();
  const links: Array<URL> = [];
  for (const href of hrefs) {
    const url = resolveHttpReference(href, base);
    if (url) {
      links.push(url);
    }
  }

  return links;
};

/**
 * Requests an HTML representation and extracts its complete navigation surface. Returns no links
 * when the request fails or the response is not an HTML document.
 */
export const discoverHtmlLinks = Effect.fnUntraced(function* (url: URL) {
  const response = yield* optionalRequestText(
    url,
    'text/html,application/xhtml+xml;q=0.9',
    'navigation',
  );
  if (!isSuccess(response) || !looksLikeHtml(response.body)) {
    return [];
  }

  return extractHtmlLinks(response.body, response.url);
});

/**
 * Resolves an immediate HTML meta refresh used by static documentation entry pages. Returns
 * `undefined` when there is none, or when its target is malformed or not HTTP(S).
 */
export const htmlRefreshTarget = (body: string, base: URL): URL | undefined => {
  const $ = load(body);
  const content = $('meta[http-equiv]')
    .filter((_, element) => $(element).attr('http-equiv')?.toLowerCase() === 'refresh')
    .first()
    .attr('content');
  const rawTarget = content?.match(META_REFRESH_PATTERN)?.[1];
  if (!rawTarget) {
    return undefined;
  }

  const target = rawTarget.replace(QUOTED_TARGET_PATTERN, '$1$2');

  try {
    const url = new URL(target, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Executes one textual HTTP request with the package user agent and caller-selected accept header.
 */
const requestText = Effect.fnUntraced(function* (url: URL, accept: string) {
  const response = yield* HttpClient.get(url, {
    headers: { accept, 'user-agent': packageUserAgent },
  });
  const body = yield* response.text;
  return {
    status: response.status,
    contentType: response.headers['content-type']?.toLowerCase() ?? '',
    body,
    // An empty final URL (unknown) resolves to the requested URL.
    url: new URL(response.url, url),
  } satisfies HttpTextResponse;
});

/**
 * Converts transport and response-body failures into a missing probe so fallback strategies can
 * continue. A paused origin is no missing resource, so its deferral still fails the caller.
 */
const optionalRequestText = (url: URL, accept: string, strategy: string) =>
  requestText(url, accept).pipe(
    Effect.catchTag('HttpClientError', (error) => {
      const deferral = deferralOf(error);
      return deferral ? Effect.fail(deferral) : Effect.undefined;
    }),
    Effect.provideService(CurrentRequestStrategy, strategy),
  );

/**
 * Narrows optional probe responses to the HTTP success range.
 */
const isSuccess = (response: HttpTextResponse | undefined): response is HttpTextResponse =>
  response !== undefined && response.status >= 200 && response.status < 300;

/**
 * Recognizes registered and conventional Markdown response media types.
 */
const isMarkdownContentType = (contentType: string): boolean =>
  MARKDOWN_CONTENT_TYPE_PATTERN.test(contentType);

/**
 * Detects complete HTML documents without misclassifying ordinary Markdown that embeds small HTML
 * fragments.
 */
const looksLikeHtml = (body: string): boolean =>
  HTML_DOCUMENT_PATTERN.test(body.slice(0, HTML_SNIFF_LENGTH));

/**
 * Detects unresolved image variables that require the rendered HTML representation.
 */
const hasImagePlaceholders = (body: string): boolean => IMAGE_PLACEHOLDER_PATTERN.test(body);

/**
 * Pairs a successful probe response with the strategy that produced it.
 */
const documentSource = (
  response: HttpTextResponse,
  strategy: DocumentStrategy,
): DocumentSource => ({
  body: response.body,
  contentType: response.contentType,
  strategy,
  url: response.url,
});

/**
 * Whether a response body is usable Markdown rather than an HTML page or an unrendered template.
 *
 * Plain-text bodies count as Markdown because many documentation hosts serve `.md` files as
 * `text/plain`.
 */
const isUsableMarkdown = (
  response: HttpTextResponse,
  requireMarkdownContentType: boolean,
): boolean => {
  const declaredMarkdown = isMarkdownContentType(response.contentType);
  const looksLikeMarkdown =
    declaredMarkdown || (!requireMarkdownContentType && !looksLikeHtml(response.body));
  return looksLikeMarkdown && !hasImagePlaceholders(response.body);
};
