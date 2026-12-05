import { NodeServices } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { createHash } from 'node:crypto';
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import type { ManifestRun } from './manifest.ts';

import { ARCHIVE_LOCK_FILENAME } from './archive-lock.ts';
import { readJson } from './json.fixture.ts';
import { describeArchiveFile, finalizeManifest } from './manifest.ts';

/**
 * A file record in `manifest.json`: its `path`, plus every other field kept as written.
 */
const ManifestFileRecord = Schema.StructWithRest(Schema.Struct({ path: Schema.String }), [
  Schema.Record(Schema.String, Schema.Json),
]);

/**
 * The ownership fields of `manifest.json` these tests read.
 */
const ManifestOwnership = Schema.Struct({
  files: Schema.Array(ManifestFileRecord),
  ownedFiles: Schema.Array(ManifestFileRecord),
});

const temporaryDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const makeRun = (overrides: Partial<ManifestRun> = {}): ManifestRun => ({
  provider: 'website',
  source: 'https://example.com/docs',
  scopePath: '/docs',
  scopePaths: ['/docs'],
  pagesDownloaded: 1,
  mediaDownloaded: 0,
  indexesDownloaded: 0,
  pages: [{ url: 'https://example.com/docs', title: 'Docs' }],
  strategies: { 'markdown-suffix': 1 },
  failures: [],
  files: [],
  truncated: false,
  cleanupEnabled: true,
  ...overrides,
});

const finalize = (rootDirectory: string, run: ManifestRun) =>
  finalizeManifest(rootDirectory, run).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

describe('archive manifests', () => {
  it('describes text and binary files with portable ownership metadata', () => {
    const text = describeArchiveFile('/archive', '/archive/docs.md', {
      kind: 'page',
      url: 'https://example.com/docs',
      content: '€',
    });
    const binary = describeArchiveFile('/archive', '/archive/media/logo.png', {
      kind: 'media',
      url: 'https://example.com/logo.png',
      content: new Uint8Array([1, 2]),
    });

    expect(text).toMatchObject({ path: 'docs.md', bytes: 3, kind: 'page' });
    expect(binary).toMatchObject({ path: 'media/logo.png', bytes: 2, kind: 'media' });
  });

  it('ignores malformed, unsafe, and incomplete previous ownership records', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(root);
    const valid = describeArchiveFile(root, path.join(root, 'missing.md'), {
      kind: 'page',
      url: 'https://example.com/missing',
      content: 'old',
    });
    const invalidRecords = [
      null,
      {},
      { ...valid, path: '' },
      { ...valid, path: String.raw`bad\path.md` },
      { ...valid, path: '/absolute.md' },
      { ...valid, path: 'a/../normalized.md' },
      { ...valid, path: '.' },
      { ...valid, path: '..' },
      { ...valid, path: '../outside.md' },
      { ...valid, path: 'manifest.json' },
      { ...valid, path: 'docsdown.json' },
      { ...valid, path: '.docsdown.json' },
      { ...valid, kind: 'other' },
      { ...valid, url: 42 },
      { ...valid, sha256: 42 },
      { ...valid, sha256: 'bad' },
      { ...valid, bytes: '3' },
    ];
    await writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({ files: [...invalidRecords, valid] }),
    );

    const result = await finalize(root, makeRun());
    expect(result.removed).toEqual(['missing.md']);
    expect(result.status).toBe('success');
  });

  it('handles invalid and schema-less prior manifests without authorizing cleanup', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(root);
    await writeFile(path.join(root, 'manifest.json'), '{invalid');
    await finalize(root, makeRun());
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify({ unrelated: [] }));

    const result = await finalize(root, makeRun());
    expect(result.removed).toEqual([]);
    expect(result.status).toBe('success');
  });

  it('falls back to legacy files only when ownedFiles is not an array', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(root);
    const stalePath = path.join(root, 'legacy.md');
    await writeFile(stalePath, 'legacy');
    const stale = describeArchiveFile(root, stalePath, {
      kind: 'page',
      url: 'https://example.com/legacy',
      content: 'legacy',
    });
    await writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({ ownedFiles: 'invalid', files: [{ ...stale, ignored: true }] }),
    );
    const legacyResult = await finalize(root, makeRun());
    expect(legacyResult.removed).toEqual(['legacy.md']);

    await writeFile(stalePath, 'legacy');
    await writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({ ownedFiles: [], files: [stale] }),
    );
    const currentResult = await finalize(root, makeRun());
    expect(currentResult.removed).toEqual([]);
    await expect(access(stalePath)).resolves.toBeUndefined();
  });

  it('keeps stale ownership when cleanup is disabled and normalizes current files', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(root);
    const stalePath = path.join(root, 'stale.md');
    await writeFile(stalePath, 'stale');
    const stale = describeArchiveFile(root, stalePath, {
      kind: 'page',
      url: 'https://example.com/stale',
      content: 'stale',
    });
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify({ ownedFiles: [stale] }));
    const first = describeArchiveFile(root, path.join(root, 'same.md'), {
      kind: 'page',
      url: 'https://example.com/first',
      content: 'first',
    });
    const newest = describeArchiveFile(root, path.join(root, 'same.md'), {
      kind: 'page',
      url: 'https://example.com/new',
      content: 'new',
    });
    const unsafe = { ...newest, path: '../outside.md' };
    const result = await finalize(
      root,
      makeRun({ cleanupEnabled: false, files: [first, unsafe, newest], pages: [] }),
    );
    expect(result.removed).toEqual([]);
    await expect(access(stalePath)).resolves.toBeUndefined();
    const manifest = await readJson(ManifestOwnership, path.join(root, 'manifest.json'));
    expect(manifest.files).toEqual([newest]);
    expect(manifest.ownedFiles.map((file) => file.path)).toEqual(['same.md', 'stale.md']);
  });

  it('records cleanup filesystem failures and retains their ownership', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(root);
    const directoryPath = path.join(root, 'not-a-file.md');
    await mkdir(directoryPath);
    const stale = describeArchiveFile(root, directoryPath, {
      kind: 'page',
      url: 'https://example.com/old',
      content: 'expected file',
    });
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify({ ownedFiles: [stale] }));

    const result = await finalize(root, makeRun());
    expect(result.status).toBe('partial');
    expect(result.cleanupFailures).toHaveLength(1);
    const manifest = await readJson(ManifestOwnership, path.join(root, 'manifest.json'));
    expect(manifest.ownedFiles).toEqual([stale]);
  });

  it('never follows a stale-file parent symlink outside the archive during cleanup', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(parent);
    const root = path.join(parent, 'archive');
    const outside = path.join(parent, 'outside');
    await mkdir(root);
    await mkdir(outside);
    const outsideFile = path.join(outside, 'stale.md');
    await writeFile(outsideFile, 'stale');
    await symlink(outside, path.join(root, 'escaped'), 'junction');
    const stale = describeArchiveFile(root, path.join(root, 'escaped', 'stale.md'), {
      kind: 'page',
      url: 'https://example.com/stale',
      content: 'stale',
    });
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify({ ownedFiles: [stale] }));

    const result = await finalize(root, makeRun());
    expect(result.removed).toEqual([]);
    expect(result.cleanupFailures).toEqual([
      expect.objectContaining({
        path: 'escaped/stale.md',
        message: expect.stringContaining('output root'),
      }),
    ]);
    await expect(readFile(outsideFile, 'utf8')).resolves.toBe('stale');
  });

  it('does not write manifest metadata through a hard link to a file outside the archive', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(parent);
    const root = path.join(parent, 'archive');
    const outside = path.join(parent, 'outside');
    await mkdir(root);
    await mkdir(outside);
    const outsideManifest = path.join(outside, 'manifest.json');
    await writeFile(outsideManifest, 'outside sentinel');
    await link(outsideManifest, path.join(root, 'manifest.json'));

    await expect(finalize(root, makeRun())).resolves.toMatchObject({ status: 'success' });
    await expect(readFile(outsideManifest, 'utf8')).resolves.toBe('outside sentinel');
  });

  it('preserves stale files whose contents changed locally', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(root);
    const pagePath = path.join(root, 'docs.md');
    const original = '# Original\n';
    await writeFile(pagePath, original);

    await finalize(
      root,
      makeRun({
        files: [
          describeArchiveFile(root, pagePath, {
            kind: 'page',
            url: 'https://example.com/docs',
            content: original,
          }),
        ],
      }),
    );
    await writeFile(pagePath, '# Edited locally\n');

    const result = await finalize(root, makeRun({ pagesDownloaded: 0, pages: [], files: [] }));
    expect(result.status).toBe('success');
    expect(result.preserved).toEqual(['docs.md']);
    await expect(access(pagePath)).resolves.toBeUndefined();
  });

  it('does not clean stale files after a partial crawl', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-test-'));
    temporaryDirectories.push(root);
    const pagePath = path.join(root, 'old.md');
    const original = '# Old\n';
    await writeFile(pagePath, original);

    await finalize(
      root,
      makeRun({
        files: [
          describeArchiveFile(root, pagePath, {
            kind: 'page',
            url: 'https://example.com/docs/old',
            content: original,
          }),
        ],
      }),
    );
    const result = await finalize(
      root,
      makeRun({
        pagesDownloaded: 0,
        pages: [],
        files: [],
        failures: [{ url: 'https://example.com/docs', message: 'HTTP 503' }],
      }),
    );
    expect(result.status).toBe('partial');
    expect(result.removed).toEqual([]);
    await expect(access(pagePath)).resolves.toBeUndefined();
    const manifest = await readJson(ManifestOwnership, path.join(root, 'manifest.json'));
    expect(manifest.ownedFiles.map((file) => file.path)).toEqual(['old.md']);
  });

  it('never removes the active lock file even if a previous manifest names it with a trailing slash', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-lock-'));
    temporaryDirectories.push(root);
    const lockPath = path.join(root, ARCHIVE_LOCK_FILENAME);
    await writeFile(lockPath, '');
    const emptyDigest = createHash('sha256').update('').digest('hex');
    await writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({
        ownedFiles: [
          {
            path: ARCHIVE_LOCK_FILENAME,
            kind: 'page',
            url: 'https://example.com/lock',
            sha256: emptyDigest,
            bytes: 0,
          },
          {
            path: `${ARCHIVE_LOCK_FILENAME}/`,
            kind: 'page',
            url: 'https://example.com/lock-slash',
            sha256: emptyDigest,
            bytes: 0,
          },
          {
            path: `C:${ARCHIVE_LOCK_FILENAME}`,
            kind: 'page',
            url: 'https://example.com/lock-drive',
            sha256: emptyDigest,
            bytes: 0,
          },
          {
            path: 'content/C:guide.md',
            kind: 'page',
            url: 'https://example.com/nested-drive',
            sha256: emptyDigest,
            bytes: 0,
          },
          {
            path: ARCHIVE_LOCK_FILENAME.toUpperCase(),
            kind: 'page',
            url: 'https://example.com/lock-upper',
            sha256: emptyDigest,
            bytes: 0,
          },
        ],
      }),
    );

    const result = await finalize(root, makeRun({ pagesDownloaded: 0, pages: [], files: [] }));
    expect(result.status).toBe('success');
    expect(result.removed).toEqual([]);
    await expect(access(lockPath)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'records and cleans up valid POSIX filenames containing colons',
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'docsdown-manifest-colon-'));
      temporaryDirectories.push(root);
      const colonPage = path.join(root, 'content', 'guide:v2.md');
      await mkdir(path.dirname(colonPage), { recursive: true });
      await writeFile(colonPage, '# Guide v2\n');
      await finalize(
        root,
        makeRun({
          pagesDownloaded: 1,
          files: [
            describeArchiveFile(root, colonPage, {
              kind: 'page',
              url: 'https://github.com/acme/repo/blob/main/guide:v2.md',
              content: '# Guide v2\n',
            }),
          ],
        }),
      );
      const cleaned = await finalize(root, makeRun({ pagesDownloaded: 0, pages: [], files: [] }));
      expect(cleaned.removed).toEqual(['content/guide:v2.md']);
    },
  );
});
