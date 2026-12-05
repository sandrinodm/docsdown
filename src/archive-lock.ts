import type { Scope } from 'effect';

import { Effect, FileSystem } from 'effect';
import * as path from 'node:path';

import { InvalidOptionsError } from './errors.ts';
import { makeOutputBoundary } from './output-boundary.ts';

/**
 * Per-archive lock filename placed directly inside the archive root while a download or update is
 * active.
 *
 * Storing the lock inside the archive root itself guarantees that every entry point targeting the
 * same physical directory (`--local`, `--global`, `--output`, `update --local`, `update --output`,
 * and case-insensitive filesystem aliases such as `Foo` vs `foo`) contends on the exact same file.
 */
export const ARCHIVE_LOCK_FILENAME = '.docsdown.lock';

/**
 * Builds a consistent validation error for lock acquisition failures.
 */
const lockError = (message: string): InvalidOptionsError => new InvalidOptionsError({ message });

/**
 * Atomically reserves one archive directory across processes with an exclusive lock file (`flag:
 * 'wx'`), releasing the lock automatically when the enclosing `Scope` closes.
 *
 * Works portably across POSIX and Windows (`O_CREAT | O_EXCL` refuses to follow existing symlinks
 * without relying on POSIX-only `O_NOFOLLOW`), and distinguishes lock contention (`AlreadyExists`)
 * from other filesystem or boundary errors.
 */
export const acquireArchiveLock = (
  archiveDirectory: string,
): Effect.Effect<void, InvalidOptionsError, FileSystem.FileSystem | Scope.Scope> => {
  const resolvedArchive = path.resolve(archiveDirectory);
  const lockPath = path.join(resolvedArchive, ARCHIVE_LOCK_FILENAME);

  return Effect.acquireRelease(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const boundary = yield* makeOutputBoundary(resolvedArchive);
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
