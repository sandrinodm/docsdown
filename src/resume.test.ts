import type { Duration } from 'effect';

import { NodeServices } from '@effect/platform-node';
import { Effect, Fiber, Layer, Schema } from 'effect';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { RecordedRequest, TransportHandler } from './http-transport.fixture.ts';
import type { DownloadOptions } from './providers.ts';

import {
  markdown,
  runToCompletion,
  simulatedTransport,
  tooManyRequests,
} from './http-transport.fixture.ts';
import { JsonObject, readJson } from './json.fixture.ts';
import { resumeArchive } from './resume.ts';
import { downloadAndConfigure } from './update.ts';

/**
 * Site the simulated transport serves.
 */
const SITE = 'https://docs.example.com';

/**
 * File list of a manifest.
 */
const ManifestFiles = Schema.Struct({
  files: Schema.Array(Schema.Struct({ kind: Schema.String, path: Schema.String })),
});

/**
 * Name of the progress file.
 */
const CHECKPOINT = '.docsdown-resume.json';

/**
 * Ownership record that points outside the archive.
 */
const ESCAPING_FILE = {
  path: '../secret.md',
  kind: 'page',
  url: `${SITE}/docs`,
  sha256: '0'.repeat(64),
  bytes: 1,
};

/**
 * Archive directory of the current test.
 */
let outputDirectory = '';

/**
 * Lines printed by the current test.
 */
let output: Array<string> = [];

const inArchive = (...segments: Array<string>) => path.join(outputDirectory, ...segments);

const missing = () => new Response('missing', { status: 404 });

const image = () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } });

const html = (body: string) =>
  new Response(`<html><body>${body}</body></html>`, { headers: { 'content-type': 'text/html' } });

/**
 * Runs archive work on the test clock against a simulated site. Small clock steps keep a large
 * crawl from saving its progress after every page.
 */
const run = async <A, E>(
  handler: TransportHandler,
  work: Effect.Effect<A, E, Layer.Success<ReturnType<typeof testLayer>>>,
  step: Duration.Input = '1 second',
) => {
  const transport = simulatedTransport(handler);
  const summary = await work.pipe(
    Effect.forkChild,
    Effect.flatMap((fiber) => runToCompletion(fiber, step)),
    Effect.provide(testLayer(transport)),
    Effect.runPromise,
  );
  return { summary, requests: transport.requests };
};

const testLayer = (transport: ReturnType<typeof simulatedTransport>) =>
  Layer.mergeAll(transport.layer(), NodeServices.layer);

const options = (overrides: Partial<DownloadOptions>) => ({
  url: `${SITE}/docs`,
  outputDirectory,
  concurrency: 2,
  maxMediaBytes: 1000,
  singlePage: false,
  keepStale: false,
  verbose: false,
  provider: 'auto',
  ...overrides,
});

const download = (handler: TransportHandler, overrides: Partial<DownloadOptions> = {}) =>
  run(handler, downloadAndConfigure(options(overrides)));

const resume = (handler: TransportHandler) => run(handler, resumeArchive(outputDirectory));

/**
 * Clock step for crawls of about a hundred pages.
 */
const SMALL_STEP = '20 millis';

/**
 * Starts a download and interrupts it, as Ctrl+C does, once the server receives a request that
 * `isLast` accepts. That request is never answered.
 */
const interruptAt = async (
  isLast: (request: RecordedRequest) => boolean,
  handler: TransportHandler,
  overrides: Partial<DownloadOptions> = {},
) => {
  let isReached = false;
  const transport = simulatedTransport((request, index) => {
    if (!isLast(request)) {
      return handler(request, index);
    }

    isReached = true;
    return Effect.never;
  });
  await Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(downloadAndConfigure(options(overrides)));
    yield* Effect.promise(() => vi.waitFor(() => expect(isReached).toBe(true)));
    // Work that does not depend on the unanswered request finishes meanwhile.
    yield* Effect.promise(() => vi.waitFor(() => expect(output).toContainEqual(DOWNLOADED_DOCS)));
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.provide(testLayer(transport)), Effect.runPromise);
};

/**
 * Progress line of the start page.
 */
const DOWNLOADED_DOCS = `Downloaded ${SITE}/docs`;

const readCheckpoint = () => readJson(JsonObject, inArchive(CHECKPOINT));

const readManifest = () => readJson(JsonObject, inArchive('manifest.json'));

/**
 * Changes fields of the saved checkpoint.
 */
const editCheckpoint = async (changes: object) => {
  await writeFile(
    inArchive(CHECKPOINT),
    JSON.stringify({ ...(await readCheckpoint()), ...changes }),
  );
};

const pathsOf = (requests: ReadonlyArray<RecordedRequest>) => requests.map(({ path: url }) => url);

/**
 * Site with a start page that links to A and B; `/docs/b.md` and everything named in `throttled`
 * answers 429.
 */
const smallSite =
  (...throttled: Array<string>): TransportHandler =>
  ({ path: url }) => {
    if (throttled.includes(url)) {
      return tooManyRequests('3600');
    }

    switch (url) {
      case '/docs.md': {
        return markdown('# Docs\n\n![Logo](/logo.png)\n\n[A](/docs/a) [B](/docs/b)\n');
      }

      case '/docs/a.md': {
        return markdown('# A\n');
      }

      case '/docs/b.md': {
        return markdown('# B\n\n![Logo](/logo.png)\n\n[C](/docs/c)\n');
      }

      case '/docs/c.md': {
        return markdown('# C\n');
      }

      case '/logo.png': {
        return image();
      }

      default: {
        return missing();
      }
    }
  };

/**
 * Site whose second page is linked from the HTML navigation only.
 */
const navigationSite: TransportHandler = ({ path: url }) => {
  if (url === '/docs.md') {
    return markdown('# Docs\n');
  }

  if (url === '/docs') {
    return html('<a href="/docs/hidden">Hidden</a>');
  }

  return url === '/docs/hidden.md' ? markdown('# Hidden\n') : missing();
};

/**
 * Earlier version of the small site with a page that was removed later.
 */
const oldSite: TransportHandler = ({ path: url }) => {
  if (url === '/docs.md') {
    return markdown('# Docs\n\n[Old](/docs/old)\n');
  }

  return url === '/docs/old.md' ? markdown('# Old\n') : missing();
};

/**
 * The small site with an `llms.txt` index.
 */
const withIndex: (...throttled: Array<string>) => TransportHandler =
  (...throttled) =>
  (request, index) =>
    request.path === '/llms.txt'
      ? markdown('# Index\n\n- [Docs](/docs)\n')
      : smallSite(...throttled)(request, index);

/**
 * Path of the archived `llms.txt`.
 */
const savedIndex = async () => {
  const { files } = await readJson(ManifestFiles, inArchive('manifest.json'));
  return inArchive(files.find(({ kind }) => kind === 'index')?.path ?? '');
};

beforeEach(async () => {
  outputDirectory = await mkdtemp(path.join(tmpdir(), 'docsdown-resume-test-'));
  output = [];
  vi.spyOn(console, 'log').mockImplementation((...line: Array<unknown>) => {
    output.push(line.join(' '));
  });
});

afterEach(async () => {
  await rm(outputDirectory, { recursive: true, force: true });
});

describe('resuming a deferred download', () => {
  it('reuses 96 saved pages and finishes the 17 deferred ones', { timeout: 20_000 }, async () => {
    const names = Array.from({ length: 112 }, (_, index) => `p${index + 1}`);
    const site: TransportHandler = ({ path: url }) => {
      if (url === '/docs.md') {
        return markdown(
          `# Docs\n\n${names.map((name) => `[${name}](/docs/${name})`).join('\n')}\n`,
        );
      }

      if (url === '/docs/p112.md') {
        return markdown('# Last\n\n[Extra](/docs/extra)\n');
      }

      return /^\/docs\/(?:p\d+|extra)\.md$/u.test(url) ? markdown(`# ${url}\n`) : missing();
    };
    const throttledSite: TransportHandler = (request, index) => {
      const number = Number(/p(\d+)\.md$/u.exec(request.path)?.[1] ?? 0);
      return number > 95 ? tooManyRequests('3600') : site(request, index);
    };
    const first = await run(throttledSite, downloadAndConfigure(options({})), SMALL_STEP);
    expect(first.summary).toMatchObject({
      pagesDownloaded: 96,
      rateLimit: { resumable: true },
    });
    expect(await readManifest()).toMatchObject({ status: 'partial' });
    const checkpoint = await readCheckpoint();
    expect(checkpoint).toMatchObject({ dispatchedPages: 96, needsDiscovery: false });
    expect(checkpoint.pendingPages).toHaveLength(17);

    await editCheckpoint({ cooldowns: [] });
    const second = await run(site, resumeArchive(outputDirectory), SMALL_STEP);
    expect(second.summary).toMatchObject({ pagesDownloaded: 114, truncated: false, failures: [] });
    expect(new Set(second.summary.pages.map(({ url }) => url)).size).toBe(114);
    expect(pathsOf(second.requests)).not.toContain('/docs/p95.md');
    expect(pathsOf(second.requests)).toContain('/docs/extra.md');
    expect(await readManifest()).toMatchObject({
      status: 'success',
      pagesDownloaded: 114,
      strategies: { 'markdown-suffix': 114 },
    });
    expect(await readdir(outputDirectory)).not.toContain(CHECKPOINT);
  });

  it('starts with discovery when nothing was saved, and waits out the remaining cooldown', async () => {
    const first = await download(() => tooManyRequests('100'), { maxRateLimitWait: 0 });
    expect(first.summary).toMatchObject({ pagesDownloaded: 0, rateLimit: { resumable: true } });

    // The resumed run has lost all shared state and knows the deadline from its checkpoint only.
    await editCheckpoint({
      config: await readConfigWithWait(300),
      cooldowns: [{ origin: SITE, retryAt: 100_000 }],
    });
    const second = await resume(smallSite());
    expect(Number(second.requests[0]?.at)).toBeGreaterThanOrEqual(100);
    expect(pathsOf(second.requests).slice(0, 2)).toContain('/llms.txt');
    expect(second.summary).toMatchObject({ pagesDownloaded: 4, mediaDownloaded: 1 });
  });

  it('stays partial and resumable while the site is still paused', async () => {
    await download(smallSite('/docs/b.md'));
    const second = await resume(smallSite('/docs/b.md'));
    expect(second.summary).toMatchObject({
      pagesDownloaded: 2,
      mediaDownloaded: 1,
      rateLimit: { throttledResponses: 0, resumable: true },
    });
    expect(await readCheckpoint()).toMatchObject({
      pendingPages: [{ url: `${SITE}/docs/b`, order: 2 }],
    });
  });

  it('looks up deferred navigation without fetching the saved page again', async () => {
    await download((request, index) =>
      request.path === '/docs' ? tooManyRequests('3600') : navigationSite(request, index),
    );
    await editCheckpoint({ cooldowns: [] });
    const { summary, requests } = await resume(navigationSite);
    expect(summary.pages.map(({ title }) => title)).toEqual(['Docs', 'Hidden']);
    expect(pathsOf(requests)).not.toContain('/docs.md');
  });

  it('keeps the page limit of the original download', async () => {
    await writeFile(inArchive('stale.md'), 'old');
    await download(smallSite('/docs/b.md'), { maxPages: 3 });
    await editCheckpoint({ cooldowns: [] });
    const { summary, requests } = await resume(smallSite());
    expect(summary).toMatchObject({ pagesDownloaded: 3, truncated: true });
    expect(pathsOf(requests)).not.toContain('/docs/c.md');
    expect(await readManifest()).toMatchObject({ status: 'partial', cleanup: { eligible: false } });
  });

  it('keeps earlier failures and does not repeat them', async () => {
    const withoutLogo: TransportHandler = (request, index) =>
      request.path === '/logo.png' ? missing() : smallSite('/docs/b.md')(request, index);
    await download(withoutLogo);
    await editCheckpoint({ cooldowns: [] });
    const { summary, requests } = await resume(smallSite());
    expect(summary.failures).toEqual([{ url: `${SITE}/logo.png`, message: 'HTTP 404' }]);
    expect(pathsOf(requests)).not.toContain('/logo.png');
    expect(await readManifest()).toMatchObject({ status: 'partial' });
  });

  it('removes stale files only once the combined archive is complete', async () => {
    await download(oldSite);
    await download(smallSite('/docs/b.md'));
    expect(await readdir(inArchive('content', 'docs'))).toContain('old.md');

    await editCheckpoint({ cooldowns: [] });
    const { summary } = await resume(smallSite());
    expect(summary).toMatchObject({ pagesDownloaded: 4, filesRemoved: 1 });
    expect((await readdir(inArchive('content', 'docs'))).toSorted()).toEqual([
      'a.md',
      'b.md',
      'c.md',
    ]);
  });
});

/**
 * Saved configuration of the current archive with another wait budget.
 */
const readConfigWithWait = async (maxRateLimitWait: number) => {
  const config = await readJson(JsonObject, inArchive('docsdown.json'));
  return { ...config, options: { ...Object(config.options), maxRateLimitWait } };
};

describe('resuming an interrupted download', () => {
  it('finishes interrupted media without fetching its page again', async () => {
    await interruptAt(({ path: url }) => url === '/logo.png', smallSite(), { maxPages: 1 });
    expect(output.at(-1)).toBe(
      `Interrupted. Resume with docsdown resume --output ${outputDirectory}`,
    );
    expect(await readdir(outputDirectory)).not.toContain('.docsdown.lock');
    expect(await readCheckpoint()).toMatchObject({
      pages: [{ url: `${SITE}/docs` }],
      pendingMedia: [{ url: `${SITE}/logo.png`, order: 0 }],
    });

    const { summary, requests } = await resume(smallSite());
    expect(summary).toMatchObject({ pagesDownloaded: 1, mediaDownloaded: 1, truncated: true });
    expect(pathsOf(requests)).toEqual(['/logo.png']);
    expect(await readJson(JsonObject, inArchive('docsdown.json'))).toMatchObject({
      source: `${SITE}/docs`,
      options: { maxPages: 1 },
    });
  });

  it('repeats pages that were in flight and keeps links that were not queued yet', async () => {
    await interruptAt(({ path: url }) => url === '/docs', smallSite());
    expect(await readCheckpoint()).toMatchObject({
      pendingNavigation: [{ url: `${SITE}/docs`, order: 0 }],
      discoveredLinks: [`${SITE}/docs/a`, `${SITE}/docs/b`],
    });
    const { summary, requests } = await resume(smallSite());
    expect(summary.pages.map(({ title }) => title)).toEqual(['Docs', 'A', 'B', 'C']);
    expect(pathsOf(requests)).not.toContain('/docs.md');
  });
});

describe('verifying saved files', () => {
  it('keeps edited files and downloads missing ones again', async () => {
    await download(smallSite('/docs/b.md'));
    await editCheckpoint({ cooldowns: [] });
    await writeFile(inArchive('content', 'docs', 'a.md'), 'my notes');
    await rm(inArchive('content', 'docs.md'));
    await rm(inArchive('media'), { recursive: true });
    const { summary, requests } = await resume(smallSite());
    expect(await readFile(inArchive('content', 'docs', 'a.md'), 'utf8')).toBe('my notes');
    expect(output).toContain('Kept content/docs/a.md: it was edited since it was downloaded');
    expect(output).toContain('Downloading 2 missing file(s) again');
    expect(summary).toMatchObject({ pagesDownloaded: 4, mediaDownloaded: 1 });
    expect(pathsOf(requests).filter((url) => url === '/logo.png')).toHaveLength(1);
    expect(pathsOf(requests)).not.toContain('/docs/a.md');
  });

  it('counts a saved index once without requesting it again', async () => {
    await download(withIndex('/docs/b.md'));
    await editCheckpoint({ cooldowns: [] });
    const { summary, requests } = await resume(withIndex());
    expect(summary).toMatchObject({ indexesDownloaded: 1, pagesDownloaded: 4 });
    expect(pathsOf(requests)).not.toContain('/llms.txt');
  });

  it('looks up the indexes again when one is missing', async () => {
    const first = await download(withIndex('/docs/b.md'));
    expect(first.summary.indexesDownloaded).toBe(1);

    await editCheckpoint({ cooldowns: [] });
    await rm(await savedIndex());
    const { summary, requests } = await resume(withIndex());
    expect(summary).toMatchObject({ indexesDownloaded: 1, pagesDownloaded: 4 });
    expect(pathsOf(requests)).toContain('/llms.txt');
  });
});

/**
 * Expects resuming to fail before any request and returns the explanation.
 */
const refuse = async () => {
  const { requests, summary } = await run(smallSite(), Effect.flip(resumeArchive(outputDirectory)));
  expect(requests).toEqual([]);
  return summary.message;
};

describe('refusing to resume', () => {
  it('explains that a finished archive has nothing to resume', async () => {
    await download(smallSite());
    await expect(refuse()).resolves.toMatch(/no unfinished website download.*docsdown update/u);
  });

  it('does not create a missing directory', async () => {
    await rm(outputDirectory, { recursive: true });
    await expect(refuse()).resolves.toContain('no unfinished website download');
    await expect(readdir(outputDirectory)).rejects.toThrow('ENOENT');
  });

  it.each([
    { name: 'another version', changes: { schemaVersion: 2 } },
    { name: 'a file outside the archive', changes: { files: [{ order: 0, file: ESCAPING_FILE }] } },
    {
      name: 'a page of another site',
      changes: { pendingPages: [{ url: 'https://x.y/', order: 1 }] },
    },
    { name: 'another scope', changes: { scopePath: '/other' } },
    {
      name: 'a pending URL that is not HTTP',
      changes: { pendingMedia: [{ url: 'file:///a', order: 0 }] },
    },
  ])('rejects a checkpoint with $name', async ({ changes }) => {
    await download(smallSite('/docs/b.md'));
    await editCheckpoint(changes);
    await expect(refuse()).resolves.toMatch(/not compatible/u);
  });

  it('rejects a checkpoint whose source is not a URL', async () => {
    await download(smallSite('/docs/b.md'));
    const config = await readJson(JsonObject, inArchive('docsdown.json'));
    await editCheckpoint({ config: { ...config, source: 'http://' } });
    await expect(refuse()).resolves.toContain('its source is not a URL');
  });

  it('rejects a checkpoint that is not JSON', async () => {
    await writeFile(inArchive(CHECKPOINT), '{');
    await expect(refuse()).resolves.toContain('not compatible');
  });

  it.each(['https://other.example.com/docs', 'http://'])(
    'rejects an archive that was configured for %s',
    async (source) => {
      await download(smallSite('/docs/b.md'));
      const config = await readJson(JsonObject, inArchive('docsdown.json'));
      await writeFile(inArchive('docsdown.json'), JSON.stringify({ ...config, source }));
      await expect(refuse()).resolves.toContain(`names the source ${source}`);
    },
  );

  it('respects the lock of a running download', async () => {
    await download(smallSite('/docs/b.md'));
    await writeFile(inArchive('.docsdown.lock'), '');
    await expect(refuse()).resolves.toContain('currently locked');
  });
});

describe('checkpoint file', () => {
  it('is removed when no page could be downloaded', async () => {
    const { summary } = await run(() => missing(), Effect.flip(downloadAndConfigure(options({}))));
    expect(summary.message).toContain('No pages could be downloaded');
    expect(await readdir(outputDirectory)).toEqual([]);
  });

  it('is kept when the download fails with work left', async () => {
    await download(withIndex());
    const index = await savedIndex();
    await rm(index);
    await mkdir(index);
    const { summary } = await run(withIndex(), Effect.flip(downloadAndConfigure(options({}))));
    expect(summary).toMatchObject({ _tag: 'ArchiveRunError', operation: 'write index' });
    expect(await readCheckpoint()).toMatchObject({ needsDiscovery: true });
    expect(output.join('\n')).not.toContain('Interrupted');
  });

  it('fails the download when it cannot be written', async () => {
    await mkdir(inArchive(CHECKPOINT));
    const { summary, requests } = await run(
      smallSite(),
      Effect.flip(downloadAndConfigure(options({}))),
    );
    expect(summary).toMatchObject({ _tag: 'ArchiveRunError', operation: 'save checkpoint' });
    expect(requests).toEqual([]);
  });
});
