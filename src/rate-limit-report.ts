import { Console, Effect } from 'effect';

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
 * when they did not.
 */
export const summarizeRateLimits = (
  { throttledResponses, cooldownMs, deferred }: RequestActivity,
  pending: number,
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
    resumable: false,
  };
};

/**
 * Explains what a rate limit left unfinished, or returns `undefined` when nothing is pending.
 */
export const describeDeferral = (report: RateLimitReport | undefined): string | undefined =>
  report && report.earliestRetryAt !== null
    ? `Archive remained partial: ${report.pending} item(s) deferred by a rate limit until ${report.earliestRetryAt}`
    : undefined;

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
