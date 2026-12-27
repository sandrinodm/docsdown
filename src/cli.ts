#!/usr/bin/env node
import { NodeHttpClient, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Console, Data, Effect, FileSystem, Layer, Option, Redacted } from 'effect';
import { Argument, CliError, Command, Flag } from 'effect/cli';
import { homedir } from 'node:os';

import type { DownloadSummary } from './providers.ts';
import type { UpdateDocumentationSummary } from './update.ts';

import { archiveConfigFilename } from './config.ts';
import {
  acquireDownloadDestination,
  expandHomePath,
  GLOBAL_DOCS_DIRECTORY,
  LOCAL_DOCS_DIRECTORY,
  resolveListTargets,
  resolveUpdateDestination,
} from './destination.ts';
import { InvalidOptionsError } from './errors.ts';
import { defaultHttpResiliencePolicy, resilientHttpClientLayer } from './http.ts';
import { encodeArchiveListJson, formatArchiveList, listDocumentationArchives } from './list.ts';
import { omitUndefined } from './omit-undefined.ts';
import { packageVersion } from './package.ts';
import { describeDeferral } from './rate-limit-report.ts';
import { DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS } from './request-policy.ts';
import { resumeArchive } from './resume.ts';
import { makeSharedOriginStore, originStateDirectory } from './shared-origin-store.ts';
import { downloadAndConfigure, updateDocumentationArchives } from './update.ts';

/**
 * Bytes in one megabyte, which converts `--max-media-mb` into the byte limit the downloader uses.
 */
const BYTES_PER_MEGABYTE = 1024 * 1024;

/**
 * Required starting URL accepted by the root command.
 */
const urlArgument = Argument.String('url').pipe(
  Argument.withDescription('Documentation URL or path to download'),
);

/**
 * Targets the project-local `.docs` collection directory.
 */
const localFlag = Flag.Boolean('local').pipe(
  Flag.withAlias('l'),
  Flag.withDefault(false),
  Flag.withoutNegation,
  Flag.withDescription(`Use the local ./${LOCAL_DOCS_DIRECTORY} directory`),
);

/**
 * Targets the user-global `~/.docsdown` collection directory.
 */
const globalFlag = Flag.Boolean('global').pipe(
  Flag.withAlias('g'),
  Flag.withDefault(false),
  Flag.withoutNegation,
  Flag.withDescription(`Use the global ~/${GLOBAL_DOCS_DIRECTORY} directory`),
);

/**
 * Optional exact destination directory for one custom archive.
 */
const outputFlag = Flag.String('output').pipe(
  Flag.withAlias('o'),
  Flag.optional,
  Flag.withDescription('Custom exact archive destination directory'),
);

/**
 * Optional archive folder name override for `--local` and `--global` downloads.
 */
const nameFlag = Flag.String('name').pipe(
  Flag.withAlias('n'),
  Flag.optional,
  Flag.withDescription('Archive folder name beneath --local or --global'),
);

/**
 * Optional parent directory searched recursively for managed archives by maintenance subcommands.
 */
const searchOutputFlag = Flag.String('output').pipe(
  Flag.withAlias('o'),
  Flag.optional,
  Flag.withDescription('Custom directory searched recursively for managed archives'),
);

/**
 * Switches `docsdown list` output to machine-readable JSON for agents and scripts.
 */
const jsonFlag = Flag.Boolean('json').pipe(
  Flag.withDefault(false),
  Flag.withoutNegation,
  Flag.withDescription('Print discovered archives as JSON'),
);

/**
 * Shared request concurrency for page batches, discovery probes, and media downloads.
 */
const concurrencyFlag = Flag.Int('concurrency').pipe(
  Flag.withAlias('c'),
  Flag.withDefault(2),
  Flag.withDescription('Maximum number of simultaneous page, discovery index, and media downloads'),
);

/**
 * Optional request rate for sites that need steady, slow traffic.
 */
const requestsPerSecondFlag = Flag.Finite('requests-per-second').pipe(
  Flag.optional,
  Flag.withDescription(
    'Optional limit for request starts per second and origin, such as 0.5; omitted sends requests unpaced',
  ),
);

/**
 * Optional cap on the time spent waiting for rate limits to end.
 */
const maxRateLimitWaitFlag = Flag.Int('max-rate-limit-wait').pipe(
  Flag.optional,
  Flag.withDescription(
    `Seconds to wait out rate limits of one origin before saving a partial archive (default ${DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS}); 0 never waits`,
  ),
);

/**
 * Optional crawl ceiling for callers that intentionally want a partial archive.
 */
const maxPagesFlag = Flag.Int('max-pages').pipe(
  Flag.optional,
  Flag.withDescription(
    'Optional limit for the number of pages to crawl; omitted downloads the full scope',
  ),
);

/**
 * Per-media response limit expressed in megabytes for human-friendly CLI input.
 */
const maxMediaMbFlag = Flag.Int('max-media-mb').pipe(
  Flag.withDefault(100),
  Flag.withDescription('Skip individual media files larger than this size'),
);

/**
 * Opt-out from link traversal for one-page archival workflows.
 */
const singlePageFlag = Flag.Boolean('single-page').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Download only the supplied URL instead of its documentation subtree'),
);

/**
 * Opt-out from digest-aware stale-file cleanup after successful crawls.
 */
const keepStaleFlag = Flag.Boolean('keep-stale').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Keep files that disappeared since the previous successful crawl'),
);

/**
 * Enables request-level progress instead of the default page-level completion messages.
 */
const verboseFlag = Flag.Boolean('verbose').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Show probes, page fetches, and skipped media'),
);

/**
 * Source adapter policy; automatic mode recognizes GitHub repository URLs.
 */
const providerFlag = Flag.Literals('provider', ['auto', 'website', 'github']).pipe(
  Flag.withDefault('auto'),
  Flag.withDescription('Source provider'),
);

/**
 * Repeatable repository-relative path selection for focused GitHub archives.
 */
const includeFlag = Flag.String('include').pipe(
  Flag.atLeast(0),
  Flag.withDescription(
    'GitHub folder to include, relative to the URL scope; repeat for multiple folders',
  ),
);

/**
 * Optional GitHub credential read from the environment and redacted before it reaches any other
 * module.
 *
 * An empty variable is treated as absent so `GITHUB_TOKEN= docsdown ...` behaves like an
 * unauthenticated run.
 */
const githubToken = Config.option(Config.Redacted('GITHUB_TOKEN')).pipe(
  Config.map((token) => Option.filter(token, (value) => Redacted.value(value).length > 0)),
  Config.map((token) => Option.getOrUndefined(token)),
);

/**
 * Download that saved a partial archive because its source stayed rate limited.
 */
class IncompleteDownloadError extends Data.TaggedError('IncompleteDownloadError')<{
  /**
   * Explanation shown after the download summary.
   */
  readonly message: string;
}> {}

/**
 * Aggregate outcome of an update run in which at least one archive stayed partial or failed.
 */
class IncompleteUpdateError extends Data.TaggedError('IncompleteUpdateError')<{
  /**
   * Summary line shown after the per-archive failure report.
   */
  readonly message: string;
}> {}

/**
 * Presents expected failures as a concise CLI message instead of a stack trace.
 *
 * Domain errors already carry user-facing messages; defects keep their full diagnostic report.
 */
const asUserError = <A, R>(effect: Effect.Effect<A, { readonly message: string }, R>) =>
  Effect.mapError(
    effect,
    (error) => new CliError.UserError({ cause: error, userMessage: error.message }),
  );

/**
 * Prints the outcome of one documentation archive download.
 */
const printDownloadSummary = (summary: DownloadSummary) =>
  Effect.gen(function* () {
    yield* Console.log('');
    yield* Console.log(
      `Saved ${summary.pagesDownloaded} page(s), ${summary.indexesDownloaded} discovery index(es), and ${summary.mediaDownloaded} media file(s).`,
    );
    yield* Console.log(`Archive: ${summary.rootDirectory}`);
    yield* Console.log(`Provider: ${summary.provider}`);
    if (summary.filesRemoved > 0) {
      yield* Console.log(
        `Removed ${summary.filesRemoved} stale file(s) from the previous archive.`,
      );
    }

    if (summary.filesPreserved > 0) {
      yield* Console.log(`Preserved ${summary.filesPreserved} locally modified stale file(s).`);
    }

    if (summary.cleanupFailures > 0) {
      yield* Console.log(
        `${summary.cleanupFailures} stale file(s) could not be cleaned; see manifest.json.`,
      );
    }

    if (summary.truncated) {
      yield* Console.log('The crawl reached --max-pages; stale files were not cleaned.');
    }

    if (summary.failures.length > 0) {
      yield* Console.log(
        `${summary.failures.length} item(s) could not be downloaded; see manifest.json.`,
      );
    }
  });

/**
 * Fails a download that left work behind because of a rate limit; succeeds otherwise.
 */
const failDeferredDownload = (
  summary: DownloadSummary,
): Effect.Effect<void, IncompleteDownloadError> => {
  const deferral = describeDeferral(summary);
  return deferral === undefined
    ? Effect.void
    : Effect.fail(new IncompleteDownloadError({ message: deferral }));
};

/**
 * Fails an update run that found no archives or could not refresh all of them; succeeds otherwise.
 */
const failIncompleteUpdate = (
  summary: UpdateDocumentationSummary,
  outputDirectory: string,
): Effect.Effect<void, InvalidOptionsError | IncompleteUpdateError> => {
  if (summary.configsFound === 0) {
    return Effect.fail(
      new InvalidOptionsError({
        message: `No ${archiveConfigFilename} files found beneath ${outputDirectory}`,
      }),
    );
  }

  if (summary.failures.length > 0) {
    return Effect.fail(
      new IncompleteUpdateError({
        message: `${summary.failures.length} archive update(s) failed`,
      }),
    );
  }

  return Effect.void;
};

/**
 * Root download command requiring an explicit `--local`, `--global`, or `--output` destination.
 */
const downloadCommand = Command.make('docsdown', {
  url: urlArgument,
  local: localFlag,
  global: globalFlag,
  outputDirectory: outputFlag,
  name: nameFlag,
  concurrency: concurrencyFlag,
  requestsPerSecond: requestsPerSecondFlag,
  maxRateLimitWait: maxRateLimitWaitFlag,
  maxPages: maxPagesFlag,
  maxMediaMb: maxMediaMbFlag,
  singlePage: singlePageFlag,
  keepStale: keepStaleFlag,
  verbose: verboseFlag,
  provider: providerFlag,
  include: includeFlag,
}).pipe(
  Command.withHandler(
    ({
      url,
      local,
      global,
      outputDirectory,
      name,
      concurrency,
      requestsPerSecond,
      maxRateLimitWait,
      maxPages,
      maxMediaMb,
      singlePage,
      keepStale,
      verbose,
      provider,
      include,
    }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const destination = yield* acquireDownloadDestination({
            url,
            provider,
            local,
            global,
            ...omitUndefined({
              outputDirectory: Option.getOrUndefined(outputDirectory),
              name: Option.getOrUndefined(name),
            }),
          });
          const token = yield* githubToken;
          const summary = yield* downloadAndConfigure({
            url,
            outputDirectory: destination.outputDirectory,
            concurrency,
            maxMediaBytes: maxMediaMb * BYTES_PER_MEGABYTE,
            singlePage,
            keepStale,
            verbose,
            provider,
            githubPaths: include,
            ...omitUndefined({
              requestsPerSecond: Option.getOrUndefined(requestsPerSecond),
              maxRateLimitWait: Option.getOrUndefined(maxRateLimitWait),
              maxPages: Option.getOrUndefined(maxPages),
              githubToken: token,
            }),
          });
          yield* printDownloadSummary(summary);
          return yield* failDeferredDownload(summary);
        }),
      ).pipe(asUserError),
  ),
  Command.withDescription(
    'Download a documentation path as local Markdown, preferring native Markdown and preserving media. Choose one of --local, --global, or --output <directory>.',
  ),
);

/**
 * Maintenance subcommand that refreshes all configured archives under the chosen destination root.
 */
const updateCommand = Command.make(
  'update',
  { local: localFlag, global: globalFlag, outputDirectory: searchOutputFlag },
  ({ local, global, outputDirectory }) =>
    Effect.gen(function* () {
      const searchDirectory = yield* resolveUpdateDestination({
        local,
        global,
        ...omitUndefined({ outputDirectory: Option.getOrUndefined(outputDirectory) }),
      });
      const token = yield* githubToken;
      const summary = yield* updateDocumentationArchives({
        outputDirectory: searchDirectory,
        ...omitUndefined({ githubToken: token }),
      });
      yield* Console.log('');
      yield* Console.log(
        `Updated ${summary.archivesUpdated} of ${summary.configsFound} configured archive(s).`,
      );
      for (const failure of summary.failures) {
        yield* Console.log(`Failed ${failure.configPath}: ${failure.message}`);
      }

      return yield* failIncompleteUpdate(summary, searchDirectory);
    }).pipe(asUserError),
).pipe(
  Command.withDescription(
    'Refresh every configured documentation archive beneath --local, --global, or --output',
  ),
);

/**
 * Exact archive directory continued by `docsdown resume`.
 */
const resumeOutputFlag = Flag.String('output').pipe(
  Flag.withAlias('o'),
  Flag.withDescription('Exact directory of the archive to continue'),
);

/**
 * Recovery subcommand that continues one website download stopped by a rate limit or interruption.
 */
const resumeCommand = Command.make(
  'resume',
  { outputDirectory: resumeOutputFlag },
  ({ outputDirectory }) =>
    Effect.gen(function* () {
      const summary = yield* resumeArchive(yield* expandHomePath(outputDirectory));
      yield* printDownloadSummary(summary);
      return yield* failDeferredDownload(summary);
    }).pipe(asUserError),
).pipe(
  Command.withDescription(
    'Continue one website download that was interrupted or stopped by a rate limit, using its original options',
  ),
);

/**
 * Discovery subcommand that lists installed documentation archives, their paths, and sync metadata.
 */
const listCommand = Command.make(
  'list',
  { local: localFlag, global: globalFlag, outputDirectory: searchOutputFlag, json: jsonFlag },
  ({ local, global, outputDirectory, json }) =>
    Effect.gen(function* () {
      const targets = yield* resolveListTargets({
        local,
        global,
        ...omitUndefined({ outputDirectory: Option.getOrUndefined(outputDirectory) }),
      });
      const summary = yield* listDocumentationArchives(targets);
      if (json) {
        yield* Console.log(yield* encodeArchiveListJson(summary));
        return;
      }

      yield* Console.log(formatArchiveList(summary));
    }).pipe(asUserError),
).pipe(
  Command.withDescription(
    'List installed documentation archives, paths, and last sync status across local and global folders (or one custom --output directory; --output cannot be combined with --local or --global)',
  ),
);

/**
 * Public CLI command supporting direct downloads, managed updates, resuming, and archive discovery.
 */
export const cli = downloadCommand.pipe(
  Command.withSubcommands([updateCommand, resumeCommand, listCommand]),
);

/**
 * Fetch-based HTTP with per-request timeouts, retries, and rate limits shared with other docsdown
 * processes of this user.
 */
const HttpLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = originStateDirectory({
      platform: process.platform,
      homeDirectory: homedir(),
      variables: process.env,
    });
    return resilientHttpClientLayer(defaultHttpResiliencePolicy, {
      makeStore: (now) => makeSharedOriginStore({ fileSystem, directory, now }),
    });
  }),
).pipe(Layer.provide([NodeHttpClient.layerFetch, NodeServices.layer]));

/**
 * Production adapters for filesystem, terminal, and HTTP.
 */
const MainLayer = Layer.mergeAll(NodeServices.layer, HttpLayer);

Command.run(cli, { version: packageVersion }).pipe(Effect.provide(MainLayer), NodeRuntime.runMain);
