import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer, Redacted } from 'effect';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import type { DocumentationDownloadOptions } from './providers.ts';

import { ARCHIVE_LOCK_FILENAME } from './archive-lock.ts';
import {
  archiveConfigFilename,
  decodeArchiveConfig,
  discoverArchiveConfigs,
  legacyArchiveConfigFilename,
  makeArchiveConfig,
  readArchiveConfig,
  writeArchiveConfig,
} from './config.ts';

const temporaryDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const options: DocumentationDownloadOptions = {
  url: 'https://github.com/acme/docs',
  outputDirectory: '/archive',
  concurrency: 3,
  maxPages: 40,
  maxMediaBytes: 1024,
  singlePage: false,
  keepStale: true,
  verbose: false,
  provider: 'github',
  githubToken: Redacted.make('must-not-be-stored'),
};

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  effect.pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

describe('archive update configuration', () => {
  it('creates, writes, reads, and discovers token-free configuration', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-config-test-'));
    temporaryDirectories.push(root);
    const archiveRoot = path.join(root, 'github.com', 'acme', 'docs');
    await mkdir(archiveRoot, { recursive: true });
    const config = makeArchiveConfig(options, 'github');
    expect(config.options.githubPaths).toEqual([]);
    await run(writeArchiveConfig(archiveRoot, config));
    const configPath = path.join(archiveRoot, archiveConfigFilename);
    const serialized = await readFile(configPath, 'utf8');
    expect(serialized).not.toContain('must-not-be-stored');
    await expect(run(readArchiveConfig(configPath))).resolves.toEqual(config);
    await expect(run(discoverArchiveConfigs(root))).resolves.toEqual([
      { ok: true, path: configPath, config },
    ]);

    const selected = makeArchiveConfig(
      { ...options, githubPaths: ['docs', 'reference'] },
      'github',
    );
    expect(selected.options.githubPaths).toEqual(['docs', 'reference']);

    const { maxPages: _maxPages, ...unlimitedOptions } = options;
    const unlimited = makeArchiveConfig(unlimitedOptions, 'github');
    expect(unlimited.options).not.toHaveProperty('maxPages');
    expect(unlimited.options).not.toHaveProperty('requestsPerSecond');
    expect(unlimited.options).not.toHaveProperty('maxRateLimitWait');

    const paced = makeArchiveConfig(
      { ...options, requestsPerSecond: 0.5, maxRateLimitWait: 0 },
      'github',
    );
    await run(writeArchiveConfig(archiveRoot, paced));
    await expect(run(readArchiveConfig(configPath))).resolves.toEqual(paced);
  });

  it('reports malformed and schema-invalid configs and tolerates a missing output directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-config-test-'));
    temporaryDirectories.push(root);
    const invalidJson = path.join(root, 'invalid-json', archiveConfigFilename);
    const invalidSchema = path.join(root, 'invalid-schema', archiveConfigFilename);
    const invalidLimit = path.join(root, 'invalid-limit', archiveConfigFilename);
    await mkdir(path.dirname(invalidJson), { recursive: true });
    await mkdir(path.dirname(invalidSchema), { recursive: true });
    await mkdir(path.dirname(invalidLimit), { recursive: true });
    await writeFile(invalidJson, '{invalid');
    await writeFile(invalidSchema, JSON.stringify({ schemaVersion: 2 }));
    const validConfig = makeArchiveConfig(options, 'website');
    await writeFile(
      invalidLimit,
      JSON.stringify({ ...validConfig, options: { ...validConfig.options, concurrency: 0 } }),
    );

    const discovered = await run(discoverArchiveConfigs(root));
    expect(discovered).toHaveLength(3);
    expect(discovered.every((entry) => !entry.ok)).toBe(true);
    expect(discovered.map((entry) => (entry.ok ? '' : entry.message)).join('\n')).toContain(
      'Invalid JSON',
    );
    expect(discovered.map((entry) => (entry.ok ? '' : entry.message)).join('\n')).toContain(
      'Invalid configuration',
    );
    await expect(run(discoverArchiveConfigs(path.join(root, 'missing')))).resolves.toEqual([]);
  });

  it.each([{ requestsPerSecond: 0 }, { maxRateLimitWait: -1 }, { maxRateLimitWait: 1.5 }])(
    'rejects %j in a configuration',
    async (invalid) => {
      const config = makeArchiveConfig(options, 'website');
      const source = JSON.stringify({ ...config, options: { ...config.options, ...invalid } });
      const error = await decodeArchiveConfig(source).pipe(Effect.flip, Effect.runPromise);
      expect(error.message).toContain('Invalid configuration');
    },
  );

  it('skips transient entries that vanish between readDirectory and lstat', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-config-transient-'));
    temporaryDirectories.push(root);
    const archiveRoot = path.join(root, 'docs');
    await mkdir(archiveRoot, { recursive: true });
    const config = makeArchiveConfig(options, 'website');
    await run(writeArchiveConfig(archiveRoot, config));

    const transientLayer = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const base = yield* FileSystem.FileSystem;
        return {
          ...base,
          readDirectory: (directory: string) =>
            base
              .readDirectory(directory)
              .pipe(
                Effect.map((entries) =>
                  path.resolve(directory) === path.resolve(archiveRoot)
                    ? [...entries, '.docsdown-transient.tmp']
                    : entries,
                ),
              ),
        };
      }),
    ).pipe(Layer.provide(NodeServices.layer));
    const discovered = await discoverArchiveConfigs(root).pipe(
      Effect.provide(transientLayer),
      Effect.runPromise,
    );
    expect(discovered).toEqual([
      { ok: true, path: path.join(archiveRoot, archiveConfigFilename), config },
    ]);
  });

  it('skips generated trees of in-progress archives and does not treat a docsdown.json directory as a marker', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-config-markers-'));
    temporaryDirectories.push(root);
    const config = makeArchiveConfig(options, 'website');

    // In-progress initial download holds `.docsdown.lock` before root `docsdown.json` exists.
    const inProgress = path.join(root, 'in-progress');
    await mkdir(path.join(inProgress, 'content'), { recursive: true });
    await writeFile(path.join(inProgress, ARCHIVE_LOCK_FILENAME), '');
    await writeFile(
      path.join(inProgress, 'content', archiveConfigFilename),
      JSON.stringify(config),
    );

    // A collection child directory named `docsdown.json` must not hide sibling archives named `content`.
    await mkdir(path.join(root, archiveConfigFilename), { recursive: true });
    const contentArchive = path.join(root, 'content');
    await mkdir(contentArchive, { recursive: true });
    await run(writeArchiveConfig(contentArchive, config));

    const discovered = await run(discoverArchiveConfigs(root));
    expect(discovered).toEqual([
      { ok: true, path: path.join(contentArchive, archiveConfigFilename), config },
    ]);
  });

  it('closes the lock-to-config handoff window so discovery never descends into generated content', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-config-handoff-'));
    temporaryDirectories.push(root);
    const config = makeArchiveConfig(options, 'website');

    // Simulate the exact handoff: `readDirectory` saw `['content', '.docsdown.lock']`, then the
    // writer published `docsdown.json` and removed `.docsdown.lock` before `lstat` ran.
    const handoffArchive = path.join(root, 'handoff');
    await mkdir(path.join(handoffArchive, 'content'), { recursive: true });
    await writeFile(
      path.join(handoffArchive, 'content', archiveConfigFilename),
      JSON.stringify(config),
    );
    await run(writeArchiveConfig(handoffArchive, config));

    const legacyHandoff = path.join(root, 'legacy-handoff');
    await mkdir(path.join(legacyHandoff, 'content'), { recursive: true });
    await writeFile(
      path.join(legacyHandoff, 'content', archiveConfigFilename),
      JSON.stringify(config),
    );
    await writeFile(path.join(legacyHandoff, legacyArchiveConfigFilename), JSON.stringify(config));

    const lockHandoff = path.join(root, 'lock-handoff');
    await mkdir(path.join(lockHandoff, 'content'), { recursive: true });
    await writeFile(
      path.join(lockHandoff, 'content', archiveConfigFilename),
      JSON.stringify(config),
    );
    await writeFile(path.join(lockHandoff, ARCHIVE_LOCK_FILENAME), '');

    const escapingMarker = path.join(root, 'escaping-marker');
    const outside = await mkdtemp(path.join(tmpdir(), 'docsdown-config-outside-'));
    temporaryDirectories.push(outside);
    await mkdir(escapingMarker, { recursive: true });
    await writeFile(path.join(outside, 'lock'), '');
    await symlink(path.join(outside, 'lock'), path.join(escapingMarker, ARCHIVE_LOCK_FILENAME));

    const handoffLayer = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const base = yield* FileSystem.FileSystem;
        return {
          ...base,
          readDirectory: (directory: string) => {
            const resolved = path.resolve(directory);
            if (
              resolved === path.resolve(handoffArchive) ||
              resolved === path.resolve(legacyHandoff)
            ) {
              return Effect.succeed(['content', ARCHIVE_LOCK_FILENAME]);
            }

            if (resolved === path.resolve(lockHandoff)) {
              return Effect.succeed(['content']);
            }

            return base.readDirectory(directory);
          },
        };
      }),
    ).pipe(Layer.provide(NodeServices.layer));
    const discovered = await discoverArchiveConfigs(root).pipe(
      Effect.provide(handoffLayer),
      Effect.runPromise,
    );
    expect(discovered).toEqual([]);
  });

  it('does not overwrite a configuration target outside the archive through a hard link', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'docsdown-config-test-'));
    temporaryDirectories.push(parent);
    const archiveRoot = path.join(parent, 'archive');
    const outsideConfig = path.join(parent, 'outside.json');
    await mkdir(archiveRoot);
    await writeFile(outsideConfig, 'outside sentinel');
    await link(outsideConfig, path.join(archiveRoot, archiveConfigFilename));

    await expect(
      run(writeArchiveConfig(archiveRoot, makeArchiveConfig(options, 'github'))),
    ).resolves.toBeUndefined();
    await expect(readFile(outsideConfig, 'utf8')).resolves.toBe('outside sentinel');
    await expect(
      readFile(path.join(archiveRoot, archiveConfigFilename), 'utf8'),
    ).resolves.toContain('"schemaVersion": 1');
  });

  it('does not discover an update configuration through a directory symlink outside the search root', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'docsdown-config-test-'));
    temporaryDirectories.push(parent);
    const searchRoot = path.join(parent, 'search');
    const outsideArchive = path.join(parent, 'outside');
    await mkdir(searchRoot);
    await mkdir(outsideArchive);
    await writeFile(
      path.join(outsideArchive, archiveConfigFilename),
      JSON.stringify(makeArchiveConfig(options, 'github')),
    );
    await symlink(outsideArchive, path.join(searchRoot, 'linked'), 'junction');

    const discovered = await run(discoverArchiveConfigs(searchRoot));
    expect(discovered.filter((entry) => entry.ok)).toEqual([]);
  });

  it('keeps updating archives that still use the legacy hidden configuration name', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docsdown-config-test-'));
    temporaryDirectories.push(root);
    const config = makeArchiveConfig(options, 'github');
    const serialized = `${JSON.stringify(config, null, 2)}\n`;

    const legacyOnly = path.join(root, 'legacy-only');
    await mkdir(legacyOnly);
    await writeFile(path.join(legacyOnly, legacyArchiveConfigFilename), serialized);

    const bothNames = path.join(root, 'both-names');
    await mkdir(bothNames);
    await writeFile(path.join(bothNames, legacyArchiveConfigFilename), serialized);
    await writeFile(path.join(bothNames, archiveConfigFilename), serialized);

    const discovered = await run(discoverArchiveConfigs(root));
    expect(discovered.map((entry) => entry.path)).toEqual([
      path.join(bothNames, archiveConfigFilename),
      path.join(legacyOnly, legacyArchiveConfigFilename),
    ]);

    await run(writeArchiveConfig(legacyOnly, config));
    expect(await readdir(legacyOnly)).toEqual([archiveConfigFilename]);
  });
});
