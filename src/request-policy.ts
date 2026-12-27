import type { Semaphore } from 'effect';

import { Context, Data, Predicate } from 'effect';
import * as HttpClientError from 'effect/http/HttpClientError';

/**
 * Seconds one invocation waits out cooldowns of one origin unless `--max-rate-limit-wait` is given.
 */
export const DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS = 300;

/**
 * Milliseconds in one second.
 */
const MS_PER_SECOND = 1000;

/**
 * A request that did not run, or ran and was throttled, because its origin is paused for longer
 * than this invocation waits.
 */
export class OriginDeferredError extends Data.TaggedError('OriginDeferredError')<{
  /**
   * Paused origin.
   */
  readonly origin: string;

  /**
   * Earliest moment the origin accepts requests again, in epoch milliseconds.
   */
  readonly retryAt: number;

  /**
   * Whether the wait budget was too small or every attempt was throttled.
   */
  readonly reason: 'wait-budget' | 'attempts';
}> {
  /**
   * Explanation used wherever the deferral surfaces as an ordinary failure.
   */
  override get message(): string {
    return `Rate limited by ${this.origin} until ${new Date(this.retryAt).toISOString()}`;
  }
}

/**
 * Rate-limit bookkeeping of one archive run.
 */
export type RequestActivity = {
  /**
   * Responses that paused an origin.
   */
  throttledResponses: number;

  /**
   * Milliseconds spent waiting for cooldowns to end.
   */
  cooldownMs: number;

  /**
   * Origins given up on, by origin.
   */
  readonly deferred: Map<string, OriginDeferredError>;
};

/**
 * Starts empty rate-limit bookkeeping.
 */
export const makeRequestActivity = (): RequestActivity => ({
  throttledResponses: 0,
  cooldownMs: 0,
  deferred: new Map(),
});

/**
 * Limits of the archive run a request belongs to.
 */
export type RequestLimits = {
  /**
   * Most requests that may wait for one origin's response at the same time.
   */
  readonly concurrency: number;

  /**
   * Request starts per second and origin; `undefined` leaves normal traffic unpaced.
   */
  readonly requestsPerSecond: number | undefined;

  /**
   * Longest total cooldown to wait out per origin, in milliseconds.
   */
  readonly maxRateLimitWaitMs: number;

  /**
   * Whether every failed attempt is printed.
   */
  readonly verbose: boolean;

  /**
   * Bookkeeping the scheduler updates.
   */
  readonly activity: RequestActivity;

  /**
   * Counts the work still queued, shown while waiting; `undefined` counts waiting requests.
   */
  readonly queued: (() => number) | undefined;

  /**
   * Cooldowns an earlier run left behind: epoch milliseconds by origin.
   */
  readonly knownCooldowns: ReadonlyMap<string, number>;
};

/**
 * Limits applied to requests of the current fiber. Archive runs replace the unrestricted default.
 */
export const CurrentRequestLimits = Context.Reference<RequestLimits>('docsdown/RequestLimits', {
  /**
   * No concurrency cap or pacing, and the standard wait budget.
   */
  defaultValue: () => ({
    concurrency: Number.MAX_SAFE_INTEGER,
    requestsPerSecond: undefined,
    maxRateLimitWaitMs: DEFAULT_MAX_RATE_LIMIT_WAIT_SECONDS * MS_PER_SECOND,
    verbose: false,
    activity: makeRequestActivity(),
    queued: undefined,
    knownCooldowns: new Map(),
  }),
});

/**
 * Additional attempts already spent on one logical resource.
 */
export type RetryBudget = {
  /**
   * Retries used so far.
   */
  used: number;
};

/**
 * Retry budget shared by every request of the current resource; `undefined` gives each request its
 * own.
 */
export const CurrentRetryBudget = Context.Reference<RetryBudget | undefined>(
  'docsdown/RetryBudget',
  {
    /**
     * Requests are independent unless a caller groups them.
     */
    defaultValue: () => undefined,
  },
);

/**
 * Permit held by the current fiber, given back while it waits for a paused origin so that work for
 * other origins can use it.
 */
export const CurrentExecutionPermit = Context.Reference<Semaphore.Semaphore | undefined>(
  'docsdown/ExecutionPermit',
  {
    /**
     * Most requests hold no permit.
     */
    defaultValue: () => undefined,
  },
);

/**
 * Name of the acquisition strategy behind the current request, shown in verbose output.
 */
export const CurrentRequestStrategy = Context.Reference<string>('docsdown/RequestStrategy', {
  /**
   * Requests that are not a page representation, such as media.
   */
  defaultValue: () => 'direct',
});

/**
 * Recognizes deferrals among errors raised by docsdown.
 */
const isOriginDeferredError = (error: unknown): error is OriginDeferredError =>
  Predicate.isTagged(error, 'OriginDeferredError');

/**
 * Returns the deferral behind a failed request, or `undefined` for every other error.
 */
export const deferralOf = (error: unknown): OriginDeferredError | undefined => {
  const cause =
    HttpClientError.isHttpClientError(error) && error.reason._tag === 'TransportError'
      ? error.reason.cause
      : error;
  return isOriginDeferredError(cause) ? cause : undefined;
};

/**
 * Converts whole or fractional seconds to milliseconds.
 */
export const secondsToMs = (seconds: number): number => seconds * MS_PER_SECOND;
