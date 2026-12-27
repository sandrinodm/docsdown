import { NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { TransportHandler } from './http-transport.fixture.ts';
import type { DownloadOptions } from './providers.ts';

import { downloadSite } from './downloader.ts';
import { downloadGitHubRepository, githubProviderConfig } from './github.ts';
import {
  markdown,
  runToCompletion,
  simulatedTransport,
  tooManyRequests,
} from './http-transport.fixture.ts';
import { JsonObject, readJson } from './json.fixture.ts';

/**
 * Site the simulated transport serves.
 */
const SITE = 'https://docs.example.com';

/**
 * Separate host for page media.
 */
const CDN = 'https://cdn.example.com';

/**
 * Archive directory of the current test.
 */
let outputDirectory = '';

const missing = () => new Response('missing', { status: 404 });

const image = () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } });

const html = (body: string) =>
  new Response(`<html><body>${body}</body></html>`, { headers: { 'content-type': 'text/html' } });

/**
 * Crawl options for the current test.
 */
const options = (overrides: Partial<DownloadOptions> = {}): DownloadOptions => ({
  url: `${SITE}/docs`,
  outputDirectory,
  concurrency: 2,
  maxMediaBytes: 1000,
  singlePage: false,
  keepStale: false,
  verbose: false,
  ...overrides,
});

/**
 * Crawls a simulated site on the test clock.
 */
const crawl = async (handler: TransportHandler, overrides: Partial<DownloadOptions> = {}) => {
  const { layer, requests } = simulatedTransport(handler);
  const summary = await downloadSite(options(overrides)).pipe(
    Effect.forkChild,
    Effect.flatMap((fiber) => runToCompletion(fiber)),
    Effect.provide(Layer.mergeAll(layer(), NodeServices.layer)),
    Effect.runPromise,
  );
  return { summary, requests, manifest: await readManifest() };
};

const readManifest = () => readJson(JsonObject, path.join(outputDirectory, 'manifest.json'));

/**
 * Downloads a simulated repository on the test clock.
 */
const download = async (handler: TransportHandler) => {
  const { layer, requests } = simulatedTransport(handler);
  const summary = await downloadGitHubRepository(
    options({ url: 'https://github.com/owner/repo', concurrency: 1 }),
    githubProviderConfig,
  ).pipe(
    Effect.forkChild,
    Effect.flatMap((fiber) => runToCompletion(fiber)),
    Effect.provide(Layer.mergeAll(layer(), NodeServices.layer)),
    Effect.runPromise,
  );
  return { summary, requests };
};

beforeEach(async () => {
  outputDirectory = await mkdtemp(path.join(tmpdir(), 'docsdown-rate-limit-test-'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  await rm(outputDirectory, { recursive: true, force: true });
});

describe('rate-limited website crawl', () => {
  it('pauses for optional probes, navigation and media, then finishes with every page', async () => {
    const throttled = new Set(['/llms.txt', '/docs', '/logo.png']);
    const pauses: Array<number> = [];
    const { summary, requests, manifest } = await crawl(({ path: url, accept }, index) => {
      if (throttled.delete(url)) {
        pauses.push(index);
        return tooManyRequests('10');
      }

      if (url === '/docs.md') {
        return markdown('# Docs\n\n![Logo](/logo.png)\n');
      }

      if (url === '/logo.png') {
        return image();
      }

      if (url === '/docs' && accept.startsWith('text/html')) {
        return html('<a href="/docs/guide">Guide</a>');
      }

      return url === '/docs/guide' && accept.startsWith('text/html')
        ? html('<main><h1>Guide</h1></main>')
        : missing();
    });
    expect(summary.pages.map(({ title }) => title)).toEqual(['Docs', 'Guide']);
    expect(summary).toMatchObject({ mediaDownloaded: 1, failures: [], truncated: false });
    expect(manifest).toMatchObject({
      status: 'success',
      rateLimit: { throttledResponses: 3, pending: 0, earliestRetryAt: null, resumable: false },
    });
    // Each pause stops the whole origin: nothing starts in the ten seconds after a 429.
    const waits = pauses.map(
      (index) => Number(requests[index + 1]?.at) - Number(requests[index]?.at),
    );
    expect(waits).toHaveLength(3);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(10);
  });

  it('keeps saved pages and leaves the rest pending when the site stays throttled', async () => {
    const { summary, requests, manifest } = await crawl(({ path: url }) => {
      if (url === '/docs.md') {
        return markdown('# Docs\n\n[A](/docs/a) [B](/docs/b) [C](/docs/c)\n');
      }

      return url.startsWith('/docs/') && !url.includes('llms')
        ? tooManyRequests('3600')
        : missing();
    });
    expect(summary.pages.map(({ title }) => title)).toEqual(['Docs']);
    expect(summary.failures).toEqual([]);
    expect(summary.rateLimit?.pending).toBe(3);
    expect(summary.rateLimit?.earliestRetryAt).toMatch(/^1970-01-01T01:/u);
    expect(manifest).toMatchObject({ status: 'partial', cleanup: { eligible: false } });
    expect(requests.filter(({ path: url }) => url === '/docs/c.md')).toEqual([]);
    expect(requests.some(({ path: url }) => url === '/docs/a')).toBe(false);
  });

  it('makes four requests for one page under a persistent rate limit', async () => {
    const { summary, requests } = await crawl(() => tooManyRequests(), { singlePage: true });
    // File writes take a varying amount of test time before the first request.
    const startedAt = Number(requests[0]?.at);
    expect(requests.map(({ at, path: url }) => [at - startedAt, url])).toEqual([
      [0, '/docs.md'],
      [30, '/docs.md'],
      [90, '/docs.md'],
      [210, '/docs.md'],
    ]);
    expect(summary).toMatchObject({
      pagesDownloaded: 0,
      rateLimit: { throttledResponses: 4, cooldownMs: 210_000, pending: 1 },
    });
  });

  it('defers discovery without treating the index as missing', async () => {
    const { summary, requests } = await crawl(() => tooManyRequests('60'), { maxRateLimitWait: 0 });
    expect(requests.map(({ path: url }) => url)).toEqual(['/llms.txt']);
    // Discovery itself and the start page.
    expect(summary.rateLimit).toMatchObject({ pending: 2, throttledResponses: 1 });
  });

  it('finishes the site while a media host stays paused', async () => {
    const { summary, requests, manifest } = await crawl(({ origin, path: url }) => {
      if (origin === CDN) {
        return tooManyRequests('120');
      }

      if (url === '/docs.md') {
        return markdown(`# Docs\n\n![1](${CDN}/1.png) ![2](${CDN}/2.png) ![3](/3.png)\n`);
      }

      return url === '/3.png' ? image() : missing();
    });
    const mediaRetry = requests.filter(({ origin }) => origin === CDN)[1];
    const lastSiteRequest = requests.findLast(({ origin }) => origin === SITE);
    expect(Number(lastSiteRequest?.at)).toBeLessThan(Number(mediaRetry?.at));
    expect(summary).toMatchObject({ pagesDownloaded: 1, mediaDownloaded: 1, failures: [] });
    expect(summary.rateLimit).toMatchObject({ pending: 2 });
    expect(manifest).toMatchObject({ status: 'partial' });
  });

  it('keeps a saved page when only its navigation lookup is deferred', async () => {
    const { summary } = await crawl(({ path: url }) => {
      if (url === '/docs.md') {
        return markdown('# Docs\n');
      }

      return url === '/docs' ? tooManyRequests('3600') : missing();
    });
    expect(summary).toMatchObject({ pagesDownloaded: 1, rateLimit: { pending: 1 } });
    expect(await readFile(path.join(outputDirectory, 'content', 'docs.md'), 'utf8')).toContain(
      '# Docs',
    );
  });

  it('continues past a page whose redirect target is on a paused origin', async () => {
    const { summary } = await crawl(({ origin, path: url }) => {
      if (origin === CDN) {
        return tooManyRequests('3600');
      }

      if (url === '/docs.md') {
        return markdown('# Docs\n\n[A](/docs/a) [B](/docs/b) [C](/docs/c)\n');
      }

      if (url === '/docs/a.md') {
        return new Response(null, { status: 302, headers: { location: `${CDN}/a.md` } });
      }

      return url === '/docs/b.md' || url === '/docs/c.md' ? markdown('# Other\n') : missing();
    });
    expect(summary).toMatchObject({ pagesDownloaded: 3, truncated: false, failures: [] });
    expect(summary.rateLimit).toMatchObject({ pending: 1 });
  });

  it('counts only pages within the limit as pending', async () => {
    const { summary } = await crawl(
      ({ path: url }) => {
        if (url === '/docs.md') {
          return markdown('# Docs\n\n[A](/docs/a) [B](/docs/b) [C](/docs/c)\n');
        }

        return url === '/docs/a.md' ? tooManyRequests('3600') : missing();
      },
      { maxPages: 2 },
    );
    expect(summary).toMatchObject({ pagesDownloaded: 1, rateLimit: { pending: 1 } });
  });
});

describe('rate-limited GitHub snapshot', () => {
  it('records a partial archive when the API is paused before planning', async () => {
    const { summary, requests } = await download(() => tooManyRequests('3600'));
    expect(requests).toHaveLength(1);
    expect(summary).toMatchObject({ pagesDownloaded: 0, failures: [], rateLimit: { pending: 1 } });
    expect(await readManifest()).toMatchObject({ status: 'partial', provider: 'github' });
  });

  it.each([
    { name: 'some pages', saved: 1 },
    { name: 'no page', saved: 0 },
  ])('defers the remaining files after $name', async ({ saved }) => {
    const { summary } = await download(({ path: url }, index) => {
      if (url === '/repos/owner/repo') {
        return Response.json({ default_branch: 'main' });
      }

      if (url.includes('/git/trees/')) {
        const tree = ['a.md', 'b.md', 'c.md'].map((file) => ({
          path: file,
          type: 'blob',
          size: 1,
        }));
        return Response.json({ truncated: false, tree });
      }

      return index < 2 + saved ? markdown('# A\n') : tooManyRequests('3600');
    });
    expect(summary).toMatchObject({
      pagesDownloaded: saved,
      failures: [],
      rateLimit: { pending: 3 - saved },
    });
  });
});
