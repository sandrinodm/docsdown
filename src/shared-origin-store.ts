import type { FileSystem, PlatformError } from 'effect';

import { Clock, Console, Data, Effect, Option, Schema, Semaphore } from 'effect';
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import type { OriginRecord } from './origin-state.ts';
import type { OriginStore } from './origin-store.ts';

import { encodeIndentedJsonFile } from './json-text.ts';
import { makeOriginRecord, OriginRecordSchema } from './origin-state.ts';
import { makeMemoryOriginStore } from './origin-store.ts';

/**
 * Longest time a waiting crawl goes without noticing a slot freed by another process.
 */
const BUSY_RECHECK_MS = 250;

/**
 * Pause between two attempts to take a lock another process holds.
 */
const LOCK_RETRY_MS = 10;

/**
 * Age after which a lock belongs to a crashed process. Locks are held for a few milliseconds, never
 * during requests or waits.
 */
const STALE_LOCK_MS = 5000;

/**
 * How long to keep trying for a lock before coordination counts as unavailable.
 */
const LOCK_TIMEOUT_MS = 10_000;

/**
 * Permissions of the state directory: other users cannot read which sites were contacted.
 */
const PRIVATE_DIRECTORY_MODE = 0o700;

/**
 * Persisted state of one origin. It holds no paths, queries, headers or response content.
 */
const SharedRecord = Schema.fromJsonString(
  Schema.Struct({
    /**
     * Record format version.
     */
    schemaVersion: Schema.Literal(1),

    /**
     * Origin the record belongs to.
     */
    origin: Schema.String,

    /**
     * Scheduling state.
     */
    record: OriginRecordSchema,
  }),
);

/**
 * Safely decodes a state file another process, or an older version, may have written.
 */
const decodeSharedRecord = Schema.decodeUnknownOption(SharedRecord);

/**
 * State files could not be locked in time.
 */
class SharedStateError extends Data.TaggedError('SharedStateError')<{
  /**
   * Explanation shown in the warning about missing coordination.
   */
  readonly message: string;
}> {}

/**
 * What the shared store needs from its surroundings.
 */
type SharedOriginStoreOptions = {
  /**
   * Filesystem holding the state.
   */
  readonly fileSystem: FileSystem.FileSystem;

  /**
   * Directory shared by all docsdown processes of one user; created when missing.
   */
  readonly directory: string;

  /**
   * Current time in epoch milliseconds.
   */
  readonly now: Effect.Effect<number>;
};

/**
 * Environment the cache location is derived from.
 */
type CacheEnvironment = {
  /**
   * Node platform name.
   */
  readonly platform: string;

  /**
   * Home directory of the user.
   */
  readonly homeDirectory: string;

  /**
   * Process environment variables.
   */
  readonly variables: Readonly<Record<string, string | undefined>>;
};

/**
 * Chooses the directory for shared origin state: `XDG_CACHE_HOME` when it is set to an absolute
 * path, otherwise the platform's per-user cache folder.
 */
export const originStateDirectory = (environment: CacheEnvironment): string => {
  const { platform, homeDirectory, variables } = environment;
  const configured = variables.XDG_CACHE_HOME;
  if (configured !== undefined && path.isAbsolute(configured)) {
    return path.join(configured, 'docsdown', 'origins');
  }

  if (platform === 'darwin') {
    return path.join(homeDirectory, 'Library', 'Caches', 'docsdown', 'origins');
  }

  if (platform === 'win32') {
    const localData = variables.LOCALAPPDATA ?? path.join(homeDirectory, 'AppData', 'Local');
    return path.join(localData, 'docsdown', 'Cache', 'origins');
  }

  return path.join(homeDirectory, '.cache', 'docsdown', 'origins');
};

/**
 * Creates a file that must not exist yet. Succeeds with `false` when another process was faster.
 */
const createExclusively = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.writeFileString(filePath, '', { flag: 'wx' }).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === 'AlreadyExists',
      () => Effect.succeed(false),
    ),
  );

/**
 * Reads when a lock was taken, or `undefined` when it is gone.
 */
const lockTime = (fileSystem: FileSystem.FileSystem, lockPath: string) =>
  fileSystem.stat(lockPath).pipe(
    Effect.map(({ mtime }) => Option.getOrUndefined(mtime)?.getTime()),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * Removes a lock left behind by a crashed process.
 *
 * A marker named after the lock's age lets exactly one process remove it. Checking the age again
 * under the marker protects a lock that was replaced in the meantime.
 */
const breakStaleLock = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  lockPath: string,
) {
  const takenAt = yield* lockTime(fileSystem, lockPath);
  if (takenAt === undefined || (yield* Clock.currentTimeMillis) - takenAt < STALE_LOCK_MS) {
    return;
  }

  const marker = `${lockPath}.${takenAt}`;
  if (!(yield* createExclusively(fileSystem, marker))) {
    return;
  }

  if ((yield* lockTime(fileSystem, lockPath)) === takenAt) {
    yield* fileSystem.remove(lockPath, { force: true });
  }

  yield* fileSystem.remove(marker, { force: true });
});

/**
 * Takes a lock, waiting briefly for other processes.
 */
const takeLock = Effect.fnUntraced(function* (options: SharedOriginStoreOptions, lockPath: string) {
  const { fileSystem, now } = options;
  const startedAt = yield* now;
  while (!(yield* createExclusively(fileSystem, lockPath))) {
    if ((yield* now) - startedAt >= LOCK_TIMEOUT_MS) {
      return yield* new SharedStateError({ message: `${lockPath} stays locked` });
    }

    yield* breakStaleLock(fileSystem, lockPath);
    yield* Effect.sleep(LOCK_RETRY_MS);
  }

  return yield* now;
});

/**
 * Whether a lock taken at `takenAt` may have been given to another process by now.
 */
const isLockLost = (options: SharedOriginStoreOptions, takenAt: number) =>
  Effect.map(options.now, (time) => time - takenAt >= STALE_LOCK_MS);

/**
 * Reads one origin's record. A missing or unreadable record counts as an origin nobody contacted.
 */
const readRecord = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.readFileString(filePath).pipe(
    Effect.map((source) => Option.getOrUndefined(decodeSharedRecord(source))?.record),
    Effect.catchIf(
      (error) => error.reason._tag === 'NotFound',
      () => Effect.undefined,
    ),
    Effect.map((record) => record ?? makeOriginRecord()),
  );

/**
 * Replaces one origin's record in a single rename, so readers never see a partial file.
 */
const writeRecord = Effect.fnUntraced(function* (
  { fileSystem, directory }: SharedOriginStoreOptions,
  filePath: string,
  origin: string,
  record: OriginRecord,
) {
  const temporaryFile = yield* fileSystem.makeTempFileScoped({ directory, suffix: '.tmp' });
  const json = yield* encodeIndentedJsonFile({ schemaVersion: 1, origin, record });
  yield* fileSystem.writeFileString(temporaryFile, json);
  yield* fileSystem.rename(temporaryFile, filePath);
});

/**
 * Updates one origin's state file while holding its lock.
 */
const modifyFile = <A>(
  options: SharedOriginStoreOptions,
  origin: string,
  update: (record: OriginRecord, now: number) => readonly [A, OriginRecord],
): Effect.Effect<readonly [A, OriginRecord], SharedStateError | PlatformError.PlatformError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fileSystem, directory, now } = options;
      const name = createHash('sha256').update(origin).digest('hex');
      const filePath = path.join(directory, `${name}.json`);
      const lockPath = path.join(directory, `${name}.lock`);
      yield* fileSystem.makeDirectory(directory, {
        recursive: true,
        mode: PRIVATE_DIRECTORY_MODE,
      });

      const takenAt = yield* Effect.acquireRelease(takeLock(options, lockPath), (time) =>
        isLockLost(options, time).pipe(
          Effect.flatMap((isLost) =>
            isLost ? Effect.void : fileSystem.remove(lockPath, { force: true }),
          ),
          Effect.ignore,
        ),
      );
      const updated = update(yield* readRecord(fileSystem, filePath), yield* now);
      // A suspended process must not overwrite what others recorded after its lock expired.
      if (yield* isLockLost(options, takenAt)) {
        return yield* new SharedStateError({ message: `The lock ${lockPath} expired` });
      }

      yield* writeRecord(options, filePath, origin, updated[1]);
      return updated;
    }),
  );

/**
 * Shares origin state between all docsdown processes of one user through small locked files.
 *
 * When the files cannot be used, it warns once and continues within this process, starting from the
 * state it saw last.
 */
export const makeSharedOriginStore = (options: SharedOriginStoreOptions): OriginStore => {
  const lastSeen = new Map<string, OriginRecord>();
  const memory = makeMemoryOriginStore(options.now, lastSeen);
  const semaphore = Semaphore.makeUnsafe(1);
  let isAvailable = true;

  return {
    recheckMs: memory.recheckMs,
    busyRecheckMs: BUSY_RECHECK_MS,
    modify: (origin, update) =>
      semaphore.withPermit(
        Effect.suspend(() => {
          if (!isAvailable) {
            return memory.modify(origin, update);
          }

          return modifyFile(options, origin, update).pipe(
            Effect.map(([result, record]) => {
              lastSeen.set(origin, record);
              return result;
            }),
            Effect.catch((error) => {
              isAvailable = false;
              return Console.warn(
                `Rate limits are coordinated within this process only: ${error.message}`,
              ).pipe(Effect.andThen(memory.modify(origin, update)));
            }),
          );
        }),
      ),
  };
};
