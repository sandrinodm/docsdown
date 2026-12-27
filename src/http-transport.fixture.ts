import type { HttpClientError } from 'effect/http/HttpClientError';

import { Clock, Effect, Fiber, Layer } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import { TestClock } from 'effect/testing';

import type { HttpResiliencePolicy } from './http.ts';
import type { OriginSchedulerOptions } from './origin-scheduler.ts';

import { defaultHttpResiliencePolicy, resilientHttpClientLayer } from './http.ts';

/**
 * One request as the simulated server received it.
 */
export type RecordedRequest = {
  /**
   * Start time on the test clock, in seconds.
   */
  readonly at: number;

  /**
   * Origin the request was sent to.
   */
  readonly origin: string;

  /**
   * Path and query of the request.
   */
  readonly path: string;

  /**
   * Requested representation.
   */
  readonly accept: string;

  /**
   * Credential sent along, if any.
   */
  readonly authorization: string | undefined;
};

/**
 * Answers one simulated request; `index` counts all requests from 0.
 */
export type TransportHandler = (
  request: RecordedRequest,
  index: number,
) => Response | Effect.Effect<Response, HttpClientError>;

/**
 * Builds an HTTP client that answers from memory, so tests control time with `TestClock` and read
 * exact request start times from `requests`.
 */
export const simulatedTransport = (handler: TransportHandler) => {
  const requests: Array<RecordedRequest> = [];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const recorded: RecordedRequest = {
        at: (yield* Clock.currentTimeMillis) / 1000,
        origin: url.origin,
        path: `${url.pathname}${url.search}`,
        accept: request.headers.accept ?? '',
        authorization: request.headers.authorization,
      };
      const answer = handler(recorded, requests.push(recorded) - 1);
      const response = Effect.isEffect(answer) ? yield* answer : answer;
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  return {
    requests,

    /**
     * Resilient client on top of the simulated server and a test clock, without random jitter.
     */
    layer: (
      options: OriginSchedulerOptions = {},
      policy: HttpResiliencePolicy = defaultHttpResiliencePolicy,
    ) =>
      resilientHttpClientLayer(policy, { jitter: Effect.succeed(0), ...options }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provideMerge(TestClock.layer()),
      ),
  };
};

/**
 * A 429 response, with `Retry-After` when `retryAfter` is given.
 */
export const tooManyRequests = (retryAfter?: string, headers: Record<string, string> = {}) =>
  new Response('slow down', {
    status: 429,
    headers: retryAfter === undefined ? headers : { ...headers, 'retry-after': retryAfter },
  });

/**
 * A successful Markdown response.
 */
export const markdown = (body: string) =>
  new Response(body, { headers: { 'content-type': 'text/markdown' } });

/**
 * Lets callbacks of finished I/O run before the test clock moves on.
 */
const settleIo = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    }),
);

/**
 * Advances the test clock second by second until `fiber` finishes, letting real I/O such as body
 * reads and file writes settle in between. Fails when the work takes more than `limitSeconds`.
 */
export const runToCompletion = <A, E>(fiber: Fiber.Fiber<A, E>, limitSeconds = 3600) =>
  Effect.gen(function* () {
    for (let elapsed = 0; elapsed < limitSeconds && !fiber.pollUnsafe(); elapsed += 1) {
      yield* settleIo;
      yield* TestClock.adjust('1 second');
    }

    return yield* fiber.pollUnsafe() ? Fiber.join(fiber) : Effect.die('The work never finished');
  });
