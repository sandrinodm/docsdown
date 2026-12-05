import type { Scope } from 'effect';

import { Effect, FileSystem } from 'effect';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ArchiveConfig } from './config.ts';
import type { OutputBoundary } from './output-boundary.ts';

import { deriveArchiveName, validateArchiveName } from './archive-name.ts';
import {
  archiveConfigFilename,
  decodeArchiveConfig,
  legacyArchiveConfigFilename,
} from './config.ts';
import { InvalidOptionsError, parseInput } from './errors.ts';
import { makeOutputBoundary } from './output-boundary.ts';
import { normalizeUrl } from './paths.ts';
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
 * Repeated path separators stripped after `~/` or `~\` so tilde expansion never resets to `/`.
 */
const LEADING_SEPARATORS_PATTERN = /^[/\\]+/;

/**
 * Suffix appended to per-archive lock files inside a collection root during active downloads.
 */
const LOCK_FILE_SUFFIX = '.docsdown.lock';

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
 * Validated exclusive destination selection carrying the custom path when `scope` is `custom`.
 */
type ExclusiveScope =
  | {
      /**
       * Project-local `.docs` collection scope.
       */
      readonly scope: 'local';
    }
  | {
      /**
       * User-global `~/.docsdown` collection scope.
       */
      readonly scope: 'global';
    }
  | {
      /**
       * Explicit custom archive directory scope.
       */
      readonly scope: 'custom';

      /**
       * Raw directory path passed to `--output`.
       */
      readonly outputDirectory: string;
    };

/**
 * Builds a consistent validation error for destination option failures.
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
 * Resolves a caller-supplied path, expanding a leading `~` or `~/` against the home directory while
 * preserving exact non-blank paths (including leading or trailing spaces on POSIX).
 */
export const expandHomePath = (
  target: string,
  env?: DestinationEnvironment,
): Effect.Effect<string, InvalidOptionsError> => {
  if (!target.trim()) {
    return Effect.fail(invalidOptions('--output must be a non-empty directory path'));
  }

  if (target === '~') {
    return resolveHomeDirectory(env);
  }

  if (target.startsWith('~/') || target.startsWith('~\\')) {
    const suffix = target.slice(2).replace(LEADING_SEPARATORS_PATTERN, '');
    return resolveHomeDirectory(env).pipe(
      Effect.map((home) => (suffix ? path.resolve(home, suffix) : home)),
    );
  }

  return Effect.succeed(path.resolve(env?.cwd ?? process.cwd(), target));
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
 * Inspects a path without following symlinks, returning `undefined` only when the entry is absent.
 */
const lstatIfPresent = (fileSystem: FileSystem.FileSystem, targetPath: string) =>
  fileSystem.lstat(targetPath).pipe(
    Effect.map((info): FileSystem.File.Info | undefined => info),
    Effect.catchIf(
      (error) => error.reason._tag === 'NotFound',
      () => Effect.undefined,
    ),
  );

/**
 * Verifies that an existing collection child is a real directory inside the collection boundary,
 * rejecting symlinks (including dangling ones) and non-directory entries.
 */
const verifyCollectionChild = (
  fileSystem: FileSystem.FileSystem,
  collectionBoundary: OutputBoundary,
  archiveDirectory: string,
): Effect.Effect<boolean, InvalidOptionsError> =>
  Effect.gen(function* () {
    const verified = yield* collectionBoundary.resolveFile(archiveDirectory);
    const info = yield* lstatIfPresent(fileSystem, verified);
    if (info === undefined) {
      return false;
    }

    if (info.type !== 'Directory') {
      return yield* invalidOptions(
        `Archive destination ${archiveDirectory} already exists and is not a regular directory`,
      );
    }

    return true;
  }).pipe(
    Effect.mapError((error) =>
      error._tag === 'InvalidOptionsError'
        ? error
        : invalidOptions(`Archive destination ${archiveDirectory} is not safe: ${error.message}`),
    ),
  );

/**
 * Reads and decodes one archive configuration through the collection boundary, rejecting symlinks
 * and non-file entries before decoding.
 */
const readVerifiedConfig = (
  fileSystem: FileSystem.FileSystem,
  collectionBoundary: OutputBoundary,
  configPath: string,
): Effect.Effect<ArchiveConfig | undefined, InvalidOptionsError> =>
  Effect.gen(function* () {
    const verified = yield* collectionBoundary.resolveFile(configPath);
    const info = yield* lstatIfPresent(fileSystem, verified);
    if (info === undefined) {
      return undefined;
    }

    if (info.type !== 'File') {
      return yield* invalidOptions(`Archive configuration ${configPath} must be a regular file`);
    }

    const source = yield* collectionBoundary.readFileString(configPath);
    return yield* decodeArchiveConfig(source);
  }).pipe(
    Effect.mapError((error) =>
      invalidOptions(
        `Existing archive at ${path.dirname(configPath)} cannot be reused (${error.message}); pass --name or --output to use a different directory`,
      ),
    ),
  );

/**
 * Reads an existing primary or legacy configuration inside a verified collection archive directory.
 */
const readExistingArchive = (
  fileSystem: FileSystem.FileSystem,
  collectionBoundary: OutputBoundary,
  archiveDirectory: string,
): Effect.Effect<ArchiveConfig | undefined, InvalidOptionsError> =>
  Effect.gen(function* () {
    const primary = yield* readVerifiedConfig(
      fileSystem,
      collectionBoundary,
      path.join(archiveDirectory, archiveConfigFilename),
    );
    if (primary !== undefined) {
      return primary;
    }

    return yield* readVerifiedConfig(
      fileSystem,
      collectionBoundary,
      path.join(archiveDirectory, legacyArchiveConfigFilename),
    );
  });

/**
 * Rejects downloads into a collection subfolder that already belongs to a different source URL.
 */
const ensureNoSourceCollision = (
  fileSystem: FileSystem.FileSystem,
  collectionBoundary: OutputBoundary,
  archiveDirectory: string,
  incomingUrl: string,
): Effect.Effect<void, InvalidOptionsError> =>
  Effect.gen(function* () {
    const exists = yield* verifyCollectionChild(fileSystem, collectionBoundary, archiveDirectory);
    if (!exists) {
      return yield* Effect.void;
    }

    const existing = yield* readExistingArchive(fileSystem, collectionBoundary, archiveDirectory);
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
 * Atomically reserves a collection archive slot across processes with an exclusive lock file,
 * releasing it automatically when the enclosing scope exits.
 */
const acquireArchiveLock = (
  fileSystem: FileSystem.FileSystem,
  collectionBoundary: OutputBoundary,
  archiveName: string,
  archiveDirectory: string,
): Effect.Effect<void, InvalidOptionsError, Scope.Scope> => {
  const lockPath = path.join(
    collectionBoundary.rootDirectory,
    `.${archiveName}${LOCK_FILE_SUFFIX}`,
  );
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const verifiedLock = yield* collectionBoundary.resolveFile(lockPath);
      yield* Effect.scoped(
        fileSystem.open(verifiedLock, { flag: 'wx', noFollow: true }).pipe(Effect.asVoid),
      );
      return verifiedLock;
    }).pipe(
      Effect.mapError((error) =>
        invalidOptions(
          `Archive directory ${archiveDirectory} is currently locked by another download (${lockPath}: ${error.message}); wait for it to finish or remove the lock file if it crashed`,
        ),
      ),
    ),
    (verifiedLock) => collectionBoundary.removeFile(verifiedLock).pipe(Effect.ignore),
  ).pipe(Effect.asVoid);
};

/**
 * Resolves and reserves the exact archive destination for `docsdown <url>`.
 *
 * For `--local` and `--global`, this establishes a collection boundary, acquires an exclusive
 * cross-process lock held until the enclosing `Scope` closes, rejects redirected child symlinks,
 * and checks archive ownership through the boundary before any download writes begin.
 */
export const acquireDownloadDestination = (
  request: DownloadDestinationRequest,
  env?: DestinationEnvironment,
): Effect.Effect<
  ResolvedDownloadDestination,
  InvalidOptionsError,
  FileSystem.FileSystem | Scope.Scope
> =>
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
    const collectionBoundary = yield* makeOutputBoundary(collectionRoot).pipe(
      Effect.mapError((error) =>
        invalidOptions(`Unable to prepare ${selection.scope} docs directory: ${error.message}`),
      ),
    );
    const outputDirectory = path.join(collectionRoot, archiveName);
    const fileSystem = yield* FileSystem.FileSystem;
    yield* acquireArchiveLock(fileSystem, collectionBoundary, archiveName, outputDirectory);
    yield* ensureNoSourceCollision(fileSystem, collectionBoundary, outputDirectory, request.url);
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
