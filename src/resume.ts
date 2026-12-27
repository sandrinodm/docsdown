import { Console, Effect, FileSystem, Option, Schema } from 'effect';
import * as path from 'node:path';

import type { OutputBoundary } from './output-boundary.ts';
import type { ResumeCheckpoint } from './resume-checkpoint.ts';

import { acquireArchiveLock } from './archive-lock.ts';
import { archiveConfigFilename, decodeArchiveConfig, writeArchiveConfig } from './config.ts';
import { downloadSite } from './downloader.ts';
import { InvalidOptionsError } from './errors.ts';
import { IndentedJsonText } from './json-text.ts';
import { contentDigest, RESUME_CHECKPOINT_FILENAME } from './manifest.ts';
import { makeOutputBoundary } from './output-boundary.ts';
import { isInScope, normalizeUrl, scopePathFor } from './paths.ts';
import { requeueMissingFiles, ResumeCheckpointSchema } from './resume-checkpoint.ts';

/**
 * Saved files verified at the same time.
 */
const VERIFICATION_CONCURRENCY = 8;

/**
 * Explains why an archive cannot be resumed and what to do instead.
 */
const cannotResume = (directory: string, reason: string): InvalidOptionsError =>
  new InvalidOptionsError({
    message: `Cannot resume ${directory}: ${reason}. Run docsdown update for a full refresh, or download the documentation again.`,
  });

/**
 * Reads the checkpoint and checks that its scope matches its source.
 */
const readCheckpoint = Effect.fnUntraced(function* (boundary: OutputBoundary) {
  const { rootDirectory } = boundary;

  /**
   * Rejects a checkpoint this version cannot continue.
   */
  const incompatible = (reason: string) =>
    cannotResume(rootDirectory, `${RESUME_CHECKPOINT_FILENAME} is not compatible (${reason})`);
  const source = yield* boundary.readFileString(
    path.join(rootDirectory, RESUME_CHECKPOINT_FILENAME),
  );
  const checkpoint = yield* Schema.decodeEffect(IndentedJsonText)(source).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ResumeCheckpointSchema)),
    Effect.mapError((error) => incompatible(error.message)),
  );
  const { config, scopePath, pendingPages } = checkpoint;
  const startUrl = yield* Effect.try({
    try: () => normalizeUrl(config.source),
    catch: () => incompatible('its source is not a URL'),
  });
  const hasMatchingScope =
    config.provider === 'website' &&
    scopePathFor(startUrl) === scopePath &&
    pendingPages.every(({ url }) => isInScope(new URL(url), startUrl, scopePath));
  if (!hasMatchingScope) {
    return yield* incompatible('its pages do not belong to its source');
  }

  return checkpoint;
});

/**
 * Checks that the archive still belongs to the source of its checkpoint. Returns whether it has a
 * configuration, which an interrupted first download does not.
 */
const verifyArchiveConfig = Effect.fnUntraced(function* (
  boundary: OutputBoundary,
  checkpoint: ResumeCheckpoint,
) {
  const configPath = path.join(boundary.rootDirectory, archiveConfigFilename);
  if (!(yield* boundary.exists(configPath))) {
    return false;
  }

  const config = yield* boundary
    .readFileString(configPath)
    .pipe(Effect.flatMap(decodeArchiveConfig));
  const { source } = checkpoint.config;
  if (config.provider !== 'website' || !isSameSource(config.source, source)) {
    return yield* cannotResume(
      boundary.rootDirectory,
      `${archiveConfigFilename} names the source ${config.source}, but the unfinished download is for ${source}`,
    );
  }

  return true;
});

/**
 * Returns whether two sources name the same start page. A malformed source matches nothing.
 */
const isSameSource = (left: string, right: string): boolean =>
  Option.liftThrowable(() => normalizeUrl(left).href === normalizeUrl(right).href)().pipe(
    Option.getOrElse(() => false),
  );

/**
 * Compares every saved file with its recorded digest. Missing files are queued again; locally
 * edited files are kept and reported.
 */
const verifySavedFiles = Effect.fnUntraced(function* (
  boundary: OutputBoundary,
  checkpoint: ResumeCheckpoint,
) {
  const missing = new Set<string>();
  yield* Effect.forEach(
    checkpoint.files,
    ({ file }) =>
      Effect.gen(function* () {
        const destination = path.join(boundary.rootDirectory, ...file.path.split('/'));
        if (!(yield* boundary.exists(destination))) {
          missing.add(file.path);
          return;
        }

        const content = yield* boundary.readFile(destination);
        if (contentDigest(content) !== file.sha256) {
          yield* Console.log(`Kept ${file.path}: it was edited since it was downloaded`);
        }
      }),
    { concurrency: VERIFICATION_CONCURRENCY, discard: true },
  );
  if (missing.size > 0) {
    yield* Console.log(`Downloading ${missing.size} missing file(s) again`);
  }

  return requeueMissingFiles(checkpoint, missing);
});

/**
 * Continues the unfinished website download in exactly one archive directory with its original
 * options, a new wait budget and new retries, and returns the summary of the combined archive.
 *
 * Fails with an `InvalidOptionsError` when the directory has no checkpoint, or one that cannot be
 * used. An existing `docsdown.json` is left as it is.
 */
export const resumeArchive = Effect.fn('resumeArchive')(function* (outputDirectory: string) {
  const rootDirectory = path.resolve(outputDirectory);
  const fileSystem = yield* FileSystem.FileSystem;
  // Checked before locking, because taking the lock creates the directory.
  if (!(yield* fileSystem.exists(path.join(rootDirectory, RESUME_CHECKPOINT_FILENAME)))) {
    return yield* cannotResume(
      rootDirectory,
      `it has no ${RESUME_CHECKPOINT_FILENAME}, so there is no unfinished website download`,
    );
  }

  yield* acquireArchiveLock(rootDirectory);

  const boundary = yield* makeOutputBoundary(rootDirectory);
  const saved = yield* readCheckpoint(boundary);
  const hasConfig = yield* verifyArchiveConfig(boundary, saved);
  const checkpoint = yield* verifySavedFiles(boundary, saved);
  const { config } = checkpoint;
  yield* Console.log(`Resuming ${config.source}  ${checkpoint.pages.length} pages saved`);

  const summary = yield* downloadSite(
    { ...config.options, url: config.source, outputDirectory: rootDirectory },
    checkpoint,
  );
  if (!hasConfig) {
    yield* writeArchiveConfig(rootDirectory, config);
  }

  return summary;
}, Effect.scoped);
