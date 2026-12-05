import { Effect, FileSystem } from 'effect';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ArchiveConfig } from './config.ts';
import type { ProviderKind } from './providers.ts';

import { archiveConfigFilename, legacyArchiveConfigFilename, readArchiveConfig } from './config.ts';
import { InvalidOptionsError, parseInput } from './errors.ts';
import { parseGitHubUrl } from './github-snapshot.ts';
import { normalizeUrl, sanitizeSegment, scopePathFor, shortHash } from './paths.ts';
import { selectProvider } from './providers.ts';

/**
 * Default project-local collection directory used by `--local`.
 */
export const LOCAL_DOCS_DIRECTORY = '.docs';

/**
 * Default user-global collection directory created beneath the home directory by `--global`.
 */
export const GLOBAL_DOCS_DIRECTORY = '.docsdown';

/**
 * Maximum length of a derived archive folder name before truncating with a stable hash suffix.
 */
const MAX_ARCHIVE_NAME_LENGTH = 80;

/**
 * Leading `www.` host prefix stripped from derived website archive names.
 */
const WWW_PREFIX_PATTERN = /^www\./i;

/**
 * Path separators and ASCII control characters disallowed in user-supplied archive names.
 */
// oxlint-disable-next-line eslint/no-control-regex -- Archive directory names cannot contain path separators or ASCII control characters.
const INVALID_ARCHIVE_NAME_PATTERN = /[/\\\u0000-\u001f]/;

/**
 * Dot-only directory names (`.` or `..`) that would escape or alias the collection root.
 */
const DOT_ONLY_NAME_PATTERN = /^\.+$/;

/**
 * Trailing hyphens trimmed before appending a truncation hash suffix.
 */
const TRAILING_HYPHENS_PATTERN = /-+$/;

/**
 * Storage scope selected for a download, update, or listing operation.
 */
export type DestinationScope = 'local' | 'global' | 'custom';

/**
 * Host directory paths injected for deterministic resolution in tests.
 */
export type DestinationEnvironment = {
  /**
   * Working directory used to resolve `--local` and relative `--output` paths.
   */
  readonly cwd?: string;

  /**
   * User home directory used to resolve `--global` and `~/` paths.
   */
  readonly homeDirectory?: string;
};

/**
 * Mutually exclusive destination flags accepted by download, update, and list commands.
 */
export type DestinationFlags = {
  /**
   * Targets the project-local `.docs` collection directory.
   */
  readonly local: boolean;

  /**
   * Targets the user-global `~/.docsdown` collection directory.
   */
  readonly global: boolean;

  /**
   * Targets an explicit custom directory path.
   */
  readonly outputDirectory?: string;
};

/**
 * Inputs needed to resolve the exact archive directory for a download command.
 */
export type DownloadDestinationRequest = DestinationFlags & {
  /**
   * Starting documentation URL or GitHub repository URL.
   */
  readonly url: string;

  /**
   * Provider selection (`auto`, `website`, or `github`).
   */
  readonly provider: string;

  /**
   * Optional archive folder name override for `--local` and `--global`.
   */
  readonly name?: string;
};

/**
 * Resolved download destination with its scope and absolute archive root directory.
 */
export type ResolvedDownloadDestination = {
  /**
   * Storage scope that produced the destination.
   */
  readonly scope: DestinationScope;

  /**
   * Absolute archive root directory passed to the downloader.
   */
  readonly outputDirectory: string;
};

/**
 * One root directory inspected by `docsdown list`.
 */
export type ListDestinationTarget = {
  /**
   * Storage scope label reported beside archives discovered under this root.
   */
  readonly scope: DestinationScope;

  /**
   * Absolute root directory searched recursively for `docsdown.json` files.
   */
  readonly rootDirectory: string;
};

/**
 * Builds a consistent validation error for destination and archive-name option failures.
 */
const invalidOptions = (message: string): InvalidOptionsError =>
  new InvalidOptionsError({ message });

/**
 * Resolves the user home directory, failing cleanly when the runtime environment provides none.
 */
const resolveHomeDirectory = (
  env?: DestinationEnvironment,
): Effect.Effect<string, InvalidOptionsError> => {
  const home = (env?.homeDirectory ?? os.homedir()).trim();
  if (!home) {
    return Effect.fail(invalidOptions('Unable to determine the user home directory'));
  }

  return Effect.succeed(path.resolve(home));
};

/**
 * Resolves a caller-supplied path, expanding a leading `~` or `~/` against the home directory.
 */
export const expandHomePath = (
  target: string,
  env?: DestinationEnvironment,
): Effect.Effect<string, InvalidOptionsError> => {
  const trimmed = target.trim();
  if (!trimmed) {
    return Effect.fail(invalidOptions('--output must be a non-empty directory path'));
  }

  if (trimmed === '~') {
    return resolveHomeDirectory(env);
  }

  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolveHomeDirectory(env).pipe(
      Effect.map((home) => path.resolve(home, trimmed.slice(2))),
    );
  }

  return Effect.succeed(path.resolve(env?.cwd ?? process.cwd(), trimmed));
};

/**
 * Resolves the collection root directory for `--local` (`.docs`) or `--global` (`~/.docsdown`).
 */
export const collectionRootFor = (
  scope: 'local' | 'global',
  env?: DestinationEnvironment,
): Effect.Effect<string, InvalidOptionsError> => {
  if (scope === 'local') {
    return Effect.succeed(path.resolve(env?.cwd ?? process.cwd(), LOCAL_DOCS_DIRECTORY));
  }

  return resolveHomeDirectory(env).pipe(
    Effect.map((home) => path.join(home, GLOBAL_DOCS_DIRECTORY)),
  );
};

/**
 * Validated exclusive destination selection carrying the custom path when `scope` is `custom`.
 */
type ExclusiveScope =
  | { readonly scope: 'local' }
  | { readonly scope: 'global' }
  | { readonly scope: 'custom'; readonly outputDirectory: string };

/**
 * Validates that exactly one destination flag (`--local`, `--global`, or `--output`) was chosen.
 */
const resolveExclusiveScope = (
  flags: DestinationFlags,
): Effect.Effect<ExclusiveScope, InvalidOptionsError> => {
  const selected: Array<string> = [];
  if (flags.local) {
    selected.push('--local');
  }

  if (flags.global) {
    selected.push('--global');
  }

  if (flags.outputDirectory !== undefined) {
    selected.push('--output');
  }

  if (selected.length === 0) {
    return Effect.fail(
      invalidOptions(
        `Specify one destination: --local (./${LOCAL_DOCS_DIRECTORY}), --global (~/${GLOBAL_DOCS_DIRECTORY}), or --output <directory>`,
      ),
    );
  }

  if (selected.length > 1) {
    return Effect.fail(
      invalidOptions(`Choose only one destination flag; received ${selected.join(' and ')}`),
    );
  }

  if (flags.outputDirectory !== undefined) {
    return Effect.succeed({ scope: 'custom', outputDirectory: flags.outputDirectory });
  }

  return Effect.succeed({ scope: flags.local ? 'local' : 'global' });
};

/**
 * Validates a user-supplied `--name` value so it stays a single safe directory beneath the
 * collection root.
 */
export const validateArchiveName = (name: string): Effect.Effect<string, InvalidOptionsError> => {
  const trimmed = name.trim();
  if (!trimmed) {
    return Effect.fail(invalidOptions('--name must be a non-empty directory name'));
  }

  if (DOT_ONLY_NAME_PATTERN.test(trimmed) || INVALID_ARCHIVE_NAME_PATTERN.test(trimmed)) {
    return Effect.fail(
      invalidOptions('--name must be a single safe directory name without path separators'),
    );
  }

  return Effect.succeed(trimmed);
};

/**
 * Bounds a derived archive slug to a portable length by truncating and appending a stable hash.
 */
const capArchiveName = (slug: string): string => {
  if (slug.length <= MAX_ARCHIVE_NAME_LENGTH) {
    return slug;
  }

  const hash = shortHash(slug);
  const prefixLength = MAX_ARCHIVE_NAME_LENGTH - hash.length - 1;
  const prefix = slug.slice(0, prefixLength).replace(TRAILING_HYPHENS_PATTERN, '');
  return `${prefix}-${hash}`;
};

/**
 * Joins sanitized, lowercase URL or repository segments into a portable flat folder name.
 */
const buildArchiveSlug = (segments: ReadonlyArray<string>, search: string): string => {
  const base = segments.map((segment) => sanitizeSegment(segment).toLowerCase()).join('-');
  const withQuery = search ? `${base}-${shortHash(search)}` : base;
  return capArchiveName(withQuery);
};

/**
 * Derives a deterministic, filesystem-safe archive folder name for `--local` and `--global`.
 *
 * GitHub URLs map to `<owner>-<repo>` plus any selected subpath segments; website URLs map to
 * `<host>` (without a leading `www.`) plus scope path segments and an optional query hash.
 */
export const deriveArchiveName = (
  url: string,
  provider: ProviderKind,
): Effect.Effect<string, InvalidOptionsError> => {
  if (provider === 'github') {
    return parseInput(() => parseGitHubUrl(url)).pipe(
      Effect.map((target) => {
        const subpath = target.repositoryPath.split('/').filter(Boolean);
        return buildArchiveSlug([target.owner, target.repository, ...subpath], '');
      }),
    );
  }

  return parseInput(() => normalizeUrl(url)).pipe(
    Effect.map((parsed) => {
      const host = parsed.host.replace(WWW_PREFIX_PATTERN, '');
      const scopeSegments = scopePathFor(parsed).split('/').filter(Boolean);
      return buildArchiveSlug([host, ...scopeSegments], parsed.search);
    }),
  );
};

/**
 * Normalizes a source URL for equality checks so equivalent forms match without failing on
 * hand-edited values.
 */
const canonicalSource = (value: string): string => {
  try {
    return normalizeUrl(value).href;
  } catch {
    return value.trim();
  }
};

/**
 * Locates an existing archive configuration file at the root of `archiveDirectory`, if any.
 */
const findExistingConfigPath = (fileSystem: FileSystem.FileSystem, archiveDirectory: string) =>
  Effect.gen(function* () {
    const primary = path.join(archiveDirectory, archiveConfigFilename);
    if (yield* fileSystem.exists(primary)) {
      return primary;
    }

    const legacy = path.join(archiveDirectory, legacyArchiveConfigFilename);
    if (yield* fileSystem.exists(legacy)) {
      return legacy;
    }

    return undefined;
  });

/**
 * Reads an existing archive configuration when one is present, failing clearly when it is corrupt
 * or unreadable so a download never silently clobbers an unknown folder.
 */
const readExistingArchive = (
  archiveDirectory: string,
): Effect.Effect<ArchiveConfig | undefined, InvalidOptionsError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const configPath = yield* findExistingConfigPath(fileSystem, archiveDirectory);
    if (configPath === undefined) {
      return undefined;
    }

    return yield* readArchiveConfig(configPath);
  }).pipe(
    Effect.mapError((error) =>
      invalidOptions(
        `Existing archive at ${archiveDirectory} cannot be reused (${error.message}); pass --name or --output to use a different directory`,
      ),
    ),
  );

/**
 * Rejects downloads into a collection subfolder that already belongs to a different source URL.
 */
const ensureNoSourceCollision = (
  archiveDirectory: string,
  incomingUrl: string,
): Effect.Effect<void, InvalidOptionsError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const existing = yield* readExistingArchive(archiveDirectory);
    if (
      existing !== undefined &&
      canonicalSource(existing.source) !== canonicalSource(incomingUrl)
    ) {
      return yield* invalidOptions(
        `Archive directory ${archiveDirectory} already belongs to ${existing.source}; pass --name to choose a different folder`,
      );
    }

    return yield* Effect.void;
  });

/**
 * Resolves the exact archive destination for `docsdown <url>`, validating mutually exclusive
 * destination flags, deriving or validating collection folder names, and guarding against
 * cross-source collisions.
 */
export const resolveDownloadDestination = (
  request: DownloadDestinationRequest,
  env?: DestinationEnvironment,
): Effect.Effect<ResolvedDownloadDestination, InvalidOptionsError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const selection = yield* resolveExclusiveScope(request);
    if (selection.scope === 'custom') {
      if (request.name !== undefined) {
        return yield* invalidOptions('--name can only be used with --local or --global');
      }

      const outputDirectory = yield* expandHomePath(selection.outputDirectory, env);
      return { scope: 'custom', outputDirectory };
    }

    const provider = yield* parseInput(() => selectProvider(request.url, request.provider));
    const archiveName =
      request.name !== undefined
        ? yield* validateArchiveName(request.name)
        : yield* deriveArchiveName(request.url, provider);
    const collectionRoot = yield* collectionRootFor(selection.scope, env);
    const outputDirectory = path.join(collectionRoot, archiveName);
    yield* ensureNoSourceCollision(outputDirectory, request.url);
    return { scope: selection.scope, outputDirectory };
  });

/**
 * Resolves the single search root for `docsdown update`, enforcing an explicit choice between
 * `--local`, `--global`, and `--output`.
 */
export const resolveUpdateDestination = (
  flags: DestinationFlags,
  env?: DestinationEnvironment,
): Effect.Effect<string, InvalidOptionsError> =>
  Effect.gen(function* () {
    const selection = yield* resolveExclusiveScope(flags);
    if (selection.scope === 'custom') {
      return yield* expandHomePath(selection.outputDirectory, env);
    }

    return yield* collectionRootFor(selection.scope, env);
  });

/**
 * Resolves the directories inspected by `docsdown list`.
 *
 * When no scope flag is passed, both `--local` (`.docs`) and `--global` (`~/.docsdown`) are listed
 * so coding agents can discover every installed archive in one call.
 */
export const resolveListTargets = (
  flags: DestinationFlags,
  env?: DestinationEnvironment,
): Effect.Effect<ReadonlyArray<ListDestinationTarget>, InvalidOptionsError> =>
  Effect.gen(function* () {
    if (flags.outputDirectory !== undefined) {
      if (flags.local || flags.global) {
        return yield* invalidOptions('--output cannot be combined with --local or --global');
      }

      const rootDirectory = yield* expandHomePath(flags.outputDirectory, env);
      return [{ scope: 'custom', rootDirectory }];
    }

    const includeLocal = flags.local || !flags.global;
    const includeGlobal = flags.global || !flags.local;
    const targets: Array<ListDestinationTarget> = [];
    if (includeLocal) {
      targets.push({ scope: 'local', rootDirectory: yield* collectionRootFor('local', env) });
    }

    if (includeGlobal) {
      targets.push({ scope: 'global', rootDirectory: yield* collectionRootFor('global', env) });
    }

    return targets;
  });
