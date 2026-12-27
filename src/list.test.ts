import { NodeServices } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { archiveConfigFilename, makeArchiveConfig, writeArchiveConfig } from './config.ts';
import { JsonObject } from './json.fixture.ts';
import { encodeArchiveListJson, formatArchiveList, listDocumentationArchives } from './list.ts';

const temporaryDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  effect.pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

const makeTempDir = async (prefix: string): Promise<string> => {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
};

const writeConfig = (archiveDir: string, url: string, provider: 'website' | 'github') =>
  run(
    writeArchiveConfig(
      archiveDir,
      makeArchiveConfig(
        {
          url,
          outputDirectory: archiveDir,
          concurrency: 2,
          maxMediaBytes: 1024,
          singlePage: false,
          keepStale: false,
          verbose: false,
          provider,
        },
        provider,
      ),
    ),
  );

describe('archive listing and formatting', () => {
  it('returns an empty summary and readable message when no archives exist', async () => {
    const missing = path.join(await makeTempDir('docsdown-list-empty-'), 'absent');
    const summary = await run(
      listDocumentationArchives([{ scope: 'local', rootDirectory: missing }]),
    );
    expect(summary).toEqual({ schemaVersion: 1, archives: [], invalid: [] });
    expect(formatArchiveList(summary)).toBe('No documentation archives found.');

    const encoded = await run(encodeArchiveListJson(summary));
    expect(encoded.endsWith('\n')).toBe(false);
    expect(Schema.decodeSync(Schema.fromJsonString(JsonObject))(encoded)).toEqual(summary);
  });

  it('reports work left over by a rate limit', async () => {
    const root = await makeTempDir('docsdown-list-rate-limit-');
    const rateLimit = {
      throttledResponses: 4,
      cooldownMs: 210_000,
      pending: 17,
      earliestRetryAt: '2026-12-27T12:00:00.000Z',
      resumable: true,
    };
    const manifest = {
      status: 'partial',
      downloadedAt: '2026-12-27T11:00:00.000Z',
      pagesDownloaded: 96,
      mediaDownloaded: 0,
      truncated: false,
      failures: [],
      rateLimit,
    };
    await writeConfig(root, 'https://example.com/docs', 'website');
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifest));
    const summary = await run(
      listDocumentationArchives([{ scope: 'custom', rootDirectory: root }]),
    );
    expect(summary.archives[0]?.rateLimit).toEqual(rateLimit);
    expect(formatArchiveList(summary)).toContain('17 pending after a rate limit');

    await writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({ ...manifest, status: 'success', rateLimit: { ...rateLimit, pending: 0 } }),
    );
    const recovered = await run(
      listDocumentationArchives([{ scope: 'custom', rootDirectory: root }]),
    );
    expect(formatArchiveList(recovered)).not.toContain('pending');
  });

  it('distinguishes missing, corrupt, redirected, and cleanup-failure manifests across scopes', async () => {
    const root = await makeTempDir('docsdown-list-multi-');
    const outside = await makeTempDir('docsdown-list-outside-');
    const localRoot = path.join(root, '.docs');
    const globalRoot = path.join(root, '.docsdown');
    const customRoot = path.join(root, 'custom');

    const localAlpha = path.join(localRoot, 'alpha');
    const localBeta = path.join(localRoot, 'beta');
    const localDuplicateA = path.join(localRoot, 'group-a', 'shared');
    const localDuplicateB = path.join(localRoot, 'group-b', 'shared');
    const localBroken = path.join(localRoot, 'broken');
    const globalArchive = path.join(globalRoot, 'p-map');
    const globalRedirected = path.join(globalRoot, 'redirected');
    const globalDanglingManifest = path.join(globalRoot, 'dangling-manifest');
    const globalDirManifest = path.join(globalRoot, 'dir-manifest');
    const customArchive = path.join(customRoot, 'legacy-manifest');
    const customCleanupOnly = path.join(customRoot, 'cleanup-partial');
    await Promise.all(
      [
        localAlpha,
        localBeta,
        localDuplicateA,
        localDuplicateB,
        localBroken,
        globalArchive,
        globalRedirected,
        globalDanglingManifest,
        globalDirManifest,
        customArchive,
        customCleanupOnly,
      ].map((dir) => mkdir(dir, { recursive: true })),
    );

    await writeConfig(localAlpha, 'https://alpha.example/docs', 'website');
    await writeFile(
      path.join(localAlpha, 'manifest.json'),
      JSON.stringify({
        status: 'success',
        downloadedAt: '2026-12-05T10:00:00.000Z',
        pagesDownloaded: 12,
        indexesDownloaded: 2,
        mediaDownloaded: 3,
        truncated: false,
        failures: [],
      }),
    );

    // Missing manifest.
    await writeConfig(localBeta, 'https://beta.example/docs', 'website');

    // Duplicate basenames in the same scope exercise path tie-breaking.
    await writeConfig(localDuplicateA, 'https://dup-a.example/docs', 'website');
    await writeConfig(localDuplicateB, 'https://dup-b.example/docs', 'website');

    // Corrupt config reported in `invalid`.
    await writeFile(path.join(localBroken, archiveConfigFilename), '{broken');

    // Global archive with corrupt manifest.
    await writeConfig(globalArchive, 'https://github.com/sindresorhus/p-map', 'github');
    await writeFile(path.join(globalArchive, 'manifest.json'), '{not-json');

    // Global archive with manifest symlink pointing outside archive boundary.
    await writeConfig(globalRedirected, 'https://redirected.example/docs', 'website');
    await writeFile(path.join(outside, 'manifest.json'), '{}');
    await symlink(
      path.join(outside, 'manifest.json'),
      path.join(globalRedirected, 'manifest.json'),
    );

    // Dangling manifest symlink and non-file manifest directory must not abort listing healthy siblings.
    await writeConfig(globalDanglingManifest, 'https://dangling.example/docs', 'website');
    await symlink(
      path.join(outside, 'missing-manifest.json'),
      path.join(globalDanglingManifest, 'manifest.json'),
    );
    await writeConfig(globalDirManifest, 'https://dir-manifest.example/docs', 'website');
    await mkdir(path.join(globalDirManifest, 'manifest.json'));

    // Custom archive with legacy manifest (no indexesDownloaded), partial, truncated, with failures.
    await writeConfig(customArchive, 'https://legacy.example/docs', 'website');
    await writeFile(
      path.join(customArchive, 'manifest.json'),
      JSON.stringify({
        status: 'partial',
        downloadedAt: '2026-12-04T08:30:00.000Z',
        pagesDownloaded: 5,
        mediaDownloaded: 1,
        truncated: true,
        failures: [{ url: 'https://legacy.example/docs/fail', message: 'HTTP 500' }],
      }),
    );

    // Custom archive whose partial status came solely from stale-file cleanup failures.
    await writeConfig(customCleanupOnly, 'https://cleanup.example/docs', 'website');
    await writeFile(
      path.join(customCleanupOnly, 'manifest.json'),
      JSON.stringify({
        status: 'partial',
        downloadedAt: '2026-12-04T09:00:00.000Z',
        pagesDownloaded: 4,
        indexesDownloaded: 0,
        mediaDownloaded: 0,
        truncated: false,
        failures: [],
        cleanup: {
          failures: [{ path: 'content/old.md', message: 'EACCES' }],
        },
      }),
    );

    // Pass targets out of order to verify deterministic scope sorting.
    const summary = await run(
      listDocumentationArchives([
        { scope: 'custom', rootDirectory: customRoot },
        { scope: 'global', rootDirectory: globalRoot },
        { scope: 'local', rootDirectory: localRoot },
      ]),
    );
    expect(
      summary.archives.map(
        (entry) => `${entry.scope}:${entry.name}:${path.basename(path.dirname(entry.path))}`,
      ),
    ).toEqual([
      'local:alpha:.docs',
      'local:beta:.docs',
      'local:shared:group-a',
      'local:shared:group-b',
      'global:dangling-manifest:.docsdown',
      'global:dir-manifest:.docsdown',
      'global:p-map:.docsdown',
      'global:redirected:.docsdown',
      'custom:cleanup-partial:custom',
      'custom:legacy-manifest:custom',
    ]);

    expect(summary.archives[0]).toEqual({
      name: 'alpha',
      scope: 'local',
      path: localAlpha,
      contentPath: path.join(localAlpha, 'content'),
      configPath: path.join(localAlpha, archiveConfigFilename),
      manifestPath: path.join(localAlpha, 'manifest.json'),
      source: 'https://alpha.example/docs',
      provider: 'website',
      lastSyncedAt: '2026-12-05T10:00:00.000Z',
      status: 'success',
      pagesDownloaded: 12,
      indexesDownloaded: 2,
      mediaDownloaded: 3,
      truncated: false,
      failures: 0,
    });

    expect(summary.archives[1]).toMatchObject({
      name: 'beta',
      status: 'missing-manifest',
      lastSyncedAt: null,
      pagesDownloaded: null,
      indexesDownloaded: null,
      mediaDownloaded: null,
      truncated: null,
      failures: null,
    });

    expect(summary.archives[4]).toMatchObject({
      name: 'dangling-manifest',
      scope: 'global',
      status: 'invalid-manifest',
      lastSyncedAt: null,
    });

    expect(summary.archives[5]).toMatchObject({
      name: 'dir-manifest',
      scope: 'global',
      status: 'invalid-manifest',
      lastSyncedAt: null,
    });

    expect(summary.archives[6]).toMatchObject({
      name: 'p-map',
      scope: 'global',
      provider: 'github',
      status: 'invalid-manifest',
      lastSyncedAt: null,
    });

    expect(summary.archives[7]).toMatchObject({
      name: 'redirected',
      scope: 'global',
      status: 'invalid-manifest',
      lastSyncedAt: null,
    });

    expect(summary.archives[8]).toMatchObject({
      name: 'cleanup-partial',
      scope: 'custom',
      status: 'partial',
      truncated: false,
      failures: 1,
    });

    expect(summary.archives[9]).toMatchObject({
      name: 'legacy-manifest',
      scope: 'custom',
      status: 'partial',
      pagesDownloaded: 5,
      indexesDownloaded: 0,
      mediaDownloaded: 1,
      truncated: true,
      failures: 1,
    });

    expect(summary.invalid).toHaveLength(1);
    expect(summary.invalid[0]).toMatchObject({
      scope: 'local',
      configPath: path.join(localBroken, archiveConfigFilename),
    });

    const formatted = formatArchiveList(summary);
    expect(formatted).toContain('[local] alpha');
    expect(formatted).toContain(`Content: ${path.join(localAlpha, 'content')}`);
    expect(formatted).toContain(
      '2026-12-05T10:00:00.000Z (success, 12 page(s), 2 index(es), 3 media)',
    );
    expect(formatted).toContain('Last synced: unknown (manifest missing)');
    expect(formatted).toContain('Last synced: unknown (manifest invalid or unreadable)');
    expect(formatted).toContain(
      'partial, 5 page(s), 0 index(es), 1 media, truncated, 1 failure(s)',
    );
    expect(formatted).toContain('Invalid configurations:');
    expect(formatted).toContain(path.join(localBroken, archiveConfigFilename));

    const validOnly = formatArchiveList({ ...summary, invalid: [] });
    expect(validOnly).not.toContain('Invalid configurations:');
  });

  it('escapes newlines and terminal control characters in human output while preserving JSON', async () => {
    const summary = {
      schemaVersion: 1 as const,
      archives: [
        {
          name: 'escape-test',
          scope: 'local' as const,
          path: '/tmp/.docs/escape-test',
          contentPath: '/tmp/.docs/escape-test/content',
          configPath: '/tmp/.docs/escape-test/docsdown.json',
          manifestPath: '/tmp/.docs/escape-test/manifest.json',
          source: 'https://example.com/docs\nFake: line\r\t\u001b[31mred',
          provider: 'website' as const,
          lastSyncedAt: '2026-12-05T10:00:00.000Z\nInjected',
          status: 'success' as const,
          pagesDownloaded: 1,
          indexesDownloaded: 0,
          mediaDownloaded: 0,
          truncated: false,
          failures: 0,
        },
      ],
      invalid: [
        {
          scope: 'local' as const,
          configPath: '/tmp/.docs/bad/docsdown.json',
          message: 'bad\nline\u001b[0m',
        },
      ],
    };
    const formatted = formatArchiveList(summary);
    const lines = formatted.split('\n');
    expect(lines).toHaveLength(8);
    expect(lines[3]).toBe(
      String.raw`  Source: https://example.com/docs\nFake: line\r\t\x1b[31mred (website)`,
    );
    expect(lines[4]).toBe(
      String.raw`  Last synced: 2026-12-05T10:00:00.000Z\nInjected (success, 1 page(s), 0 index(es), 0 media)`,
    );
    expect(lines[7]).toBe(String.raw`  [local] /tmp/.docs/bad/docsdown.json: bad\nline\x1b[0m`);
    expect(formatted).not.toContain('\u001b');

    const encoded = await run(encodeArchiveListJson(summary));
    expect(Schema.decodeSync(Schema.fromJsonString(JsonObject))(encoded)).toEqual(summary);
  });
});
