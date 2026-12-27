import type { Duration } from 'effect';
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
  /**
   * Resilient client on top of the simulated server, without random jitter. Each layer schedules
   * its requests like a separate process.
   */
  const clientLayer = (
    options: OriginSchedulerOptions = {},
    policy: HttpResiliencePolicy = defaultHttpResiliencePolicy,
  ) =>
    resilientHttpClientLayer(policy, { jitter: Effect.succeed(0), ...options }).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    );
  return {
    requests,
    clientLayer,

    /**
     * The same client together with the test clock it runs on.
     */
    layer: () => clientLayer().pipe(Layer.provideMerge(TestClock.layer())),
  };
};

/**
 * A 429 response, with `Retry-After` when `retryAfter` is given.
 */
export const tooManyRequests = (
  retryAfter?: string,
  headers: Record<string, string> = {},
): Response =>
  new Response('slow down', {
    status: 429,
    headers: retryAfter === undefined ? headers : { ...headers, 'retry-after': retryAfter },
  });

/**
 * A successful Markdown response.
 */
export const markdown = (body: string): Response =>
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
 * Most clock steps before work counts as stuck.
 */
const MAX_STEPS = 5000;

/**
 * Advances the test clock step by step until `fiber` finishes, letting real I/O such as body reads
 * and file writes settle in between.
 */
export const runToCompletion = <A, E>(
  fiber: Fiber.Fiber<A, E>,
  step: Duration.Input = '1 second',
) =>
  Effect.gen(function* () {
    for (let steps = 0; steps < MAX_STEPS && !fiber.pollUnsafe(); steps += 1) {
      yield* settleIo;
      yield* TestClock.adjust(step);
    }

    return yield* fiber.pollUnsafe() ? Fiber.join(fiber) : Effect.die('The work never finished');
  });
