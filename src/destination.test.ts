import { NodeServices } from '@effect/platform-node';
import { Deferred, Effect, Fiber } from 'effect';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { acquireArchiveLock } from './archive-lock.ts';
import { deriveArchiveName, validateArchiveName } from './archive-name.ts';
import {
  archiveConfigFilename,
  legacyArchiveConfigFilename,
  makeArchiveConfig,
  writeArchiveConfig,
} from './config.ts';
import {
  acquireDownloadDestination,
  collectionRootFor,
  expandHomePath,
  GLOBAL_DOCS_DIRECTORY,
  LOCAL_DOCS_DIRECTORY,
  resolveListTargets,
  resolveUpdateDestination,
} from './destination.ts';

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

const runFailure = <A, E extends { readonly message: string }>(
  effect: Effect.Effect<A, E, NodeServices.NodeServices>,
) => run(Effect.flip(effect));

const makeTempDir = async (prefix: string): Promise<string> => {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
};

describe('destination path and home resolution', () => {
  it('resolves local and global collection roots with explicit and default environments', async () => {
    const cwd = await makeTempDir('docsdown-dest-cwd-');
    const homeDirectory = await makeTempDir('docsdown-dest-home-');

    await expect(run(collectionRootFor('local', { cwd }))).resolves.toBe(
      path.join(cwd, LOCAL_DOCS_DIRECTORY),
    );
    await expect(run(collectionRootFor('local'))).resolves.toBe(
      path.resolve(process.cwd(), LOCAL_DOCS_DIRECTORY),
    );
    await expect(run(collectionRootFor('global', { homeDirectory }))).resolves.toBe(
      path.join(homeDirectory, GLOBAL_DOCS_DIRECTORY),
    );
    await expect(run(collectionRootFor('global'))).resolves.toBe(
      path.join(path.resolve(os.homedir()), GLOBAL_DOCS_DIRECTORY),
    );

    const missingHome = await runFailure(collectionRootFor('global', { homeDirectory: '   ' }));
    expect(missingHome.message).toContain('home directory');
  });

  it('expands tilde paths safely and preserves exact non-blank custom paths', async () => {
    const cwd = await makeTempDir('docsdown-expand-cwd-');
    const homeDirectory = await makeTempDir('docsdown-expand-home-');
    await expect(run(expandHomePath('~', { homeDirectory }))).resolves.toBe(homeDirectory);
    await expect(run(expandHomePath('~/custom/docs', { homeDirectory }))).resolves.toBe(
      path.join(homeDirectory, 'custom', 'docs'),
    );
    await expect(run(expandHomePath('~//reference', { homeDirectory }))).resolves.toBe(
      path.join(homeDirectory, 'reference'),
    );
    await expect(run(expandHomePath('~///', { homeDirectory }))).resolves.toBe(homeDirectory);
    await expect(run(expandHomePath(String.raw`~\windows-style`, { homeDirectory }))).resolves.toBe(
      path.join(homeDirectory, 'windows-style'),
    );
    await expect(run(expandHomePath('./nested', { cwd }))).resolves.toBe(path.join(cwd, 'nested'));
    await expect(run(expandHomePath(' spaced-dir ', { cwd }))).resolves.toBe(
      path.join(cwd, ' spaced-dir '),
    );
    await expect(run(expandHomePath('./relative'))).resolves.toBe(
      path.resolve(process.cwd(), './relative'),
    );

    const blank = await runFailure(expandHomePath('   ', { cwd }));
    expect(blank.message).toContain('non-empty');
  });
});

describe('archive name derivation and validation', () => {
  it('derives deterministic, portable slugs for website and GitHub URLs', async () => {
    await expect(
      run(deriveArchiveName('https://github.com/sindresorhus/p-map', 'github')),
    ).resolves.toBe('sindresorhus-p-map');
    await expect(
      run(deriveArchiveName('https://github.com/Owner/Repo/tree/main/docs/guides', 'github')),
    ).resolves.toBe('owner-repo-docs-guides');
    await expect(run(deriveArchiveName('https://docs.effect.website/', 'website'))).resolves.toBe(
      'docs.effect.website',
    );
    await expect(
      run(deriveArchiveName('https://www.orpc.unnoq.com/docs/', 'website')),
    ).resolves.toBe('orpc.unnoq.com-docs');
    await expect(run(deriveArchiveName('https://example.com./', 'website'))).resolves.toBe(
      'example.com',
    );
    await expect(run(deriveArchiveName('https://-..-/', 'website'))).resolves.toBe('_');
    await expect(run(deriveArchiveName('https://con/', 'website'))).resolves.toBe('site-con');
    await expect(run(deriveArchiveName('https://nul.txt/', 'website'))).resolves.toBe(
      'site-nul.txt',
    );
    await expect(
      run(deriveArchiveName('https://example.com/docs?version=2', 'website')),
    ).resolves.toMatch(/^example\.com-docs-[a-f0-9]{10}$/);

    const longSlug = await run(
      deriveArchiveName(
        'https://documentation.example.com/very-long-product-name/version-two/guides/getting-started/installation-and-configuration',
        'website',
      ),
    );
    expect(longSlug.length).toBeLessThanOrEqual(80);
    expect(longSlug).toMatch(/-[a-f0-9]{10}$/);

    await expect(
      runFailure(deriveArchiveName('https://example.com/not-gh', 'github')),
    ).resolves.toBeDefined();
    await expect(
      runFailure(deriveArchiveName('http://[invalid', 'website')),
    ).resolves.toBeDefined();
  });

  it('rejects non-portable, traversal, Windows-reserved, and overly long --name values', async () => {
    await expect(run(validateArchiveName('  tanstack-query  '))).resolves.toBe('tanstack-query');

    const invalidNames = [
      '',
      '   ',
      '.',
      '..',
      '...',
      'a/b',
      String.raw`a\b`,
      'a:b',
      'a*b',
      'foo.',
      'CON',
      'con.txt',
      'LPT1',
      'COM\u00b9',
      'LPT\u00b2.txt',
      'com\u00b3',
      'bad\u0001name',
      'a'.repeat(81),
    ];
    const failures = await Promise.all(
      invalidNames.map((invalid) => runFailure(validateArchiveName(invalid))),
    );
    expect(failures).toHaveLength(invalidNames.length);
  });
});

describe('download, update, and list destination resolution', () => {
  it('enforces exactly one destination flag for download and update', async () => {
    const cwd = await makeTempDir('docsdown-flags-cwd-');
    const homeDirectory = await makeTempDir('docsdown-flags-home-');
    const env = { cwd, homeDirectory };
    const missingDownload = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: false,
            global: false,
          },
          env,
        ),
      ),
    );
    expect(missingDownload.message).toContain('--local');
    expect(missingDownload.message).toContain('--global');
    expect(missingDownload.message).toContain('--output');

    const conflictingDownload = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: true,
          },
          env,
        ),
      ),
    );
    expect(conflictingDownload.message).toContain('only one destination');

    const customWithName = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: false,
            global: false,
            outputDirectory: './custom',
            name: 'orpc',
          },
          env,
        ),
      ),
    );
    expect(customWithName.message).toContain('--name');

    await expect(
      run(
        Effect.scoped(
          acquireDownloadDestination(
            {
              url: 'https://orpc.unnoq.com/docs',
              provider: 'auto',
              local: true,
              global: false,
            },
            env,
          ),
        ),
      ),
    ).resolves.toEqual({
      scope: 'local',
      outputDirectory: path.join(cwd, LOCAL_DOCS_DIRECTORY, 'orpc.unnoq.com-docs'),
    });

    await expect(
      run(
        Effect.scoped(
          acquireDownloadDestination(
            {
              url: 'https://github.com/sindresorhus/p-map',
              provider: 'auto',
              local: false,
              global: true,
              name: 'p-map',
            },
            env,
          ),
        ),
      ),
    ).resolves.toEqual({
      scope: 'global',
      outputDirectory: path.join(homeDirectory, GLOBAL_DOCS_DIRECTORY, 'p-map'),
    });

    await expect(
      run(
        Effect.scoped(
          acquireDownloadDestination(
            {
              url: 'https://orpc.unnoq.com/docs',
              provider: 'auto',
              local: false,
              global: false,
              outputDirectory: './my-docs/orpc',
            },
            env,
          ),
        ),
      ),
    ).resolves.toEqual({
      scope: 'custom',
      outputDirectory: path.join(cwd, 'my-docs', 'orpc'),
    });

    await expect(run(resolveUpdateDestination({ local: true, global: false }, env))).resolves.toBe(
      path.join(cwd, LOCAL_DOCS_DIRECTORY),
    );
    await expect(run(resolveUpdateDestination({ local: false, global: true }, env))).resolves.toBe(
      path.join(homeDirectory, GLOBAL_DOCS_DIRECTORY),
    );
    await expect(
      run(resolveUpdateDestination({ local: false, global: false, outputDirectory: './ref' }, env)),
    ).resolves.toBe(path.join(cwd, 'ref'));

    const missingUpdate = await runFailure(
      resolveUpdateDestination({ local: false, global: false }, env),
    );
    expect(missingUpdate.message).toContain('--local');
  });

  it('guards against cross-source collisions, redirected symlinks, and non-regular configs', async () => {
    const cwd = await makeTempDir('docsdown-collision-cwd-');
    const outside = await makeTempDir('docsdown-collision-outside-');
    const env = { cwd };
    const localRoot = path.join(cwd, LOCAL_DOCS_DIRECTORY);
    const localArchive = path.join(localRoot, 'shared');
    await mkdir(localArchive, { recursive: true });
    await run(
      writeArchiveConfig(
        localArchive,
        makeArchiveConfig(
          {
            url: 'https://orpc.unnoq.com/docs',
            outputDirectory: localArchive,
            concurrency: 2,
            maxMediaBytes: 1024,
            singlePage: false,
            keepStale: false,
            verbose: false,
            provider: 'website',
          },
          'website',
        ),
      ),
    );

    // Same source refreshes in place.
    await expect(
      run(
        Effect.scoped(
          acquireDownloadDestination(
            {
              url: 'https://orpc.unnoq.com/docs',
              provider: 'auto',
              local: true,
              global: false,
              name: 'shared',
            },
            env,
          ),
        ),
      ),
    ).resolves.toEqual({ scope: 'local', outputDirectory: localArchive });

    // Different source is rejected.
    const collision = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://tanstack.com/query/latest/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'shared',
          },
          env,
        ),
      ),
    );
    expect(collision.message).toContain('already belongs to');

    // Legacy .docsdown.json is also recognized and checked.
    const legacyArchive = path.join(localRoot, 'legacy');
    await mkdir(legacyArchive, { recursive: true });
    await writeFile(
      path.join(legacyArchive, legacyArchiveConfigFilename),
      JSON.stringify({
        schemaVersion: 1,
        source: 'http://[invalid',
        provider: 'website',
        options: {
          concurrency: 2,
          maxMediaBytes: 1024,
          singlePage: false,
          keepStale: false,
          verbose: false,
          githubPaths: [],
        },
      }),
    );
    const legacyCollision = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'legacy',
          },
          env,
        ),
      ),
    );
    expect(legacyCollision.message).toContain('already belongs to');

    // Corrupt existing docsdown.json fails cleanly instead of overwriting.
    const corruptArchive = path.join(localRoot, 'corrupt');
    await mkdir(corruptArchive, { recursive: true });
    await writeFile(path.join(corruptArchive, archiveConfigFilename), '{broken');
    const corruptResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'corrupt',
          },
          env,
        ),
      ),
    );
    expect(corruptResult.message).toContain('cannot be reused');

    // Redirected directory symlink inside `.docs` is rejected.
    await symlink(outside, path.join(localRoot, 'symlink-dir'));
    const symlinkDirResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'symlink-dir',
          },
          env,
        ),
      ),
    );
    expect(symlinkDirResult.message).toContain('not safe');

    // Dangling symlink child inside `.docs` is rejected.
    await symlink(path.join(outside, 'missing-target'), path.join(localRoot, 'dangling-dir'));
    const danglingDirResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'dangling-dir',
          },
          env,
        ),
      ),
    );
    expect(danglingDirResult.message).toMatch(/not a regular directory|not safe/);

    // Regular file occupying archive destination is rejected.
    await writeFile(path.join(localRoot, 'regular-file'), 'occupied');
    const regularFileResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'regular-file',
          },
          env,
        ),
      ),
    );
    expect(regularFileResult.message).toContain('not a regular directory');

    // Symlinked docsdown.json pointing outside the archive is rejected without reading.
    const symlinkConfigArchive = path.join(localRoot, 'symlink-config');
    await mkdir(symlinkConfigArchive, { recursive: true });
    await writeFile(path.join(outside, 'external-config.json'), '{}');
    await symlink(
      path.join(outside, 'external-config.json'),
      path.join(symlinkConfigArchive, archiveConfigFilename),
    );
    const symlinkConfigResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'symlink-config',
          },
          env,
        ),
      ),
    );
    expect(symlinkConfigResult.message).toContain('cannot be reused');

    // Non-file docsdown.json directory entry is rejected.
    const dirConfigArchive = path.join(localRoot, 'dir-config');
    await mkdir(path.join(dirConfigArchive, archiveConfigFilename), { recursive: true });
    const dirConfigResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'dir-config',
          },
          env,
        ),
      ),
    );
    expect(dirConfigResult.message).toContain('regular file');

    // Valid primary config still rejects a non-file legacy .docsdown.json before writes begin.
    const primaryBadLegacy = path.join(localRoot, 'primary-bad-legacy');
    await mkdir(primaryBadLegacy, { recursive: true });
    await run(
      writeArchiveConfig(
        primaryBadLegacy,
        makeArchiveConfig(
          {
            url: 'https://orpc.unnoq.com/docs',
            outputDirectory: primaryBadLegacy,
            concurrency: 2,
            maxMediaBytes: 1024,
            singlePage: false,
            keepStale: false,
            verbose: false,
            provider: 'website',
          },
          'website',
        ),
      ),
    );
    await mkdir(path.join(primaryBadLegacy, legacyArchiveConfigFilename));
    const badLegacyResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'primary-bad-legacy',
          },
          env,
        ),
      ),
    );
    expect(badLegacyResult.message).toContain('regular file');

    // Valid primary config also rejects a symlinked legacy .docsdown.json pointing outside.
    const primarySymlinkLegacy = path.join(localRoot, 'primary-symlink-legacy');
    await mkdir(primarySymlinkLegacy, { recursive: true });
    await run(
      writeArchiveConfig(
        primarySymlinkLegacy,
        makeArchiveConfig(
          {
            url: 'https://orpc.unnoq.com/docs',
            outputDirectory: primarySymlinkLegacy,
            concurrency: 2,
            maxMediaBytes: 1024,
            singlePage: false,
            keepStale: false,
            verbose: false,
            provider: 'website',
          },
          'website',
        ),
      ),
    );
    await symlink(
      path.join(outside, 'external-config.json'),
      path.join(primarySymlinkLegacy, legacyArchiveConfigFilename),
    );
    const symlinkLegacyResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
            name: 'primary-symlink-legacy',
          },
          env,
        ),
      ),
    );
    expect(symlinkLegacyResult.message).toContain('cannot be reused');

    // Unusable collection root (regular file at `.docs`) maps boundary error cleanly.
    const badCwd = await makeTempDir('docsdown-bad-root-');
    await writeFile(path.join(badCwd, LOCAL_DOCS_DIRECTORY), 'not-a-directory');
    const badRootResult = await runFailure(
      Effect.scoped(
        acquireDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
          },
          { cwd: badCwd },
        ),
      ),
    );
    expect(badRootResult.message).toContain('Unable to prepare local docs directory');
  });

  it('reserves collection destinations atomically and releases the lock when finished', async () => {
    const cwd = await makeTempDir('docsdown-lock-cwd-');
    const env = { cwd };

    const outcome = await run(
      Effect.gen(function* () {
        const acquired = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        const holder = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              const destination = yield* acquireDownloadDestination(
                {
                  url: 'https://orpc.unnoq.com/docs',
                  provider: 'auto',
                  local: true,
                  global: false,
                  name: 'locked-docs',
                },
                env,
              );
              yield* Deferred.succeed(acquired, undefined);
              yield* Deferred.await(release);
              return destination;
            }),
          ),
        );

        yield* Deferred.await(acquired);
        const contenderError = yield* Effect.flip(
          Effect.scoped(
            acquireDownloadDestination(
              {
                url: 'https://tanstack.com/query/latest/docs',
                provider: 'auto',
                local: true,
                global: false,
                name: 'locked-docs',
              },
              env,
            ),
          ),
        );

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);

        // Once the first scope releases the lock, a subsequent download can acquire it.
        const afterRelease = yield* Effect.scoped(
          acquireDownloadDestination(
            {
              url: 'https://tanstack.com/query/latest/docs',
              provider: 'auto',
              local: true,
              global: false,
              name: 'locked-docs',
            },
            env,
          ),
        );
        return { contenderError, afterRelease };
      }),
    );
    expect(outcome.contenderError.message).toContain('currently locked');
    expect(outcome.afterRelease.outputDirectory).toBe(
      path.join(cwd, LOCAL_DOCS_DIRECTORY, 'locked-docs'),
    );

    // An archive named `.foo.docsdown.lock` never occupies the lock path of `foo`.
    const dotLockArchive = path.join(cwd, LOCAL_DOCS_DIRECTORY, '.foo.docsdown.lock');
    await mkdir(dotLockArchive, { recursive: true });
    await expect(
      run(
        Effect.scoped(
          acquireDownloadDestination(
            {
              url: 'https://orpc.unnoq.com/docs',
              provider: 'auto',
              local: true,
              global: false,
              name: 'foo',
            },
            env,
          ),
        ),
      ),
    ).resolves.toEqual({
      scope: 'local',
      outputDirectory: path.join(cwd, LOCAL_DOCS_DIRECTORY, 'foo'),
    });

    // Non-contention lock errors (such as a file blocking the archive root) report distinctly.
    const brokenLocksCwd = await makeTempDir('docsdown-lock-broken-');
    const blockingFile = path.join(brokenLocksCwd, 'not-a-dir');
    await writeFile(blockingFile, 'not-a-dir');
    const brokenLockError = await runFailure(Effect.scoped(acquireArchiveLock(blockingFile)));
    expect(brokenLockError.message).toContain('Unable to acquire lock');
  });

  it('resolves list targets across local, global, both, and custom scopes', async () => {
    const cwd = await makeTempDir('docsdown-list-targets-cwd-');
    const homeDirectory = await makeTempDir('docsdown-list-targets-home-');
    const env = { cwd, homeDirectory };
    await expect(run(resolveListTargets({ local: false, global: false }, env))).resolves.toEqual([
      { scope: 'local', rootDirectory: path.join(cwd, LOCAL_DOCS_DIRECTORY) },
      { scope: 'global', rootDirectory: path.join(homeDirectory, GLOBAL_DOCS_DIRECTORY) },
    ]);
    await expect(run(resolveListTargets({ local: true, global: false }, env))).resolves.toEqual([
      { scope: 'local', rootDirectory: path.join(cwd, LOCAL_DOCS_DIRECTORY) },
    ]);
    await expect(run(resolveListTargets({ local: false, global: true }, env))).resolves.toEqual([
      { scope: 'global', rootDirectory: path.join(homeDirectory, GLOBAL_DOCS_DIRECTORY) },
    ]);
    await expect(run(resolveListTargets({ local: true, global: true }, env))).resolves.toEqual([
      { scope: 'local', rootDirectory: path.join(cwd, LOCAL_DOCS_DIRECTORY) },
      { scope: 'global', rootDirectory: path.join(homeDirectory, GLOBAL_DOCS_DIRECTORY) },
    ]);
    await expect(
      run(resolveListTargets({ local: false, global: false, outputDirectory: './custom' }, env)),
    ).resolves.toEqual([{ scope: 'custom', rootDirectory: path.join(cwd, 'custom') }]);

    const conflictLocal = await runFailure(
      resolveListTargets({ local: true, global: false, outputDirectory: './custom' }, env),
    );
    expect(conflictLocal.message).toContain('--output');

    const conflictGlobal = await runFailure(
      resolveListTargets({ local: false, global: true, outputDirectory: './custom' }, env),
    );
    expect(conflictGlobal.message).toContain('--output');
  });
});
