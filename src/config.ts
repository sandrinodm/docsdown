import type { PlatformError } from 'effect';

import { Effect, FileSystem, Option, Schema } from 'effect';
import * as path from 'node:path';

import type { OutputBoundary } from './output-boundary.ts';
import type { ProviderKind, DocumentationDownloadOptions } from './providers.ts';

import { ARCHIVE_LOCK_FILENAME } from './archive-lock.ts';
import { InvalidOptionsError } from './errors.ts';
import { encodeIndentedJsonFile, IndentedJsonText } from './json-text.ts';
import { omitUndefined } from './omit-undefined.ts';
import { makeOutputBoundary } from './output-boundary.ts';

/**
 * Reserved per-archive configuration filename discovered by `docsdown update`.
 */
export const archiveConfigFilename = 'docsdown.json';

/**
 * Hidden configuration filename written by docsdown 0.3 and earlier.
 *
 * It is still discovered so existing archives keep updating, and is replaced by
 * {@link archiveConfigFilename} the next time the archive's configuration is written.
 */
export const legacyArchiveConfigFilename = '.docsdown.json';

/**
 * Regular-file markers that identify a directory as an archive root (including in-progress
 * downloads holding `.docsdown.lock` before `docsdown.json` is written).
 */
const archiveRootMarkerFilenames: ReadonlySet<string> = new Set([
  archiveConfigFilename,
  legacyArchiveConfigFilename,
  ARCHIVE_LOCK_FILENAME,
]);

/**
 * Non-secret crawl settings persisted for repeatable archive updates.
 */
export interface ArchiveDownloadSettings {
  /**
   * Maximum number of simultaneous requests within this archive.
   */
  readonly concurrency: number;

  /**
   * Optional request starts per second and origin.
   */
  readonly requestsPerSecond?: number;

  /**
   * Optional seconds to wait out cooldowns of one origin.
   */
  readonly maxRateLimitWait?: number;

  /**
   * Optional maximum number of Markdown pages selected per run.
   */
  readonly maxPages?: number;

  /**
   * Maximum permitted size for one media response.
   */
  readonly maxMediaBytes: number;

  /**
   * Whether the archive contains only the starting page.
   */
  readonly singlePage: boolean;

  /**
   * Whether successful updates retain stale generated files.
   */
  readonly keepStale: boolean;

  /**
   * Whether request-level progress is printed while updating.
   */
  readonly verbose: boolean;

  /**
   * GitHub paths selected relative to the source URL scope.
   */
  readonly githubPaths: ReadonlyArray<string>;
}

/**
 * Versioned, portable configuration stored at the root of every managed archive.
 */
export interface ArchiveConfig {
  /**
   * Configuration format version.
   */
  readonly schemaVersion: 1;

  /**
   * Starting documentation URL used to recreate the archive.
   */
  readonly source: string;

  /**
   * Provider adapter selected during the original download.
   */
  readonly provider: ProviderKind;

  /**
   * Non-secret options reused by later updates.
   */
  readonly options: ArchiveDownloadSettings;
}

/**
 * One successfully decoded or invalid configuration found during discovery.
 */
export type DiscoveredArchiveConfig =
  | {
      /**
       * Indicates a usable configuration.
       */
      readonly ok: true;

      /**
       * Absolute configuration path.
       */
      readonly path: string;

      /**
       * Validated update configuration.
       */
      readonly config: ArchiveConfig;
    }
  | {
      /**
       * Indicates a configuration that cannot be used.
       */
      readonly ok: false;

      /**
       * Absolute configuration path.
       */
      readonly path: string;

      /**
       * Human-readable parsing or validation error.
       */
      readonly message: string;
    };

/**
 * Whole-number limit that must permit at least one request, page, or byte.
 */
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/**
 * Runtime decoder for untrusted per-archive JSON configuration.
 */
export const ArchiveConfigSchema = Schema.Struct({
  /**
   * Configuration format version; only version 1 exists.
   */
  schemaVersion: Schema.Literal(1),

  /**
   * Starting documentation URL used to recreate the archive.
   */
  source: Schema.NonEmptyString,

  /**
   * Provider adapter selected during the original download.
   */
  provider: Schema.Literals(['website', 'github']),

  /**
   * Non-secret options reused by later updates.
   */
  options: Schema.Struct({
    /**
     * Maximum number of simultaneous requests, at least 1.
     */
    concurrency: PositiveInt,

    /**
     * Optional request rate per origin, above 0 when present.
     */
    requestsPerSecond: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),

    /**
     * Optional cooldown budget in seconds, at least 0 when present.
     */
    maxRateLimitWait: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),

    /**
     * Optional page limit, at least 1 when present.
     */
    maxPages: Schema.optionalKey(PositiveInt),

    /**
     * Maximum size of one media response in bytes, at least 1.
     */
    maxMediaBytes: PositiveInt,

    /**
     * Whether only the starting page is archived.
     */
    singlePage: Schema.Boolean,

    /**
     * Whether stale generated files are kept after an update.
     */
    keepStale: Schema.Boolean,

    /**
     * Whether request-level progress is printed.
     */
    verbose: Schema.Boolean,

    /**
     * GitHub paths selected relative to the source URL scope.
     */
    githubPaths: Schema.Array(Schema.String),
  }),
});

/**
 * Parses and validates one untrusted configuration source.
 */
export const decodeArchiveConfig = (source: string) =>
  Effect.gen(function* () {
    const json = yield* Schema.decodeEffect(IndentedJsonText)(source).pipe(
      Effect.mapError(
        (error) => new InvalidOptionsError({ message: `Invalid JSON: ${error.message}` }),
      ),
    );
    return yield* Schema.decodeUnknownEffect(ArchiveConfigSchema)(json).pipe(
      Effect.mapError(
        (error) => new InvalidOptionsError({ message: `Invalid configuration: ${error.message}` }),
      ),
    );
  });

/**
 * Converts active download options into a token-free portable configuration.
 */
export const makeArchiveConfig = (
  options: DocumentationDownloadOptions,
  provider: ProviderKind,
): ArchiveConfig => ({
  schemaVersion: 1,
  source: options.url,
  provider,
  options: {
    concurrency: options.concurrency,
    ...omitUndefined({
      requestsPerSecond: options.requestsPerSecond,
      maxRateLimitWait: options.maxRateLimitWait,
      maxPages: options.maxPages,
    }),
    maxMediaBytes: options.maxMediaBytes,
    singlePage: options.singlePage,
    keepStale: options.keepStale,
    verbose: options.verbose,
    githubPaths: [...(options.githubPaths ?? [])],
  },
});

/**
 * Writes one deterministic, human-editable archive configuration.
 */
export const writeArchiveConfig = Effect.fn('writeArchiveConfig')(function* (
  rootDirectory: string,
  config: ArchiveConfig,
) {
  const outputBoundary = yield* makeOutputBoundary(rootDirectory);
  const json = yield* encodeIndentedJsonFile(config);
  yield* outputBoundary.writeFile(path.join(rootDirectory, archiveConfigFilename), json);

  // Migrates archives created before the configuration file was renamed.
  yield* outputBoundary.removeFile(path.join(rootDirectory, legacyArchiveConfigFilename));
});

/**
 * Reads and validates one untrusted archive configuration.
 */
export const readArchiveConfig = Effect.fn('readArchiveConfig')(function* (configPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const source = yield* fileSystem.readFileString(configPath);
  return yield* decodeArchiveConfig(source);
});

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
 * Verifies that a legacy `.docsdown.json` entry is absent or a regular file inside the verified
 * boundary so post-download migration cleanup cannot fail on a redirected symlink or directory.
 */
export const verifyLegacyConfigEntry = (
  boundary: OutputBoundary,
  archiveDirectory: string,
): Effect.Effect<void, InvalidOptionsError, FileSystem.FileSystem> => {
  const legacyPath = path.join(archiveDirectory, legacyArchiveConfigFilename);
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const verified = yield* boundary.resolveFile(legacyPath);
    const info = yield* lstatIfPresent(fileSystem, verified);
    if (info !== undefined && info.type !== 'File') {
      return yield* new InvalidOptionsError({
        message: `Archive configuration ${legacyPath} must be a regular file`,
      });
    }

    return yield* Effect.void;
  }).pipe(
    Effect.mapError((error) =>
      error._tag === 'InvalidOptionsError'
        ? error
        : new InvalidOptionsError({ message: error.message }),
    ),
  );
};

/**
 * Archive subdirectories whose files are written from downloaded content.
 */
const generatedDirectories: ReadonlySet<string> = new Set(['content', 'media']);

/**
 * Finds every managed archive configuration beneath an output directory.
 *
 * Discovery does not descend into an archive's generated `content/` and `media/` trees, so remote
 * documentation can never plant a configuration that `docsdown update` would then act on.
 */
export const discoverArchiveConfigs = Effect.fn('discoverArchiveConfigs')(function* (
  outputDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const rootDirectory = path.resolve(outputDirectory);
  if (!(yield* fileSystem.exists(rootDirectory))) {
    return [];
  }

  const outputBoundary = yield* makeOutputBoundary(rootDirectory);
  const configPaths: Array<string> = [];

  /**
   * Checks whether a specific marker filename currently exists as a regular file inside
   * `directory`.
   */
  const hasRegularMarker = (
    directory: string,
    filename: string,
  ): Effect.Effect<boolean, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const safePath = yield* outputBoundary
        .resolveFile(path.join(directory, filename))
        .pipe(Effect.option);
      if (Option.isNone(safePath)) {
        return false;
      }

      const info = yield* lstatIfPresent(fileSystem, safePath.value);
      return info?.type === 'File';
    });

  /**
   * Checks lock-then-config directly on disk so a lock->config handoff between `readDirectory` and
   * `lstat` can never cause discovery to miss both markers and descend into `content/` or
   * `media/`.
   */
  const isLiveArchiveRoot = (
    directory: string,
  ): Effect.Effect<boolean, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      if (yield* hasRegularMarker(directory, ARCHIVE_LOCK_FILENAME)) {
        return true;
      }

      if (yield* hasRegularMarker(directory, archiveConfigFilename)) {
        return true;
      }

      return yield* hasRegularMarker(directory, legacyArchiveConfigFilename);
    });

  /**
   * Walks verified real directories without allowing recursive discovery to follow symlinks.
   */
  const discover = (directory: string): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const entries = yield* fileSystem.readDirectory(directory);
      const verifiedEntries: Array<{
        readonly entry: string;
        readonly safePath: string;
        readonly info: FileSystem.File.Info;
      }> = [];

      for (const entry of entries.toSorted((left, right) => left.localeCompare(right))) {
        // Entries that resolve outside the search root, such as escaping symlinks, are skipped silently.
        const safePath = yield* outputBoundary
          .resolveFile(path.join(directory, entry))
          .pipe(Effect.option);
        if (Option.isNone(safePath)) {
          continue;
        }

        // Transient files (such as atomic-write temporaries) can disappear between readdir and lstat.
        const info = yield* lstatIfPresent(fileSystem, safePath.value);
        if (info === undefined) {
          continue;
        }

        verifiedEntries.push({ entry, safePath: safePath.value, info });
      }

      // Only regular marker files (never a directory named `docsdown.json`) mark an archive root.
      // Re-checking lock-then-config directly closes the handoff window when `.docsdown.lock` is
      // released right after `docsdown.json` is written.
      const isArchiveRoot =
        verifiedEntries.some(
          ({ entry, info }) => info.type === 'File' && archiveRootMarkerFilenames.has(entry),
        ) || (yield* isLiveArchiveRoot(directory));

      // A not-yet-migrated archive may briefly hold both names; the current regular file wins.
      const hasCurrentConfig = verifiedEntries.some(
        ({ entry, info }) => info.type === 'File' && entry === archiveConfigFilename,
      );

      for (const { entry, safePath, info } of verifiedEntries) {
        if (isArchiveRoot && generatedDirectories.has(entry)) {
          continue;
        }

        if (info.type === 'Directory') {
          yield* discover(safePath);
        } else if (
          info.type === 'File' &&
          (entry === archiveConfigFilename ||
            (entry === legacyArchiveConfigFilename && !hasCurrentConfig))
        ) {
          configPaths.push(safePath);
        }
      }
    });
  yield* discover(rootDirectory);

  // Invalid configurations are reported individually instead of stopping discovery.
  return yield* Effect.forEach(configPaths, (configPath) =>
    outputBoundary.readFileString(configPath).pipe(
      Effect.flatMap((source) => decodeArchiveConfig(source)),
      Effect.map((config): DiscoveredArchiveConfig => ({ ok: true, path: configPath, config })),
      Effect.catch((error) =>
        Effect.succeed<DiscoveredArchiveConfig>({
          ok: false,
          path: configPath,
          message: error.message,
        }),
      ),
    ),
  );
});
