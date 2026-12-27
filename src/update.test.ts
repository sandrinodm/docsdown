import type { RequestListener } from 'node:http';

import { NodeHttpClient, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Redacted } from 'effect';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { DocumentationDownloadOptions } from './providers.ts';

import {
  archiveConfigFilename,
  legacyArchiveConfigFilename,
  makeArchiveConfig,
  writeArchiveConfig,
} from './config.ts';
import { simulatedTransport, tooManyRequests } from './http-transport.fixture.ts';
import { downloadAndConfigure, updateDocumentationArchives } from './update.ts';

const TestLayer = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerFetch);
const temporaryDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const listen = async (handler: RequestListener) => {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing test server address');
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
};

describe('managed archive updates', () => {
  it('writes configs, updates every valid archive, and retains individual failures', async () => {
    const server = await listen((request, response) => {
      if (request.url === '/docs.md') {
        response.writeHead(200, { 'content-type': 'text/markdown' });
        response.end('# Managed docs\n');
        return;
      }

      response.writeHead(404).end('missing');
    });
    const partialServer = await listen((request, response) => {
      if (request.url === '/docs.md') {
        response.writeHead(200, { 'content-type': 'text/markdown' });
        response.end('# Partial docs\n\n![Missing](/missing.png)\n');
        return;
      }

      response.writeHead(404).end('missing');
    });
    const outputDirectory = await mkdtemp(path.join(tmpdir(), 'docsdown-update-test-'));
    temporaryDirectories.push(outputDirectory);
    const downloadOptions: DocumentationDownloadOptions = {
      url: `${server.origin}/docs`,
      outputDirectory,
      concurrency: 1,
      maxPages: 5,
      maxMediaBytes: 1024,
      singlePage: true,
      keepStale: false,
      verbose: false,
      provider: 'website',
    };
    try {
      const initial = await downloadAndConfigure(downloadOptions).pipe(
        Effect.provide(TestLayer),
        Effect.runPromise,
      );
      expect(initial.rootDirectory).toBe(path.resolve(outputDirectory));
      const storedConfig = await readFile(
        path.join(initial.rootDirectory, archiveConfigFilename),
        'utf8',
      );
      expect(storedConfig).toContain(`"source": "${server.origin}/docs"`);

      const firstUpdate = await updateDocumentationArchives({ outputDirectory }).pipe(
        Effect.provide(TestLayer),
        Effect.runPromise,
      );
      expect(firstUpdate).toEqual({ configsFound: 1, archivesUpdated: 1, failures: [] });

      const failedRoot = path.join(outputDirectory, 'failed');
      await mkdir(failedRoot);
      await writeArchiveConfig(
        failedRoot,
        makeArchiveConfig({ ...downloadOptions, url: `${server.origin}/unavailable` }, 'website'),
      ).pipe(Effect.provide(TestLayer), Effect.runPromise);
      const invalidRoot = path.join(outputDirectory, 'invalid');
      await mkdir(invalidRoot);
      await writeFile(path.join(invalidRoot, archiveConfigFilename), '{invalid');

      const partialRoot = path.join(outputDirectory, 'partial');
      await mkdir(partialRoot);
      await writeArchiveConfig(
        partialRoot,
        makeArchiveConfig({ ...downloadOptions, url: `${partialServer.origin}/docs` }, 'website'),
      ).pipe(Effect.provide(TestLayer), Effect.runPromise);

      const unparseableRoot = path.join(outputDirectory, 'unparseable');
      await mkdir(unparseableRoot);
      await writeArchiveConfig(
        unparseableRoot,
        makeArchiveConfig({ ...downloadOptions, url: 'https://github.com/acme' }, 'github'),
      ).pipe(Effect.provide(TestLayer), Effect.runPromise);

      // Archive whose download succeeds, but stale cleanup fails on an escaping symlink.
      const cleanupPartialRoot = path.join(outputDirectory, 'cleanup-partial');
      const outside = await mkdtemp(path.join(tmpdir(), 'docsdown-update-outside-'));
      temporaryDirectories.push(outside);
      await mkdir(path.join(cleanupPartialRoot, 'content'), { recursive: true });
      await writeFile(path.join(outside, 'secret.md'), 'outside');
      await symlink(
        path.join(outside, 'secret.md'),
        path.join(cleanupPartialRoot, 'content', 'stale.md'),
      );
      await writeArchiveConfig(
        cleanupPartialRoot,
        makeArchiveConfig({ ...downloadOptions, url: `${server.origin}/docs` }, 'website'),
      ).pipe(Effect.provide(TestLayer), Effect.runPromise);
      await writeFile(
        path.join(cleanupPartialRoot, 'manifest.json'),
        JSON.stringify({
          ownedFiles: [
            {
              path: 'content/stale.md',
              kind: 'page',
              url: `${server.origin}/docs/stale`,
              sha256: 'a'.repeat(64),
              bytes: 7,
            },
          ],
        }),
      );

      // Archive with valid docsdown.json but a directory blocking legacy .docsdown.json cleanup.
      const badLegacyRoot = path.join(outputDirectory, 'bad-legacy');
      await mkdir(badLegacyRoot);
      await writeArchiveConfig(
        badLegacyRoot,
        makeArchiveConfig({ ...downloadOptions, url: `${server.origin}/docs` }, 'website'),
      ).pipe(Effect.provide(TestLayer), Effect.runPromise);
      await mkdir(path.join(badLegacyRoot, legacyArchiveConfigFilename));

      // Legacy-only .docsdown.json archive updates and migrates cleanly.
      const legacyOnlyRoot = path.join(outputDirectory, 'legacy-only');
      await mkdir(legacyOnlyRoot);
      await writeFile(
        path.join(legacyOnlyRoot, legacyArchiveConfigFilename),
        JSON.stringify(
          makeArchiveConfig({ ...downloadOptions, url: `${server.origin}/docs` }, 'website'),
        ),
      );

      const authenticated = await updateDocumentationArchives({
        outputDirectory,
        githubToken: Redacted.make('runtime-only-token'),
      }).pipe(Effect.provide(TestLayer), Effect.runPromise);
      expect(authenticated).toMatchObject({ configsFound: 8, archivesUpdated: 2 });
      expect(authenticated.failures).toHaveLength(6);
      expect(authenticated.failures).toContainEqual({
        configPath: path.join(unparseableRoot, archiveConfigFilename),
        message: 'GitHub URLs must include an owner and repository',
      });
      expect(authenticated.failures.map((failure) => failure.message).join('\n')).toContain(
        'must be a regular file',
      );
      await expect(
        readFile(path.join(badLegacyRoot, 'content', 'docs.md'), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(authenticated.failures.map((failure) => failure.message).join('\n')).toContain(
        '1 cleanup failure(s)',
      );
      expect(authenticated.failures.map((failure) => failure.message).join('\n')).toContain(
        'Archive remained partial',
      );
      expect(authenticated.failures.map((failure) => failure.message).join('\n')).toMatch(
        /Invalid JSON: .*JSON/,
      );
      expect(
        await readFile(path.join(initial.rootDirectory, archiveConfigFilename), 'utf8'),
      ).not.toContain('runtime-only-token');

      const empty = path.join(outputDirectory, 'empty');
      await mkdir(empty);
      await expect(
        updateDocumentationArchives({ outputDirectory: empty }).pipe(
          Effect.provide(TestLayer),
          Effect.runPromise,
        ),
      ).resolves.toEqual({ configsFound: 0, archivesUpdated: 0, failures: [] });
    } finally {
      await server.close();
      await partialServer.close();
    }
  });

  it('shares one scheduler across archives and reports the deferred ones', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-update-throttled-'));
    temporaryDirectories.push(root);
    const { layer, requests } = simulatedTransport(() => tooManyRequests('3600'));
    const layers = Layer.mergeAll(NodeServices.layer, layer());
    const archives = ['first', 'second'].map((name) => ({
      name,
      directory: path.join(root, name),
      url: `https://docs.example.com/${name}`,
    }));
    const writes = archives.map(({ directory, url }) => {
      const config = makeArchiveConfig(
        {
          url,
          outputDirectory: directory,
          concurrency: 1,
          maxMediaBytes: 1000,
          singlePage: true,
          keepStale: false,
          verbose: false,
          provider: 'website',
        },
        'website',
      );
      return writeArchiveConfig(directory, config).pipe(Effect.provide(layers), Effect.runPromise);
    });
    await Promise.all(writes);

    const summary = await updateDocumentationArchives({ outputDirectory: root }).pipe(
      Effect.provide(layers),
      Effect.runPromise,
    );
    expect(requests).toHaveLength(1);
    expect(summary).toMatchObject({ configsFound: 2, archivesUpdated: 0 });
    expect(summary.failures.map(({ message }) => message)).toEqual([
      expect.stringContaining('1 item(s) deferred by a rate limit until'),
      expect.stringContaining('1 item(s) deferred by a rate limit until'),
    ]);
  });
});
