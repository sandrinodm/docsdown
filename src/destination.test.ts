import { NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  archiveConfigFilename,
  legacyArchiveConfigFilename,
  makeArchiveConfig,
  writeArchiveConfig,
} from './config.ts';
import {
  collectionRootFor,
  deriveArchiveName,
  expandHomePath,
  GLOBAL_DOCS_DIRECTORY,
  LOCAL_DOCS_DIRECTORY,
  resolveDownloadDestination,
  resolveListTargets,
  resolveUpdateDestination,
  validateArchiveName,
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

  it('expands tilde paths and rejects blank custom paths', async () => {
    const cwd = await makeTempDir('docsdown-expand-cwd-');
    const homeDirectory = await makeTempDir('docsdown-expand-home-');
    await expect(run(expandHomePath('~', { homeDirectory }))).resolves.toBe(homeDirectory);
    await expect(run(expandHomePath('~/custom/docs', { homeDirectory }))).resolves.toBe(
      path.join(homeDirectory, 'custom', 'docs'),
    );
    await expect(run(expandHomePath(String.raw`~\windows-style`, { homeDirectory }))).resolves.toBe(
      path.join(homeDirectory, 'windows-style'),
    );
    await expect(run(expandHomePath('./nested', { cwd }))).resolves.toBe(path.join(cwd, 'nested'));
    await expect(run(expandHomePath('./relative'))).resolves.toBe(
      path.resolve(process.cwd(), './relative'),
    );

    const blank = await runFailure(expandHomePath('   ', { cwd }));
    expect(blank.message).toContain('non-empty');
  });
});

describe('archive name derivation and validation', () => {
  it('derives deterministic slugs for website and GitHub URLs', async () => {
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

  it('validates explicit --name values against traversal and empty strings', async () => {
    await expect(run(validateArchiveName('  tanstack-query  '))).resolves.toBe('tanstack-query');

    const invalidNames = ['', '   ', '.', '..', '...', 'a/b', String.raw`a\b`, 'bad\u0001name'];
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
      resolveDownloadDestination(
        {
          url: 'https://orpc.unnoq.com/docs',
          provider: 'auto',
          local: false,
          global: false,
        },
        env,
      ),
    );
    expect(missingDownload.message).toContain('--local');
    expect(missingDownload.message).toContain('--global');
    expect(missingDownload.message).toContain('--output');

    const conflictingDownload = await runFailure(
      resolveDownloadDestination(
        {
          url: 'https://orpc.unnoq.com/docs',
          provider: 'auto',
          local: true,
          global: true,
        },
        env,
      ),
    );
    expect(conflictingDownload.message).toContain('only one destination');

    const customWithName = await runFailure(
      resolveDownloadDestination(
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
    );
    expect(customWithName.message).toContain('--name');

    await expect(
      run(
        resolveDownloadDestination(
          {
            url: 'https://orpc.unnoq.com/docs',
            provider: 'auto',
            local: true,
            global: false,
          },
          env,
        ),
      ),
    ).resolves.toEqual({
      scope: 'local',
      outputDirectory: path.join(cwd, LOCAL_DOCS_DIRECTORY, 'orpc.unnoq.com-docs'),
    });

    await expect(
      run(
        resolveDownloadDestination(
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
    ).resolves.toEqual({
      scope: 'global',
      outputDirectory: path.join(homeDirectory, GLOBAL_DOCS_DIRECTORY, 'p-map'),
    });

    await expect(
      run(
        resolveDownloadDestination(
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

  it('guards against overwriting a collection subfolder belonging to a different source', async () => {
    const cwd = await makeTempDir('docsdown-collision-cwd-');
    const env = { cwd };
    const localArchive = path.join(cwd, LOCAL_DOCS_DIRECTORY, 'shared');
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
        resolveDownloadDestination(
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
    ).resolves.toEqual({ scope: 'local', outputDirectory: localArchive });

    // Different source is rejected.
    const collision = await runFailure(
      resolveDownloadDestination(
        {
          url: 'https://tanstack.com/query/latest/docs',
          provider: 'auto',
          local: true,
          global: false,
          name: 'shared',
        },
        env,
      ),
    );
    expect(collision.message).toContain('already belongs to');

    // Legacy .docsdown.json is also recognized and checked.
    const legacyArchive = path.join(cwd, LOCAL_DOCS_DIRECTORY, 'legacy');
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
      resolveDownloadDestination(
        {
          url: 'https://orpc.unnoq.com/docs',
          provider: 'auto',
          local: true,
          global: false,
          name: 'legacy',
        },
        env,
      ),
    );
    expect(legacyCollision.message).toContain('already belongs to');

    // Corrupt existing docsdown.json fails cleanly instead of overwriting.
    const corruptArchive = path.join(cwd, LOCAL_DOCS_DIRECTORY, 'corrupt');
    await mkdir(corruptArchive, { recursive: true });
    await writeFile(path.join(corruptArchive, archiveConfigFilename), '{broken');
    const corruptResult = await runFailure(
      resolveDownloadDestination(
        {
          url: 'https://orpc.unnoq.com/docs',
          provider: 'auto',
          local: true,
          global: false,
          name: 'corrupt',
        },
        env,
      ),
    );
    expect(corruptResult.message).toContain('cannot be reused');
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
