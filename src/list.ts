import type { PlatformError } from 'effect';

import { Effect, FileSystem, Option, Schema } from 'effect';
import * as path from 'node:path';

import type { ArchiveConfig } from './config.ts';
import type { DestinationScope, ListDestinationTarget } from './destination.ts';
import type { OutputBoundaryError } from './output-boundary.ts';
import type { ProviderKind } from './providers.ts';
import type { RateLimitReport } from './rate-limit-report.ts';

import { discoverArchiveConfigs } from './config.ts';
import { encodeIndentedJsonFile } from './json-text.ts';
import { omitUndefined } from './omit-undefined.ts';
import { makeOutputBoundary } from './output-boundary.ts';

/**
 * Latest-attempt manifest filename read beside `docsdown.json` to report sync status and counts.
 */
const MANIFEST_FILENAME = 'manifest.json';

/**
 * Generated Markdown subdirectory inside every archive root, exposed for direct search commands.
 */
const CONTENT_DIRECTORY = 'content';

/**
 * C0 and C1 terminal control characters escaped before printing untrusted metadata to a terminal.
 */
// oxlint-disable-next-line eslint/no-control-regex -- Escaping terminal control bytes prevents forged lines and ANSI injection.
const TERMINAL_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Deterministic display order across scopes so local project archives appear before global ones.
 */
const SCOPE_ORDER: Readonly<Record<DestinationScope, number>> = {
  /**
   * Project-local `.docs` archives appear first.
   */
  local: 0,

  /**
   * User-global `~/.docsdown` archives follow local ones.
   */
  global: 1,

  /**
   * Explicit custom-path archives appear last.
   */
  custom: 2,
};

/**
 * Sync status reported for one discovered archive.
 */
export type ListedArchiveStatus = 'success' | 'partial' | 'missing-manifest' | 'invalid-manifest';

/**
 * Structured summary of one discovered documentation archive for humans and coding agents.
 */
export type ListedArchive = {
  /**
   * Archive folder basename (for example `orpc` or `sindresorhus-p-map`).
   */
  readonly name: string;

  /**
   * Storage scope from which this archive was discovered.
   */
  readonly scope: DestinationScope;

  /**
   * Absolute path to the archive root directory.
   */
  readonly path: string;

  /**
   * Absolute path to the archive's `content/` directory for direct search tools such as `rg`.
   */
  readonly contentPath: string;

  /**
   * Absolute path to the archive's `docsdown.json` (or legacy `.docsdown.json`) file.
   */
  readonly configPath: string;

  /**
   * Absolute path to the archive's `manifest.json` file.
   */
  readonly manifestPath: string;

  /**
   * Original documentation or GitHub URL recorded in `docsdown.json`.
   */
  readonly source: string;

  /**
   * Provider adapter recorded in `docsdown.json`.
   */
  readonly provider: ProviderKind;

  /**
   * ISO-8601 timestamp of the most recent download from `manifest.json`, or `null` when absent.
   */
  readonly lastSyncedAt: string | null;

  /**
   * Latest recorded run status, `missing-manifest` when `manifest.json` does not exist, or
   * `invalid-manifest` when it is unreadable, redirected, or malformed.
   */
  readonly status: ListedArchiveStatus;

  /**
   * Number of pages saved in the latest run, or `null` without a valid manifest.
   */
  readonly pagesDownloaded: number | null;

  /**
   * Number of LLM discovery indexes saved in the latest run, or `null` without a valid manifest.
   */
  readonly indexesDownloaded: number | null;

  /**
   * Number of media files saved in the latest run, or `null` without a valid manifest.
   */
  readonly mediaDownloaded: number | null;

  /**
   * Whether the latest run stopped early at `--max-pages` or a truncated GitHub tree.
   */
  readonly truncated: boolean | null;

  /**
   * Total recorded download and cleanup failures in the latest manifest, or `null` without a valid
   * manifest.
   */
  readonly failures: number | null;

  /**
   * How rate limits affected the latest run, present when they did.
   */
  readonly rateLimit?: RateLimitReport;
};

/**
 * Invalid archive configuration discovered during listing without aborting other entries.
 */
export type InvalidListedArchive = {
  /**
   * Storage scope where the invalid configuration was found.
   */
  readonly scope: DestinationScope;

  /**
   * Absolute path to the invalid configuration file.
   */
  readonly configPath: string;

  /**
   * Human-readable parsing or validation error.
   */
  readonly message: string;
};

/**
 * Complete inventory returned by `docsdown list`.
 */
export type ArchiveListSummary = {
  /**
   * Output format version for machine consumers using `--json`.
   */
  readonly schemaVersion: 1;

  /**
   * Valid discovered archives sorted deterministically by scope, name, and path.
   */
  readonly archives: ReadonlyArray<ListedArchive>;

  /**
   * Broken `docsdown.json` files discovered alongside valid archives.
   */
  readonly invalid: ReadonlyArray<InvalidListedArchive>;
};

/**
 * Minimal subset of `manifest.json` required to report sync timestamps, status, and totals.
 */
const ManifestSummarySchema = Schema.fromJsonString(
  Schema.Struct({
    /**
     * Completion status of the latest run.
     */
    status: Schema.Literals(['success', 'partial']),

    /**
     * ISO-8601 completion timestamp of the latest run.
     */
    downloadedAt: Schema.NonEmptyString,

    /**
     * Number of saved documentation pages.
     */
    pagesDownloaded: Schema.Finite,

    /**
     * Optional number of saved discovery indexes (omitted by manifests written before index
     * support).
     */
    indexesDownloaded: Schema.optionalKey(Schema.Finite),

    /**
     * Number of saved media files.
     */
    mediaDownloaded: Schema.Finite,

    /**
     * Whether the crawl stopped early.
     */
    truncated: Schema.Boolean,

    /**
     * Recorded page, media, or transport failures from the latest run.
     */
    failures: Schema.Array(Schema.Unknown),

    /**
     * Optional rate-limit outcome, recorded when a server throttled the run.
     */
    rateLimit: Schema.optionalKey(
      Schema.Struct({
        /**
         * Responses that paused an origin.
         */
        throttledResponses: Schema.Finite,

        /**
         * Milliseconds spent waiting for cooldowns.
         */
        cooldownMs: Schema.Finite,

        /**
         * Work left for later.
         */
        pending: Schema.Finite,

        /**
         * ISO-8601 time the first paused origin reopens.
         */
        earliestRetryAt: Schema.NullOr(Schema.String),

        /**
         * Whether `docsdown resume` can continue.
         */
        resumable: Schema.Boolean,
      }),
    ),

    /**
     * Optional stale-file cleanup report containing any cleanup failures that made the run partial.
     */
    cleanup: Schema.optionalKey(
      Schema.Struct({
        /**
         * Stale-file cleanup failures recorded during finalization.
         */
        failures: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      }),
    ),
  }),
);

/**
 * Decoded subset of `manifest.json` read for one archive entry.
 */
type ManifestSummary = typeof ManifestSummarySchema.Type;

/**
 * Outcome of inspecting one archive's `manifest.json` through its verified boundary.
 */
type ManifestInspection =
  | {
      /**
       * Manifest was read and decoded successfully.
       */
      readonly state: 'ok';

      /**
       * Validated manifest metadata.
       */
      readonly manifest: ManifestSummary;
    }
  | {
      /**
       * No `manifest.json` exists in the archive directory.
       */
      readonly state: 'missing';
    }
  | {
      /**
       * `manifest.json` exists but is corrupt, unreadable, or redirected outside the archive.
       */
      readonly state: 'invalid';
    };

/**
 * Safely decodes one manifest string into summary metadata without throwing on malformed JSON.
 */
const decodeManifestSummary = Schema.decodeUnknownOption(ManifestSummarySchema);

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
 * Inspects `manifest.json` inside an archive's verified filesystem boundary using `lstat`,
 * distinguishing absent manifests from corrupt, non-regular (such as FIFOs or symlinks), or
 * unreadable ones.
 */
const inspectManifestSummary = (
  archiveDirectory: string,
  manifestPath: string,
): Effect.Effect<ManifestInspection, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const boundary = yield* makeOutputBoundary(archiveDirectory);
    const verified = yield* boundary.resolveFile(manifestPath);
    const info = yield* lstatIfPresent(fileSystem, verified);
    if (info === undefined) {
      return { state: 'missing' as const };
    }

    if (info.type !== 'File') {
      return { state: 'invalid' as const };
    }

    const source = yield* boundary.readFileString(manifestPath);
    const parsed = decodeManifestSummary(source);
    if (Option.isNone(parsed)) {
      return { state: 'invalid' as const };
    }

    return { state: 'ok' as const, manifest: parsed.value };
  }).pipe(Effect.orElseSucceed((): ManifestInspection => ({ state: 'invalid' })));

/**
 * Sorts listed archives deterministically by scope priority, folder name, and full path.
 */
const compareArchives = (left: ListedArchive, right: ListedArchive): number => {
  const scopeDiff = SCOPE_ORDER[left.scope] - SCOPE_ORDER[right.scope];
  if (scopeDiff !== 0) {
    return scopeDiff;
  }

  const nameDiff = left.name.localeCompare(right.name);
  if (nameDiff !== 0) {
    return nameDiff;
  }

  return left.path.localeCompare(right.path);
};

/**
 * Combines a validated archive configuration with its inspected manifest sync metadata.
 */
const buildListedArchive = (
  scope: DestinationScope,
  configPath: string,
  config: ArchiveConfig,
  inspection: ManifestInspection,
): ListedArchive => {
  const archiveDirectory = path.dirname(configPath);
  const manifestPath = path.join(archiveDirectory, MANIFEST_FILENAME);
  if (inspection.state !== 'ok') {
    return {
      name: path.basename(archiveDirectory),
      scope,
      path: archiveDirectory,
      contentPath: path.join(archiveDirectory, CONTENT_DIRECTORY),
      configPath,
      manifestPath,
      source: config.source,
      provider: config.provider,
      lastSyncedAt: null,
      status: inspection.state === 'missing' ? 'missing-manifest' : 'invalid-manifest',
      pagesDownloaded: null,
      indexesDownloaded: null,
      mediaDownloaded: null,
      truncated: null,
      failures: null,
    };
  }

  const { manifest } = inspection;
  const cleanupFailures = manifest.cleanup?.failures?.length ?? 0;
  return {
    name: path.basename(archiveDirectory),
    scope,
    path: archiveDirectory,
    contentPath: path.join(archiveDirectory, CONTENT_DIRECTORY),
    configPath,
    manifestPath,
    source: config.source,
    provider: config.provider,
    lastSyncedAt: manifest.downloadedAt,
    status: manifest.status,
    pagesDownloaded: manifest.pagesDownloaded,
    indexesDownloaded: manifest.indexesDownloaded ?? 0,
    mediaDownloaded: manifest.mediaDownloaded,
    truncated: manifest.truncated,
    failures: manifest.failures.length + cleanupFailures,
    ...omitUndefined({ rateLimit: manifest.rateLimit }),
  };
};

/**
 * Discovers every managed archive across the requested destination roots and enriches each with
 * sync metadata from `manifest.json`.
 */
export const listDocumentationArchives = (
  targets: ReadonlyArray<ListDestinationTarget>,
): Effect.Effect<
  ArchiveListSummary,
  PlatformError.PlatformError | OutputBoundaryError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const archives: Array<ListedArchive> = [];
    const invalid: Array<InvalidListedArchive> = [];

    for (const target of targets) {
      const discovered = yield* discoverArchiveConfigs(target.rootDirectory);
      for (const entry of discovered) {
        if (!entry.ok) {
          invalid.push({
            scope: target.scope,
            configPath: entry.path,
            message: entry.message,
          });
          continue;
        }

        const archiveDirectory = path.dirname(entry.path);
        const inspection = yield* inspectManifestSummary(
          archiveDirectory,
          path.join(archiveDirectory, MANIFEST_FILENAME),
        );
        archives.push(buildListedArchive(target.scope, entry.path, entry.config, inspection));
      }
    }

    return {
      schemaVersion: 1,
      archives: archives.toSorted(compareArchives),
      invalid,
    } satisfies ArchiveListSummary;
  });

/**
 * Escapes control characters and newlines before writing untrusted metadata to a terminal so
 * archive values cannot forge lines or emit ANSI escape sequences.
 */
const sanitizeTerminalText = (value: string): string =>
  value.replaceAll(TERMINAL_CONTROL_PATTERN, (char) => {
    if (char === '\n') {
      return String.raw`\n`;
    }

    if (char === '\r') {
      return String.raw`\r`;
    }

    if (char === '\t') {
      return String.raw`\t`;
    }

    return `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });

/**
 * Formats one archive's sync status line for human-readable CLI output.
 */
const formatSyncLine = (archive: ListedArchive): string => {
  if (archive.status === 'missing-manifest') {
    return '  Last synced: unknown (manifest missing)';
  }

  if (archive.lastSyncedAt === null) {
    return '  Last synced: unknown (manifest invalid or unreadable)';
  }

  const details: Array<string> = [
    archive.status,
    `${archive.pagesDownloaded} page(s)`,
    `${archive.indexesDownloaded} index(es)`,
    `${archive.mediaDownloaded} media`,
  ];
  if (archive.truncated) {
    details.push('truncated');
  }

  if (archive.failures) {
    details.push(`${archive.failures} failure(s)`);
  }

  if (archive.rateLimit && archive.rateLimit.pending > 0) {
    details.push(`${archive.rateLimit.pending} pending after a rate limit`);
  }

  return `  Last synced: ${sanitizeTerminalText(archive.lastSyncedAt)} (${details.join(', ')})`;
};

/**
 * Formats an {@link ArchiveListSummary} into a readable multi-line report for terminal output.
 */
export const formatArchiveList = (summary: ArchiveListSummary): string => {
  if (summary.archives.length === 0 && summary.invalid.length === 0) {
    return 'No documentation archives found.';
  }

  const blocks: Array<string> = [];
  for (const archive of summary.archives) {
    blocks.push(
      [
        `[${archive.scope}] ${sanitizeTerminalText(archive.name)}`,
        `  Path: ${sanitizeTerminalText(archive.path)}`,
        `  Content: ${sanitizeTerminalText(archive.contentPath)}`,
        `  Source: ${sanitizeTerminalText(archive.source)} (${archive.provider})`,
        formatSyncLine(archive),
      ].join('\n'),
    );
  }

  if (summary.invalid.length > 0) {
    const lines = summary.invalid.map(
      (entry) =>
        `  [${entry.scope}] ${sanitizeTerminalText(entry.configPath)}: ${sanitizeTerminalText(entry.message)}`,
    );
    blocks.push(['Invalid configurations:', ...lines].join('\n'));
  }

  return blocks.join('\n\n');
};

/**
 * Encodes an {@link ArchiveListSummary} as formatted JSON for machine consumers (`--json`).
 */
export const encodeArchiveListJson = (summary: ArchiveListSummary): Effect.Effect<string> =>
  encodeIndentedJsonFile(summary).pipe(Effect.map((json) => json.trimEnd()));
