import type { Exit } from 'effect';
import type * as HttpClientRequest from 'effect/http/HttpClientRequest';
import type * as HttpClientResponse from 'effect/http/HttpClientResponse';

import { Cause, Clock, Console, Duration, Effect, Layer, Option, Stream } from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientError from 'effect/http/HttpClientError';

import type {
  OriginScheduler,
  OriginSchedulerOptions,
  ScheduledResult,
} from './origin-scheduler.ts';
import type { RequestOutcome } from './origin-state.ts';
import type { OriginDeferredError, RetryBudget } from './request-policy.ts';

import { omitUndefined } from './omit-undefined.ts';
import { makeOriginScheduler } from './origin-scheduler.ts';
import {
  CurrentRequestLimits,
  CurrentRequestStrategy,
  CurrentRetryBudget,
} from './request-policy.ts';
import { parseRetryAfter } from './retry-after.ts';

/**
 * Transport resilience applied to every documentation, GitHub, and media request.
 */
export interface HttpResiliencePolicy {
  /**
   * Maximum time allowed for one attempt to receive response headers.
   */
  readonly requestTimeout: Duration.Input;

  /**
   * Number of additional attempts after transient failures and throttled responses together.
   */
  readonly retries: number;

  /**
   * Delay before the first retry; later retries back off exponentially.
   */
  readonly retryBaseDelay: Duration.Input;
}

/**
 * Production policy: patient enough for slow documentation hosts, bounded enough that one stalled
 * request cannot hang an archive run indefinitely.
 */
export const defaultHttpResiliencePolicy: HttpResiliencePolicy = {
  /**
   * Generous single-attempt ceiling for large or slow documentation pages.
   */
  requestTimeout: '30 seconds',

  /**
   * Retries ride out brief outages without multiplying permanent failures.
   */
  retries: 3,

  /**
   * Exponential backoff starting point.
   */
  retryBaseDelay: '500 millis',
};

/**
 * Response statuses that signal a temporary condition worth another attempt after a short backoff.
 *
 * HTTP 500 is deliberately excluded: documentation hosts often answer optional probes such as
 * `page.md` or `llms.txt` with a persistent 500, and retrying those would add seconds of backoff to
 * every page without changing the outcome.
 */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 502, 503, 504]);

/**
 * Status of a response that always pauses its origin.
 */
const TOO_MANY_REQUESTS = 429;

/**
 * Status that pauses its origin only when the server says for how long.
 */
const SERVICE_UNAVAILABLE = 503;

/**
 * Redirect limit of the Fetch standard, which docsdown applies while following redirects itself.
 */
const MAX_REDIRECTS = 20;

/**
 * How long discarding an unwanted response body may take.
 */
const DISCARD_TIMEOUT = '1 second';

/**
 * Returns the budget shared by the current resource, or a fresh one for an independent request.
 */
const currentRetryBudget = Effect.map(
  CurrentRetryBudget,
  (shared): RetryBudget => shared ?? { used: 0 },
);

/**
 * Interprets one finished attempt. Transport failures include attempts that timed out; encoding and
 * invalid-URL failures are deterministic and count as normal, so they are never retried.
 */
const classifyAttempt = (
  exit: Exit.Exit<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
): Effect.Effect<RequestOutcome> =>
  Effect.gen(function* () {
    if (exit._tag === 'Failure') {
      const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      if (error === undefined) {
        return { kind: 'released' };
      }

      return { kind: error.reason._tag === 'TransportError' ? 'transient' : 'normal' };
    }

    const { status, headers } = exit.value;
    const retryAfterMs = parseRetryAfter(
      { retryAfter: headers['retry-after'], date: headers.date },
      yield* Clock.currentTimeMillis,
    );
    if (
      status === TOO_MANY_REQUESTS ||
      (status === SERVICE_UNAVAILABLE && retryAfterMs !== undefined)
    ) {
      return omitUndefined({ kind: 'throttled' as const, status, retryAfterMs });
    }

    return { kind: TRANSIENT_STATUSES.has(status) ? 'transient' : 'normal' };
  });

/**
 * Releases the connection of a response nobody will read. Reading the first chunk is enough,
 * because ending the stream early cancels the rest.
 */
const discardBody = (exit: Exit.Exit<HttpClientResponse.HttpClientResponse, unknown>) =>
  exit._tag === 'Success'
    ? Stream.runHead(exit.value.stream).pipe(Effect.timeout(DISCARD_TIMEOUT), Effect.ignore)
    : Effect.void;

/**
 * Reports a deferral through the HTTP client's own error channel; `deferralOf` recovers it.
 */
const deferredRequest = (
  request: HttpClientRequest.HttpClientRequest,
  deferral: OriginDeferredError,
): HttpClientError.HttpClientError =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      cause: deferral,
      description: deferral.message,
    }),
  });

/**
 * Prints one failed attempt in verbose mode, leaving out the query string.
 */
const reportAttempt = Effect.fnUntraced(function* (
  url: URL,
  outcome: RequestOutcome,
  attempt: number,
  policy: HttpResiliencePolicy,
) {
  const { verbose } = yield* CurrentRequestLimits;
  if (!verbose) {
    return;
  }

  const strategy = yield* CurrentRequestStrategy;
  yield* Console.log(
    `${url.host}  ${url.pathname}  ${strategy}  ${outcome.kind} on attempt ${attempt} of ${policy.retries + 1}`,
  );
});

/**
 * Sends one request through the scheduler, repeating it while its retry budget lasts.
 *
 * Throttled requests wait for their origin; other temporary failures back off on their own. When
 * the last attempt is still throttled the origin is deferred, and any other final failure is
 * returned unchanged so callers can report its status.
 */
const sendScheduled = Effect.fnUntraced(function* (
  scheduler: OriginScheduler,
  policy: HttpResiliencePolicy,
  request: HttpClientRequest.HttpClientRequest,
  attempt: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
) {
  if (!URL.canParse(request.url)) {
    return yield* attempt;
  }

  const url = new URL(request.url);
  const budget = yield* currentRetryBudget;
  let isThrottledRetry = false;
  for (;;) {
    const result: ScheduledResult<
      HttpClientResponse.HttpClientResponse,
      HttpClientError.HttpClientError
    > = yield* scheduler
      .run({ origin: url.origin, isThrottledRetry, attempt, classify: classifyAttempt })
      .pipe(Effect.mapError((deferral) => deferredRequest(request, deferral)));
    const { exit, outcome } = result;
    if (outcome.kind === 'normal' || outcome.kind === 'released') {
      return yield* exit;
    }

    yield* reportAttempt(url, outcome, budget.used + 1, policy);
    isThrottledRetry = outcome.kind === 'throttled';
    if (budget.used >= policy.retries) {
      if (!isThrottledRetry) {
        return yield* exit;
      }

      yield* discardBody(exit);
      return yield* deferredRequest(request, yield* scheduler.defer(url.origin));
    }

    yield* discardBody(exit);

    const backoff = Duration.times(
      Duration.fromInputUnsafe(policy.retryBaseDelay),
      2 ** budget.used,
    );
    budget.used += 1;
    if (!isThrottledRetry) {
      yield* Effect.sleep(backoff);
    }
  }
});

/**
 * Adds a timeout to every attempt, admits each one through the origin scheduler and retries
 * temporary failures within one budget per resource.
 *
 * Redirects are followed here rather than by `fetch`, so the scheduler sees every hop. Credentials
 * are dropped when a redirect leaves the origin, as `fetch` does.
 */
export const withResilience = (
  client: HttpClient.HttpClient,
  scheduler: OriginScheduler,
  policy: HttpResiliencePolicy = defaultHttpResiliencePolicy,
): HttpClient.HttpClient =>
  client.pipe(
    HttpClient.transform((response, request) =>
      Effect.timeoutOrElse(response, {
        duration: policy.requestTimeout,
        /**
         * Reports a stalled attempt as a retryable transport failure for the timed-out request.
         */
        orElse: () =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: `No response within ${Duration.format(Duration.fromInputUnsafe(policy.requestTimeout))}`,
              }),
            }),
          ),
      }).pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' })),
    ),
    HttpClient.transform((attempt, request) => sendScheduled(scheduler, policy, request, attempt)),
    HttpClient.followRedirects(MAX_REDIRECTS),
    // Every hop of one resource spends the same retry budget.
    HttpClient.transformResponse((response) =>
      Effect.gen(function* () {
        const budget = yield* currentRetryBudget;
        return yield* Effect.provideService(response, CurrentRetryBudget, budget);
      }),
    ),
  );

/**
 * Replaces the ambient `HttpClient` with its resilient variant for every downstream request. All of
 * them share one origin scheduler, which leaves its origins when the layer closes.
 */
export const resilientHttpClientLayer = (
  policy: HttpResiliencePolicy = defaultHttpResiliencePolicy,
  options: OriginSchedulerOptions = {},
): Layer.Layer<HttpClient.HttpClient, never, HttpClient.HttpClient> =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const scheduler = yield* Effect.acquireRelease(
        makeOriginScheduler(options),
        ({ close }) => close,
      );
      return withResilience(yield* HttpClient.HttpClient, scheduler, policy);
    }),
  );
