import type { ServerResponse } from 'node:http';

import { Schema } from 'effect';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, describe, expect, it } from 'vite-plus/test';

import { JsonObject, readJson } from './json.fixture.ts';

const execute = promisify(execFile);
const temporaryDirectories: Array<string> = [];
const cliPath = path.join(import.meta.dirname, 'cli.ts');

/**
 * Shared rate-limit state of these tests, kept out of the user's cache.
 */
const cacheDirectory = path.join(tmpdir(), `docsdown-cli-cache-${process.pid}`);

const ListOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    archives: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        scope: Schema.Literals(['local', 'global', 'custom']),
        path: Schema.String,
        contentPath: Schema.String,
        source: Schema.String,
        provider: Schema.Literals(['website', 'github']),
        lastSyncedAt: Schema.NullOr(Schema.String),
        status: Schema.Literals(['success', 'partial', 'missing-manifest', 'invalid-manifest']),
        pagesDownloaded: Schema.NullOr(Schema.Finite),
        failures: Schema.NullOr(Schema.Finite),
      }),
    ),
    invalid: Schema.Array(Schema.Unknown),
  }),
);

const runCli = (...args: Array<string>) =>
  execute(process.execPath, [cliPath, ...args], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, XDG_CACHE_HOME: cacheDirectory, GITHUB_TOKEN: '' },
    timeout: 15_000,
  });

const runCliIsolated = (cwd: string, home: string, ...args: Array<string>) =>
  execute(process.execPath, [cliPath, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CACHE_HOME: cacheDirectory,
      GITHUB_TOKEN: '',
    },
    timeout: 15_000,
  });

const fixture = async () => {
  const outputDirectory = await mkdtemp(path.join(tmpdir(), 'docsdown-cli-test-'));
  temporaryDirectories.push(outputDirectory);
  let revision = 1;
  const server = createServer((request, response) => {
    if (request.url === '/docs.md') {
      response.writeHead(200, { 'content-type': 'text/markdown' });
      response.end(`# Documentation ${revision}\n\n[Guide](/docs/guide)\n`);
      return;
    }

    if (request.url === '/docs/guide.md') {
      response.writeHead(200, { 'content-type': 'text/markdown' });
      response.end('# Guide\n');
      return;
    }

    response.writeHead(404).end('missing');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing CLI fixture address');
  }

  return {
    url: `http://127.0.0.1:${address.port}/docs`,
    outputDirectory,
    changeContent: () => {
      revision = 2;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
};

/**
 * Serves a page with one image. The first request for the image goes to `onFirstImage`, later ones
 * succeed.
 */
const imageSite = async (onFirstImage: (response: ServerResponse) => void) => {
  const requests: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === '/docs.md') {
      response.writeHead(200, { 'content-type': 'text/markdown' });
      response.end('# Docs\n\n![Logo](/logo.png)\n');
      return;
    }

    if (request.url !== '/logo.png') {
      response.writeHead(404).end('missing');
      return;
    }

    if (requests.filter((url) => url === '/logo.png').length === 1) {
      onFirstImage(response);
      return;
    }

    response.writeHead(200, { 'content-type': 'image/png' }).end('png');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const outputDirectory = await mkdtemp(path.join(tmpdir(), 'docsdown-cli-resume-'));
  temporaryDirectories.push(outputDirectory);
  return {
    url: `http://127.0.0.1:${Object(server.address()).port}/docs`,
    requests,
    outputDirectory,
    close: async () => {
      server.closeAllConnections();
      await promisify(server.close.bind(server))();
    },
  };
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

afterAll(() => rm(cacheDirectory, { recursive: true, force: true }));

describe('CLI migration compatibility', () => {
  it(
    'downloads and updates with omitted boolean flags and default numeric options',
    { timeout: 20_000 },
    async () => {
      const server = await fixture();
      try {
        const initial = await runCli(server.url, '-o', server.outputDirectory);
        expect(initial.stdout).toContain('Saved 2 page(s)');
        const config = await readJson(
          JsonObject,
          path.join(server.outputDirectory, 'docsdown.json'),
        );
        expect(config.options).toMatchObject({
          concurrency: 2,
          maxMediaBytes: 100 * 1024 * 1024,
          singlePage: false,
          keepStale: false,
          verbose: false,
          githubPaths: [],
        });
        expect(config.options).not.toHaveProperty('maxPages');

        server.changeContent();
        const updated = await runCli('update', '--output', server.outputDirectory);
        expect(updated.stdout).toContain('Updated 1 of 1 configured archive(s).');
        expect(
          await readFile(path.join(server.outputDirectory, 'content', 'docs.md'), 'utf8'),
        ).toContain('# Documentation 2');
      } finally {
        await server.close();
      }
    },
  );

  it(
    'honors explicit booleans, integer options, and provider selection',
    { timeout: 20_000 },
    async () => {
      const server = await fixture();
      try {
        const downloaded = await runCli(
          server.url,
          '--output',
          server.outputDirectory,
          '--single-page',
          '--keep-stale',
          '--verbose',
          '--concurrency',
          '1',
          '--max-pages',
          '3',
          '--max-media-mb',
          '1',
          '--provider',
          'website',
        );
        expect(downloaded.stdout).toContain('Saved 1 page(s)');
        const config = await readJson(
          JsonObject,
          path.join(server.outputDirectory, 'docsdown.json'),
        );
        expect(config.provider).toBe('website');
        expect(config.options).toMatchObject({
          concurrency: 1,
          maxPages: 3,
          maxMediaBytes: 1024 * 1024,
          singlePage: true,
          keepStale: true,
          verbose: true,
        });
      } finally {
        await server.close();
      }
    },
  );

  it(
    'paces separate processes together and shares their rate limit',
    { timeout: 20_000 },
    async () => {
      const starts: Array<number> = [];
      let isThrottled = false;
      const server = createServer((_request, response) => {
        starts.push(performance.now());
        if (starts.length === 3) {
          isThrottled = true;
          response.writeHead(429, { 'retry-after': '3600' }).end('slow down');
          return;
        }

        response.writeHead(404).end('missing');
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Missing CLI fixture address');
      }

      const root = await mkdtemp(path.join(tmpdir(), 'docsdown-cli-shared-'));
      temporaryDirectories.push(root);
      try {
        const results = await Promise.allSettled(
          ['first', 'second'].map((name) =>
            runCli(
              `http://127.0.0.1:${address.port}/docs`,
              '--output',
              path.join(root, name),
              '--requests-per-second',
              '2',
            ),
          ),
        );
        expect(isThrottled).toBe(true);
        // Neither process sends anything after the third request was throttled.
        expect(starts).toHaveLength(3);
        // Starts are 500 ms apart; arrival times may deviate a little.
        const gaps = starts.slice(1).map((start, index) => start - Number(starts[index]));
        expect(Math.min(...gaps)).toBeGreaterThan(350);
        for (const result of results) {
          expect(result).toMatchObject({ status: 'rejected', reason: { code: 1 } });
        }

        const manifests = await Promise.all(
          ['first', 'second'].map((name) =>
            readJson(JsonObject, path.join(root, name, 'manifest.json')),
          ),
        );
        for (const manifest of manifests) {
          expect(manifest).toMatchObject({ status: 'partial', failures: [] });
        }
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );

  it('rejects missing destinations and invalid request limits', { timeout: 20_000 }, async () => {
    const server = await fixture();
    try {
      await expect(runCli(server.url)).rejects.toMatchObject({ code: 1 });
      await expect(runCli('update')).rejects.toMatchObject({ code: 1 });
      await expect(runCli(server.url, '--local', '--global')).rejects.toMatchObject({ code: 1 });
      await expect(
        runCli(server.url, '--output', server.outputDirectory, '--name', 'bad'),
      ).rejects.toMatchObject({ code: 1 });
      await expect(
        runCli(server.url, '--output', server.outputDirectory, '--concurrency', '0'),
      ).rejects.toMatchObject({
        code: 1,
      });
      await expect(
        readFile(path.join(server.outputDirectory, 'docsdown.json'), 'utf8'),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await server.close();
    }
  });

  it(
    'downloads, updates, and lists archives across --local and --global',
    { timeout: 20_000 },
    async () => {
      const server = await fixture();
      const workspace = await mkdtemp(path.join(tmpdir(), 'docsdown-cli-local-'));
      const home = await mkdtemp(path.join(tmpdir(), 'docsdown-cli-home-'));
      temporaryDirectories.push(workspace, home);
      try {
        const localDownload = await runCliIsolated(workspace, home, server.url, '--local');
        expect(localDownload.stdout).toContain('Saved 2 page(s)');

        const globalDownload = await runCliIsolated(
          workspace,
          home,
          server.url,
          '--global',
          '--name',
          'demo-docs',
        );
        expect(globalDownload.stdout).toContain('Saved 2 page(s)');
        expect(globalDownload.stdout).toContain(path.join(home, '.docsdown', 'demo-docs'));

        server.changeContent();
        const localUpdate = await runCliIsolated(workspace, home, 'update', '--local');
        expect(localUpdate.stdout).toContain('Updated 1 of 1 configured archive(s).');

        const globalUpdate = await runCliIsolated(workspace, home, 'update', '--global');
        expect(globalUpdate.stdout).toContain('Updated 1 of 1 configured archive(s).');

        const listedJson = await runCliIsolated(workspace, home, 'list', '--json');
        const payload = Schema.decodeSync(ListOutputSchema)(listedJson.stdout);
        expect(payload.schemaVersion).toBe(1);
        expect(payload.invalid).toEqual([]);
        expect(payload.archives).toHaveLength(2);
        expect(payload.archives[0]).toMatchObject({
          scope: 'local',
          source: server.url,
          provider: 'website',
          status: 'success',
          pagesDownloaded: 2,
          failures: 0,
        });
        expect(payload.archives[0]?.lastSyncedAt).toEqual(expect.any(String));
        expect(payload.archives[1]).toMatchObject({
          scope: 'global',
          name: 'demo-docs',
          path: path.join(home, '.docsdown', 'demo-docs'),
          contentPath: path.join(home, '.docsdown', 'demo-docs', 'content'),
          status: 'success',
          pagesDownloaded: 2,
        });

        const listedText = await runCliIsolated(workspace, home, 'list', '--global');
        expect(listedText.stdout).toContain('[global] demo-docs');
        expect(listedText.stdout).toContain('Last synced:');

        const rootHelp = await runCli('--help');
        expect(rootHelp.stdout).toContain('Choose one of --local, --global, or --output');

        const listHelp = await runCli('list', '--help');
        expect(listHelp.stdout).toContain('--output cannot be combined with --local or --global');
      } finally {
        await server.close();
      }
    },
  );

  it(
    'prevents concurrent processes from writing different sources into the same collection folder',
    { timeout: 20_000 },
    async () => {
      const workspace = await mkdtemp(path.join(tmpdir(), 'docsdown-cli-race-cwd-'));
      const home = await mkdtemp(path.join(tmpdir(), 'docsdown-cli-race-home-'));
      temporaryDirectories.push(workspace, home);

      const alphaStarted = Promise.withResolvers<void>();
      const releaseAlpha = Promise.withResolvers<void>();
      const server = createServer((request, response) => {
        if (request.url === '/alpha.md') {
          alphaStarted.resolve();
          void releaseAlpha.promise.then(() => {
            response.writeHead(200, { 'content-type': 'text/markdown' });
            return response.end('# Alpha\n');
          });
          return;
        }

        if (request.url === '/beta.md') {
          response.writeHead(200, { 'content-type': 'text/markdown' });
          response.end('# Beta\n');
          return;
        }

        response.writeHead(404).end('missing');
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Missing race fixture address');
      }

      try {
        const firstRun = runCliIsolated(
          workspace,
          home,
          `http://127.0.0.1:${address.port}/alpha`,
          '--global',
          '--name',
          'shared-race',
          '--single-page',
        );
        await alphaStarted.promise;

        await expect(
          runCliIsolated(
            workspace,
            home,
            `http://127.0.0.1:${address.port}/beta`,
            '--global',
            '--name',
            'shared-race',
            '--single-page',
          ),
        ).rejects.toMatchObject({ code: 1 });

        releaseAlpha.resolve();
        const winner = await firstRun;
        expect(winner.stdout).toContain('Saved 1 page(s)');

        // Concurrent `docsdown update --global` also honors the exact same archive lock.
        const secondAlphaStarted = Promise.withResolvers<void>();
        const releaseSecondAlpha = Promise.withResolvers<void>();
        server.removeAllListeners('request');
        server.on('request', (request, response) => {
          if (request.url === '/alpha.md') {
            secondAlphaStarted.resolve();
            void releaseSecondAlpha.promise.then(() => {
              response.writeHead(200, { 'content-type': 'text/markdown' });
              return response.end('# Alpha refreshed\n');
            });
            return;
          }

          response.writeHead(404).end('missing');
        });

        try {
          const directRefresh = runCliIsolated(
            workspace,
            home,
            `http://127.0.0.1:${address.port}/alpha`,
            '--global',
            '--name',
            'shared-race',
            '--single-page',
          );
          await secondAlphaStarted.promise;

          const archiveDir = path.join(home, '.docsdown', 'shared-race');
          await expect(runCliIsolated(workspace, home, 'update', '--global')).rejects.toMatchObject(
            { code: 1 },
          );
          await expect(
            runCliIsolated(workspace, home, 'update', '--output', archiveDir),
          ).rejects.toMatchObject({ code: 1 });
          await expect(
            runCliIsolated(
              workspace,
              home,
              `http://127.0.0.1:${address.port}/alpha`,
              '--output',
              archiveDir,
              '--single-page',
            ),
          ).rejects.toMatchObject({ code: 1 });

          releaseSecondAlpha.resolve();
          const refreshed = await directRefresh;
          expect(refreshed.stdout).toContain('Saved 1 page(s)');
        } finally {
          releaseSecondAlpha.resolve();
        }

        const archiveDir = path.join(home, '.docsdown', 'shared-race');
        const config = await readJson(JsonObject, path.join(archiveDir, 'docsdown.json'));
        expect(config.source).toBe(`http://127.0.0.1:${address.port}/alpha`);
        await expect(
          readFile(path.join(archiveDir, 'content', 'alpha.md'), 'utf8'),
        ).resolves.toContain('# Alpha refreshed');
        await expect(
          readFile(path.join(archiveDir, 'content', 'beta.md'), 'utf8'),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        releaseAlpha.resolve();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );
});

describe('docsdown resume', () => {
  // Windows ends a child process at once instead of delivering SIGINT to it.
  it.skipIf(process.platform === 'win32')(
    'continues after Ctrl+C without fetching saved pages again',
    { timeout: 20_000 },
    async () => {
      const imageRequested = Promise.withResolvers<void>();
      const site = await imageSite(() => imageRequested.resolve());
      try {
        const running = runCli(site.url, '--output', site.outputDirectory);
        // The page is reported as downloaded once its file is saved.
        const pageSaved = new Promise<void>((resolve) => {
          running.child.stdout?.on('data', (chunk) => {
            if (String(chunk).includes('Downloaded ')) {
              resolve();
            }
          });
        });
        await Promise.all([imageRequested.promise, pageSaved]);
        running.child.kill('SIGINT');
        await expect(running).rejects.toMatchObject({
          stdout: expect.stringContaining('Interrupted. Resume with docsdown resume --output '),
        });

        const resumed = await runCli('resume', '--output', site.outputDirectory);
        expect(resumed.stdout).toContain(
          'Saved 1 page(s), 0 discovery index(es), and 1 media file(s)',
        );
        expect(site.requests.filter((url) => url === '/docs.md')).toHaveLength(1);

        await expect(runCli('resume', '--output', site.outputDirectory)).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('no unfinished website download'),
        });
      } finally {
        await site.close();
      }
    },
  );

  it(
    'exits with an error and the resume command after a deferral',
    { timeout: 20_000 },
    async () => {
      const site = await imageSite((response) => {
        response.writeHead(429, { 'retry-after': '1' }).end();
      });
      try {
        await expect(
          runCli(site.url, '--output', site.outputDirectory, '--max-rate-limit-wait', '0'),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining('Wait budget exceeded  1 pages saved'),
          stderr: expect.stringContaining('Resume with docsdown resume --output '),
        });
        const listed = await runCli('list', '--output', site.outputDirectory, '--json');
        expect(listed.stdout).toContain('"resumable": true');
      } finally {
        await site.close();
      }
    },
  );
});
