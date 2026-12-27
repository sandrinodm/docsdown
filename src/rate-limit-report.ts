import { Console, Effect } from 'effect';
import * as path from 'node:path';

import type { RequestActivity } from './request-policy.ts';

/**
 * How rate limits affected one run.
 */
export type RateLimitReport = {
  /**
   * Responses that paused an origin.
   */
  readonly throttledResponses: number;

  /**
   * Milliseconds the run waited for cooldowns to end.
   */
  readonly cooldownMs: number;

  /**
   * Known pages, lookups and media left for later because their origin stayed paused.
   */
  readonly pending: number;

  /**
   * ISO-8601 time the first paused origin accepts requests again, or `null` when nothing is
   * pending.
   */
  readonly earliestRetryAt: string | null;

  /**
   * Whether `docsdown resume` can continue the pending work.
   */
  readonly resumable: boolean;
};

/**
 * Summarizes how rate limits affected a run with `pending` unfinished items, or returns `undefined`
 * when they did not. `isResumable` tells whether a checkpoint covers the unfinished items.
 */
export const summarizeRateLimits = (
  { throttledResponses, cooldownMs, deferred }: RequestActivity,
  pending: number,
  isResumable: boolean,
): RateLimitReport | undefined => {
  if (throttledResponses === 0 && deferred.size === 0) {
    return undefined;
  }

  const retryTimes = [...deferred.values()].map(({ retryAt }) => retryAt);
  return {
    throttledResponses,
    cooldownMs: Math.round(cooldownMs),
    pending: deferred.size === 0 ? 0 : pending,
    earliestRetryAt: deferred.size === 0 ? null : new Date(Math.min(...retryTimes)).toISOString(),
    resumable: deferred.size > 0 && isResumable,
  };
};

/**
 * Path characters that need no quoting in a shell.
 */
const PLAIN_PATH_PATTERN = /^[\w./\\:-]+$/u;

/**
 * Returns the command that continues the archive in `rootDirectory`, with the path relative to the
 * working directory when it lies beneath it.
 */
export const resumeCommand = (rootDirectory: string): string => {
  const relative = path.relative(process.cwd(), rootDirectory);
  const isBeneath = !relative.startsWith('..') && !path.isAbsolute(relative);
  const shown = isBeneath ? `./${relative}` : rootDirectory;
  return `docsdown resume --output ${PLAIN_PATH_PATTERN.test(shown) ? shown : JSON.stringify(shown)}`;
};

/**
 * Explains what a rate limit left unfinished in the archive at `rootDirectory` and how to continue,
 * or returns `undefined` when nothing is pending.
 */
export const describeDeferral = ({
  rateLimit,
  rootDirectory,
}: {
  /**
   * Rate-limit outcome of the run.
   */
  readonly rateLimit?: RateLimitReport;

  /**
   * Absolute archive directory.
   */
  readonly rootDirectory: string;
}): string | undefined => {
  if (!rateLimit || rateLimit.earliestRetryAt === null) {
    return undefined;
  }

  const outcome = `Archive remained partial: ${rateLimit.pending} item(s) deferred by a rate limit until ${rateLimit.earliestRetryAt}`;
  return rateLimit.resumable ? `${outcome}\nResume with ${resumeCommand(rootDirectory)}` : outcome;
};

/**
 * Tells the user once per paused origin why work was left over.
 */
export const announceDeferrals = (
  { deferred }: RequestActivity,
  pagesSaved: number,
  pending: number,
): Effect.Effect<void> =>
  Effect.forEach(
    deferred.values(),
    ({ origin, reason }) => {
      const cause = reason === 'wait-budget' ? 'Wait budget exceeded' : 'Still rate limited';
      return Console.log(
        `${new URL(origin).host}  ${cause}  ${pagesSaved} pages saved  ${pending} pending`,
      );
    },
    { discard: true },
  );
