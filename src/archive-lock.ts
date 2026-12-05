import type { Scope } from 'effect';

import { Effect, FileSystem } from 'effect';
import * as path from 'node:path';

import { InvalidOptionsError } from './errors.ts';
import { makeOutputBoundary } from './output-boundary.ts';
import { shortHash } from './paths.ts';

/**
 * Reserved directory name storing transient per-archive lock files inside a collection or archive
 * root so locks can never collide with valid archive names.
 */
export const ARCHIVE_LOCKS_DIRECTORY = '.docsdown-locks';

/**
 * Builds a consistent validation error for lock acquisition failures.
 */
const lockError = (message: string): InvalidOptionsError => new InvalidOptionsError({ message });

/**
 * Resolves the parent directory and lock filename for one archive strictly within `searchRoot`.
 *
 * For archives beneath a collection or parent directory (`archiveDirectory !== searchRoot`), the
 * lock lives in `<parent>/.docsdown-locks/<hash>.lock`, so direct `--local`/`--global` downloads
 * and `docsdown update` contend on the exact same lock path. When `update` targets one archive root
 * directly, the lock stays inside that archive so nothing is written outside `searchRoot`.
 */
const lockLocationFor = (searchRoot: string, archiveDirectory: string) => {
  const resolvedRoot = path.resolve(searchRoot);
  const resolvedArchive = path.resolve(archiveDirectory);
  if (resolvedArchive === resolvedRoot) {
    return {
      lockParent: resolvedArchive,
      lockFilename: 'archive.lock',
      resolvedArchive,
    };
  }

  return {
    lockParent: path.dirname(resolvedArchive),
    lockFilename: `${shortHash(path.basename(resolvedArchive))}.lock`,
    resolvedArchive,
  };
};

/**
 * Atomically reserves an archive slot across processes with an exclusive lock file (`flag: 'wx'`),
 * releasing the lock automatically when the enclosing `Scope` closes.
 *
 * Works portably across POSIX and Windows (`O_CREAT | O_EXCL` refuses to follow existing symlinks
 * without relying on POSIX-only `O_NOFOLLOW`), and distinguishes lock contention (`AlreadyExists`)
 * from other filesystem or boundary errors.
 */
export const acquireArchiveLock = (
  searchRoot: string,
  archiveDirectory: string,
): Effect.Effect<void, InvalidOptionsError, FileSystem.FileSystem | Scope.Scope> => {
  const { lockParent, lockFilename, resolvedArchive } = lockLocationFor(
    searchRoot,
    archiveDirectory,
  );
  const locksDir = path.join(lockParent, ARCHIVE_LOCKS_DIRECTORY);
  const lockPath = path.join(locksDir, lockFilename);

  return Effect.acquireRelease(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const boundary = yield* makeOutputBoundary(lockParent);
      const verifiedLocksDir = yield* boundary.resolveFile(locksDir);
      yield* fileSystem.makeDirectory(verifiedLocksDir, { recursive: true });
      const verifiedLock = yield* boundary.resolveFile(lockPath);
      yield* Effect.scoped(fileSystem.open(verifiedLock, { flag: 'wx' }).pipe(Effect.asVoid)).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === 'AlreadyExists',
          () =>
            Effect.fail(
              lockError(
                `Archive directory ${resolvedArchive} is currently locked by another download or update (${lockPath}); wait for it to finish or remove the lock file if it crashed`,
              ),
            ),
        ),
      );
      return { boundary, verifiedLock };
    }).pipe(
      Effect.mapError((error) =>
        error._tag === 'InvalidOptionsError'
          ? error
          : lockError(`Unable to acquire lock for ${resolvedArchive}: ${error.message}`),
      ),
    ),
    ({ boundary, verifiedLock }) => boundary.removeFile(verifiedLock).pipe(Effect.ignore),
  ).pipe(Effect.asVoid);
};
