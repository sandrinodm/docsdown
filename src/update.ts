import type { Redacted } from 'effect';

import { Effect, Result } from 'effect';
import * as path from 'node:path';

import type { ArchiveConfig } from './config.ts';
import type { DocumentationDownloadOptions } from './providers.ts';

import { acquireArchiveLock } from './archive-lock.ts';
import {
  archiveConfigFilename,
  decodeArchiveConfig,
  discoverArchiveConfigs,
  makeArchiveConfig,
  verifyLegacyConfigEntry,
  writeArchiveConfig,
} from './config.ts';
import { omitUndefined } from './omit-undefined.ts';
import { makeOutputBoundary } from './output-boundary.ts';
import { downloadDocumentation } from './providers.ts';
import { describeDeferral } from './rate-limit-report.ts';

/**
 * Options controlling a recursive update of managed documentation archives.
 */
export interface UpdateDocumentationOptions {
  /**
   * Parent directory searched recursively for archive configurations.
   */
  readonly outputDirectory: string;

  /**
   * Runtime-only GitHub credential, never persisted in archive configuration.
   */
  readonly githubToken?: Redacted.Redacted;
}

/**
 * One configuration or download failure encountered without stopping other updates.
 */
export interface UpdateFailure {
  /**
   * Configuration path associated with the failure.
   */
  readonly configPath: string;

  /**
   * Human-readable parsing, validation, or download failure.
   */
  readonly message: string;
}

/**
 * Aggregate result after every discovered archive has been attempted.
 */
export interface UpdateDocumentationSummary {
  /**
   * Number of configuration files found, including invalid ones.
   */
  readonly configsFound: number;

  /**
   * Number of archives successfully refreshed.
   */
  readonly archivesUpdated: number;

  /**
   * Failures retained after continuing through all other archives.
   */
  readonly failures: ReadonlyArray<UpdateFailure>;
}

/**
 * Reconstructs active download options from one portable archive configuration.
 */
const optionsFromConfig = (
  config: ArchiveConfig,
  configPath: string,
  options: UpdateDocumentationOptions,
): DocumentationDownloadOptions => ({
  url: config.source,
  outputDirectory: path.dirname(configPath),
  provider: config.provider,
  ...config.options,
  ...omitUndefined({ githubToken: options.githubToken }),
});

/**
 * Downloads one archive and writes its token-free update configuration after pages have been
 * produced.
 */
export const downloadAndConfigure = Effect.fn('downloadAndConfigure')(function* (
  options: DocumentationDownloadOptions,
) {
  const summary = yield* downloadDocumentation(options);
  const config = makeArchiveConfig(options, summary.provider);
  yield* writeArchiveConfig(summary.rootDirectory, config);
  return summary;
});

/**
 * Acquires the archive lock, re-reads the verified configuration inside the lock, validates any
 * legacy `.docsdown.json` entry before writing, and refreshes one archive without racing concurrent
 * downloads or updates.
 */
const updateLockedArchive = (configPath: string, options: UpdateDocumentationOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      const archiveDirectory = path.dirname(configPath);
      yield* acquireArchiveLock(archiveDirectory);
      const boundary = yield* makeOutputBoundary(archiveDirectory);
      const source = yield* boundary.readFileString(configPath);
      const config = yield* decodeArchiveConfig(source);
      if (path.basename(configPath) === archiveConfigFilename) {
        yield* verifyLegacyConfigEntry(boundary, archiveDirectory);
      }

      return yield* downloadAndConfigure(optionsFromConfig(config, configPath, options));
    }),
  );

/**
 * Discovers and sequentially refreshes every managed archive beneath one output directory.
 *
 * Individual invalid configurations and failed downloads are reported after all other archives have
 * been attempted.
 */
export const updateDocumentationArchives = Effect.fn('updateDocumentationArchives')(function* (
  options: UpdateDocumentationOptions,
) {
  const discovered = yield* discoverArchiveConfigs(options.outputDirectory);
  const failures: Array<UpdateFailure> = [];
  let archivesUpdated = 0;

  // Archives update one at a time so their individual concurrency limits never multiply.
  for (const entry of discovered) {
    if (!entry.ok) {
      failures.push({ configPath: entry.path, message: entry.message });
      continue;
    }

    const result = yield* Effect.result(updateLockedArchive(entry.path, options));
    if (Result.isFailure(result)) {
      failures.push({ configPath: entry.path, message: result.failure.message });
      continue;
    }

    const summary = result.success;
    const deferral = describeDeferral(summary.rateLimit);
    if (deferral !== undefined) {
      failures.push({ configPath: entry.path, message: deferral });
      continue;
    }

    if (summary.truncated || summary.failures.length > 0 || summary.cleanupFailures > 0) {
      failures.push({
        configPath: entry.path,
        message: `Archive remained partial: ${summary.failures.length} failure(s), ${summary.cleanupFailures} cleanup failure(s), truncated=${summary.truncated}`,
      });
      continue;
    }

    archivesUpdated += 1;
  }

  return {
    configsFound: discovered.length,
    archivesUpdated,
    failures,
  } satisfies UpdateDocumentationSummary;
});
