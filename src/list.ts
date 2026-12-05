import type { FileSystem, PlatformError } from 'effect';

import { Effect, Option, Schema } from 'effect';
import * as path from 'node:path';

import type { ArchiveConfig } from './config.ts';
import type { DestinationScope, ListDestinationTarget } from './destination.ts';
import type { OutputBoundaryError } from './output-boundary.ts';
import type { ProviderKind } from './providers.ts';

import { discoverArchiveConfigs } from './config.ts';
import { encodeIndentedJsonFile } from './json-text.ts';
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
export type ListedArchiveStatus = 'success' | 'partial' | 'missing-manifest';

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
   * Latest recorded run status, or `missing-manifest` when `manifest.json` is absent or unreadable.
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
   * Count of failed items recorded in the latest manifest, or `null` without a valid manifest.
   */
  readonly failures: number | null;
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
     * Recorded failures from the latest run.
     */
    failures: Schema.Array(Schema.Unknown),
  }),
);

/**
 * Safely decodes one manifest string into summary metadata without throwing on malformed JSON.
 */
const decodeManifestSummary = Schema.decodeUnknownOption(ManifestSummarySchema);

/**
 * Reads and decodes `manifest.json` from inside an archive's verified filesystem boundary.
 */
const readManifestSummary = (archiveDirectory: string, manifestPath: string) =>
  makeOutputBoundary(archiveDirectory).pipe(
    Effect.flatMap((boundary) => boundary.readFileString(manifestPath)),
    Effect.map((source) => Option.getOrUndefined(decodeManifestSummary(source))),
    Effect.orElseSucceed(() => undefined),
  );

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
 * Decoded subset of `manifest.json` read for one archive entry.
 */
type ManifestSummary = typeof ManifestSummarySchema.Type;

/**
 * Combines a validated archive configuration with optional manifest sync metadata.
 */
const buildListedArchive = (
  scope: DestinationScope,
  configPath: string,
  config: ArchiveConfig,
  manifest: ManifestSummary | undefined,
): ListedArchive => {
  const archiveDirectory = path.dirname(configPath);
  const manifestPath = path.join(archiveDirectory, MANIFEST_FILENAME);
  if (manifest === undefined) {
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
      status: 'missing-manifest',
      pagesDownloaded: null,
      indexesDownloaded: null,
      mediaDownloaded: null,
      truncated: null,
      failures: null,
    };
  }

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
    failures: manifest.failures.length,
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
        const manifest = yield* readManifestSummary(
          archiveDirectory,
          path.join(archiveDirectory, MANIFEST_FILENAME),
        );
        archives.push(buildListedArchive(target.scope, entry.path, entry.config, manifest));
      }
    }

    return {
      schemaVersion: 1,
      archives: archives.toSorted(compareArchives),
      invalid,
    } satisfies ArchiveListSummary;
  });

/**
 * Formats one archive's sync status line for human-readable CLI output.
 */
const formatSyncLine = (archive: ListedArchive): string => {
  if (archive.status === 'missing-manifest') {
    return '  Last synced: never (manifest missing)';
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

  return `  Last synced: ${archive.lastSyncedAt} (${details.join(', ')})`;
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
        `[${archive.scope}] ${archive.name}`,
        `  Path: ${archive.path}`,
        `  Content: ${archive.contentPath}`,
        `  Source: ${archive.source} (${archive.provider})`,
        formatSyncLine(archive),
      ].join('\n'),
    );
  }

  if (summary.invalid.length > 0) {
    const lines = summary.invalid.map(
      (entry) => `  [${entry.scope}] ${entry.configPath}: ${entry.message}`,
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
