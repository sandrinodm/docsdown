import type { Duration } from 'effect';
import type { HttpClientError } from 'effect/http/HttpClientError';

import { NodeServices } from '@effect/platform-node';
import { Clock, Effect, Fiber, FileSystem, Layer } from 'effect';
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
 * File operations of the current test file that have not finished.
 */
let activeFileOperations = 0;

/**
 * Counts an operation for as long as it runs.
 */
const whileCounted = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    activeFileOperations += 1;
    return Effect.ensuring(
      operation,
      Effect.sync(() => {
        activeFileOperations -= 1;
      }),
    );
  });

/**
 * Counts an operation that also works with files when its scope closes, such as removing a
 * temporary file. Finalizers run in reverse order, so the two added here enclose that cleanup.
 */
const whileCountedWithCleanup = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let isCleaningUp = false;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activeFileOperations -= isCleaningUp ? 1 : 0;
      }),
    );
    const result = yield* whileCounted(operation);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        isCleaningUp = true;
        activeFileOperations += 1;
      }),
    );
    return result;
  });

/**
 * Real Node services whose file operations, as far as docsdown uses them, {@link runToCompletion}
 * waits for before it moves the test clock, so slow disks cannot change simulated times.
 */
export const observedNodeServices = Layer.provideMerge(
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fileSystem) => ({
      ...fileSystem,
      exists: (...args) => whileCounted(fileSystem.exists(...args)),
      lstat: (...args) => whileCounted(fileSystem.lstat(...args)),
      makeDirectory: (...args) => whileCounted(fileSystem.makeDirectory(...args)),
      makeTempFileScoped: (...args) =>
        whileCountedWithCleanup(fileSystem.makeTempFileScoped(...args)),
      open: (...args) => whileCountedWithCleanup(fileSystem.open(...args)),
      readDirectory: (...args) => whileCounted(fileSystem.readDirectory(...args)),
      readFile: (...args) => whileCounted(fileSystem.readFile(...args)),
      readFileString: (...args) => whileCounted(fileSystem.readFileString(...args)),
      realPath: (...args) => whileCounted(fileSystem.realPath(...args)),
      remove: (...args) => whileCounted(fileSystem.remove(...args)),
      rename: (...args) => whileCounted(fileSystem.rename(...args)),
      stat: (...args) => whileCounted(fileSystem.stat(...args)),
      writeFile: (...args) => whileCounted(fileSystem.writeFile(...args)),
      writeFileString: (...args) => whileCounted(fileSystem.writeFileString(...args)),
    })),
  ),
  NodeServices.layer,
);

/**
 * Event loop turns without file activity after which the simulated work only waits for the clock.
 */
const QUIET_TURNS = 3;

/**
 * Waits for one turn of the event loop, so callbacks of finished I/O run.
 */
const nextTurn = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    }),
);

/**
 * Waits until the simulated work has no file operation left to finish.
 */
const settleIo = Effect.gen(function* () {
  let quietTurns = 0;
  while (quietTurns < QUIET_TURNS) {
    yield* nextTurn;
    quietTurns = activeFileOperations > 0 ? 0 : quietTurns + 1;
  }
});

/**
 * Most clock steps before work counts as stuck.
 */
const MAX_STEPS = 5000;

/**
 * Advances the test clock step by step until `fiber` finishes. The work must use
 * {@link observedNodeServices}, so its file operations settle between two steps.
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
