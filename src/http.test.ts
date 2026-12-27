import type { RequestListener } from 'node:http';

import { NodeHttpClient } from '@effect/platform-node';
import { Effect, Fiber, Layer } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientError from 'effect/http/HttpClientError';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import { TestClock } from 'effect/testing';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { HttpResiliencePolicy } from './http.ts';
import type { RequestLimits } from './request-policy.ts';

import {
  markdown,
  runToCompletion,
  simulatedTransport,
  tooManyRequests,
} from './http-transport.fixture.ts';
import { resilientHttpClientLayer } from './http.ts';
import {
  CurrentRequestLimits,
  CurrentRetryBudget,
  deferralOf,
  makeRequestActivity,
} from './request-policy.ts';

/**
 * Fast retry policy whose timeout is generous enough that a slow test machine never triggers an
 * unintended retry.
 */
const testPolicy: HttpResiliencePolicy = {
  requestTimeout: '10 seconds',
  retries: 2,
  retryBaseDelay: '1 millis',
};

/**
 * Same retry policy with a short timeout for exercising stalled requests.
 */
const stallPolicy: HttpResiliencePolicy = { ...testPolicy, requestTimeout: '100 millis' };

/**
 * Site the simulated transport serves.
 */
const SITE = 'https://docs.example.com';

/**
 * Servers closed after each test.
 */
const closers: Array<() => Promise<void>> = [];

const listen = async (handler: RequestListener) => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing test server address');
  }

  closers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  return `http://127.0.0.1:${address.port}`;
};

const get = (url: string, policy: HttpResiliencePolicy = testPolicy) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.get(url);
    return { status: response.status, body: yield* response.text };
  }).pipe(
    Effect.provide(resilientHttpClientLayer(policy).pipe(Layer.provide(NodeHttpClient.layerFetch))),
  );

/**
 * Requests a page and returns its body.
 */
const text = (url: string) => HttpClient.get(url).pipe(Effect.flatMap((response) => response.text));

/**
 * Limits of a simulated crawl.
 */
const limits = (overrides: Partial<RequestLimits> = {}): RequestLimits => ({
  concurrency: 2,
  requestsPerSecond: undefined,
  maxRateLimitWaitMs: 300_000,
  verbose: false,
  activity: makeRequestActivity(),
  queued: undefined,
  knownCooldowns: new Map(),
  ...overrides,
});

/**
 * Silences and captures progress messages.
 */
const captureLog = () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  return () => log.mock.calls.map((call) => call.join(' '));
};

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('resilient HTTP client', () => {
  it('passes successful responses through the production policy unchanged', async () => {
    let attempts = 0;
    const origin = await listen((_request, response) => {
      attempts += 1;
      response.writeHead(200).end('ok');
    });

    const defaultLayer = resilientHttpClientLayer().pipe(Layer.provide(NodeHttpClient.layerFetch));
    const result = await text(`${origin}/page`).pipe(
      Effect.provide(defaultLayer),
      Effect.runPromise,
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(1);
  });

  it('retries transient responses until one succeeds', async () => {
    let attempts = 0;
    const origin = await listen((_request, response) => {
      attempts += 1;
      if (attempts < 3) {
        response.writeHead(503).end('busy');
      } else {
        response.writeHead(200).end('ready');
      }
    });
    expect(await get(`${origin}/page`).pipe(Effect.runPromise)).toEqual({
      status: 200,
      body: 'ready',
    });
    expect(attempts).toBe(3);
  });

  it('returns the final transient response after exhausting retries', async () => {
    let attempts = 0;
    const origin = await listen((_request, response) => {
      attempts += 1;
      response.writeHead(503).end('busy');
    });
    expect(await get(`${origin}/page`).pipe(Effect.runPromise)).toEqual({
      status: 503,
      body: 'busy',
    });
    expect(attempts).toBe(3);
  });

  it.each([403, 404, 500])('does not retry HTTP %i responses', async (status) => {
    let attempts = 0;
    const origin = await listen((_request, response) => {
      attempts += 1;
      response.writeHead(status).end('permanent');
    });
    expect(await get(`${origin}/page`).pipe(Effect.runPromise)).toEqual({
      status,
      body: 'permanent',
    });
    expect(attempts).toBe(1);
  });

  it('shares one retry budget between retryable responses and transport failures', async () => {
    let attempts = 0;
    const origin = await listen((request, response) => {
      attempts += 1;
      if (attempts === 1) {
        response.writeHead(503).end('busy');
      } else {
        request.socket.destroy();
      }
    });
    const error = await get(`${origin}/page`).pipe(Effect.flip, Effect.runPromise);
    expect(error).toMatchObject({ _tag: 'HttpClientError', reason: { _tag: 'TransportError' } });
    expect(deferralOf(error)).toBeUndefined();
    expect(attempts).toBe(3);
  });

  it('times out stalled attempts and reports a transport error once retries are exhausted', async () => {
    let attempts = 0;
    const origin = await listen(() => {
      attempts += 1;
    });
    const error = await get(`${origin}/stalled`, stallPolicy).pipe(Effect.flip, Effect.runPromise);
    expect(error).toMatchObject({ _tag: 'HttpClientError', reason: { _tag: 'TransportError' } });
    expect(error.message).toContain('No response within 100ms');
    expect(attempts).toBe(3);
  });

  it('reports invalid URLs without retrying them', async () => {
    const error = await get('http://[').pipe(Effect.flip, Effect.runPromise);
    expect(error).toMatchObject({ reason: { _tag: 'InvalidUrlError' } });
  });

  it('fails at once when a request cannot be encoded', async () => {
    const { layer, requests } = simulatedTransport(() =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.EncodeError({ request: HttpClientRequest.get(SITE) }),
        }),
      ),
    );
    const error = await text(SITE).pipe(Effect.flip, Effect.provide(layer()), Effect.runPromise);
    expect(error.reason._tag).toBe('EncodeError');
    expect(requests).toHaveLength(1);
  });

  it('follows redirects and reports the final URL', async () => {
    const origin = await listen((request, response) => {
      if (request.url === '/old') {
        response.writeHead(302, { location: '/new' }).end();
      } else {
        response.writeHead(200).end('moved');
      }
    });
    const url = await HttpClient.get(`${origin}/old`).pipe(
      Effect.map((response) => response.url),
      Effect.provide(resilientHttpClientLayer().pipe(Layer.provide(NodeHttpClient.layerFetch))),
      Effect.runPromise,
    );
    expect(url).toBe(`${origin}/new`);
  });
});

describe('rate limits', () => {
  it('retries the same request once the server allows it', async () => {
    const messages = captureLog();
    const { layer, requests } = simulatedTransport((_request, index) =>
      index === 0 ? tooManyRequests('60') : markdown('# Page'),
    );
    const activity = makeRequestActivity();
    const body = await Effect.gen(function* () {
      const page = yield* text(`${SITE}/page.md?token=secret`).pipe(Effect.forkChild);
      yield* TestClock.adjust('59 seconds');
      expect(requests).toHaveLength(1);
      yield* TestClock.adjust('1 second');
      return yield* Fiber.join(page);
    }).pipe(
      Effect.provideService(CurrentRequestLimits, limits({ activity, verbose: true })),
      Effect.provide(layer()),
      Effect.runPromise,
    );
    expect(body).toBe('# Page');
    expect(requests.map(({ at, path }) => ({ at, path }))).toEqual([
      { at: 0, path: '/page.md?token=secret' },
      { at: 60, path: '/page.md?token=secret' },
    ]);
    expect(activity).toMatchObject({ throttledResponses: 1, cooldownMs: 60_000 });
    expect(messages()).toEqual([
      'docs.example.com  /page.md  direct  throttled on attempt 1 of 4',
      'docs.example.com  HTTP 429  Waiting 60s (Retry-After)  1 queued',
      'docs.example.com  Resuming with one request',
    ]);
  });

  it('backs off without a hint, then defers the origin and keeps its cooldown', async () => {
    captureLog();
    const { layer, requests } = simulatedTransport(() => tooManyRequests());
    const activity = makeRequestActivity();
    const [first, second] = await Effect.gen(function* () {
      const page = yield* text(`${SITE}/page.md`).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust('10 minutes');
      const throttled = yield* Fiber.join(page);
      return [throttled, yield* text(`${SITE}/page`).pipe(Effect.flip)];
    }).pipe(
      Effect.provideService(CurrentRequestLimits, limits({ activity })),
      Effect.provide(layer()),
      Effect.runPromise,
    );
    expect(requests.map(({ at }) => at)).toEqual([0, 30, 90, 210]);
    expect(deferralOf(first)).toMatchObject({ origin: SITE, reason: 'attempts', retryAt: 450_000 });
    expect(deferralOf(second)).toBe(deferralOf(first));
    expect(activity.throttledResponses).toBe(4);
  });

  it.each([
    { name: 'an HTTP date', retryAfter: 'Thu, 01 Jan 2026 00:01:30 GMT', at: 90 },
    { name: 'zero', retryAfter: '0', at: 1 },
    { name: 'a malformed value', retryAfter: 'later', at: 30 },
  ])('computes the wait from $name despite a skewed clock', async ({ retryAfter, at }) => {
    captureLog();
    const { layer, requests } = simulatedTransport((_request, index) =>
      index === 0
        ? tooManyRequests(retryAfter, { date: 'Thu, 01 Jan 2026 00:00:00 GMT' })
        : markdown('# Page'),
    );
    await Effect.gen(function* () {
      const page = yield* text(`${SITE}/page`).pipe(Effect.forkChild);
      yield* TestClock.adjust('5 minutes');
      yield* Fiber.join(page);
    }).pipe(Effect.provide(layer()), Effect.runPromise);
    expect(requests.map((request) => request.at)).toEqual([0, at]);
  });

  it.each([
    { retryAfter: '3600', maxRateLimitWaitMs: 300_000, retryAt: 3_600_000 },
    { retryAfter: '5', maxRateLimitWaitMs: 0, retryAt: 5000 },
    { retryAfter: '9'.repeat(400), maxRateLimitWaitMs: 300_000, retryAt: 8_640_000_000_000_000 },
  ])('defers at once when $retryAt ms exceeds the wait budget', async (testCase) => {
    const { layer, requests } = simulatedTransport(() => tooManyRequests(testCase.retryAfter));
    const error = await text(`${SITE}/page`).pipe(
      Effect.flip,
      Effect.provideService(CurrentRequestLimits, limits(testCase)),
      Effect.provide(layer()),
      Effect.runPromise,
    );
    expect(requests).toHaveLength(1);
    expect(deferralOf(error)).toMatchObject({ reason: 'wait-budget', retryAt: testCase.retryAt });
    expect(error.message).toContain('Rate limited by https://docs.example.com until');
  });

  it('pauses for a 503 only when the server names a delay', async () => {
    captureLog();
    const { layer, requests } = simulatedTransport((_request, index) => {
      if (index === 0) {
        return new Response('down', { status: 503, headers: { 'retry-after': '20' } });
      }

      return index === 1 ? new Response('down', { status: 503 }) : markdown('# Page');
    });
    await Effect.gen(function* () {
      const page = yield* text(`${SITE}/page`).pipe(Effect.forkChild);
      yield* TestClock.adjust('1 minute');
      yield* Fiber.join(page);
    }).pipe(Effect.provide(layer()), Effect.runPromise);
    // The second failure is a transient one in recovery: the third attempt waits 0.5 * 2 seconds.
    expect(requests.map(({ at }) => at)).toEqual([0, 20, 21]);
  });

  it('keeps the later of two deadlines, ignores a late success and lets other origins run', async () => {
    const messages = captureLog();
    const { layer, requests } = simulatedTransport(({ path }, index) => {
      if (index > 2) {
        return markdown(path);
      }

      const answers: Record<string, Effect.Effect<Response>> = {
        '/a': Effect.succeed(tooManyRequests('30')).pipe(Effect.delay('1 second')),
        '/b': Effect.succeed(tooManyRequests('90')).pipe(Effect.delay('2 seconds')),
        '/c': Effect.succeed(markdown('late')).pipe(Effect.delay('3 seconds')),
      };
      return answers[path] ?? markdown(path);
    });
    await Effect.gen(function* () {
      const pages = yield* Effect.forEach(['/a', '/b', '/c', '/d'], (page) => text(SITE + page), {
        concurrency: 'unbounded',
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust('10 seconds');
      expect(yield* text('https://cdn.example.com/logo')).toBe('/logo');
      yield* TestClock.adjust('81 seconds');
      expect(requests).toHaveLength(4);
      yield* TestClock.adjust('1 minute');
      yield* Fiber.join(pages);
    }).pipe(
      Effect.provideService(CurrentRequestLimits, limits({ concurrency: 3 })),
      Effect.provide(layer()),
      Effect.runPromise,
    );
    const afterPause = requests.slice(4);
    expect(afterPause.map(({ at }) => at)).toEqual([92, 92, 92]);
    // Both throttled requests go ahead of the page that never ran.
    expect(afterPause.map(({ path }) => path).toSorted()).toEqual(['/a', '/b', '/d']);
    expect(afterPause[2]?.path).toBe('/d');
    expect(messages().filter((message) => message.includes('Waiting'))).toEqual([
      expect.stringContaining('Waiting 30s'),
      expect.stringContaining('Waiting 90s'),
    ]);
  });

  it('admits one recovery request, then raises concurrency after every five successes', async () => {
    captureLog();
    let inFlight = 0;
    const observed: Array<number> = [];
    const { layer } = simulatedTransport((_request, index) => {
      if (index === 0) {
        return tooManyRequests('10');
      }

      return Effect.gen(function* () {
        inFlight += 1;
        observed.push(inFlight);
        yield* Effect.sleep('1 second');
        inFlight -= 1;
        return markdown('# Page');
      });
    });
    await Effect.gen(function* () {
      yield* text(`${SITE}/first`).pipe(Effect.forkChild);
      yield* TestClock.adjust('1 millis');
      const pages = yield* Effect.forEach(
        Array.from({ length: 30 }, (_, index) => `${SITE}/${index}`),
        text,
        { concurrency: 'unbounded' },
      ).pipe(Effect.forkChild);
      yield* runToCompletion(pages);
    }).pipe(
      Effect.provideService(CurrentRequestLimits, limits({ concurrency: 3 })),
      Effect.provide(layer()),
      Effect.runPromise,
    );
    expect(observed.slice(0, 5)).toEqual([1, 1, 1, 1, 1]);
    expect(Math.max(...observed.slice(0, 10))).toBe(2);
    expect(Math.max(...observed)).toBe(3);
  });

  it('spaces request starts, including retries, without a burst after idle time', async () => {
    const { layer, requests } = simulatedTransport((_request, index) =>
      index === 0 ? new Response('busy', { status: 502 }) : markdown('# Page'),
    );
    await Effect.gen(function* () {
      const first = yield* text(`${SITE}/a`).pipe(Effect.forkChild);
      yield* TestClock.adjust('10 seconds');
      yield* Fiber.join(first);
      const rest = yield* Effect.all([text(`${SITE}/b`), text(`${SITE}/c`), text(`${SITE}/d`)], {
        concurrency: 'unbounded',
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust('10 seconds');
      yield* Fiber.join(rest);
    }).pipe(
      Effect.provideService(CurrentRequestLimits, limits({ requestsPerSecond: 0.5 })),
      Effect.provide(layer()),
      Effect.runPromise,
    );
    expect(requests.map(({ at }) => at)).toEqual([0, 2, 10, 12, 14]);
  });

  it('checks the destination of a redirect and drops credentials when leaving the origin', async () => {
    captureLog();
    const { layer, requests } = simulatedTransport(({ origin }, index) => {
      if (origin === SITE) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.com/page' },
        });
      }

      return index === 1 ? tooManyRequests('10') : markdown('# Page');
    });
    await Effect.gen(function* () {
      const page = yield* HttpClient.get(`${SITE}/page`, {
        headers: { authorization: 'Bearer secret' },
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust('10 seconds');
      yield* Fiber.join(page);
    }).pipe(Effect.provide(layer()), Effect.runPromise);
    expect(requests.map(({ at, origin, authorization }) => [at, origin, authorization])).toEqual([
      [0, SITE, 'Bearer secret'],
      [0, 'https://cdn.example.com', undefined],
      [10, 'https://cdn.example.com', undefined],
    ]);
  });

  it('shares one retry budget across the requests of a resource', async () => {
    const { layer, requests } = simulatedTransport(() => new Response('busy', { status: 502 }));
    await Effect.gen(function* () {
      const page = yield* Effect.all([text(`${SITE}/page.md`), text(`${SITE}/page`)]).pipe(
        Effect.provideService(CurrentRetryBudget, { used: 0 }),
        Effect.forkChild,
      );
      yield* TestClock.adjust('1 minute');
      yield* Fiber.join(page);
    }).pipe(Effect.provide(layer()), Effect.runPromise);
    expect(requests.map(({ path }) => path)).toEqual([
      '/page.md',
      '/page.md',
      '/page.md',
      '/page.md',
      '/page',
    ]);
  });

  it('frees the slot of an interrupted request and forgets an interrupted waiter', async () => {
    const { layer, requests } = simulatedTransport(({ path }) =>
      path === '/stuck' ? Effect.never : markdown(path),
    );
    await Effect.gen(function* () {
      const stuck = yield* text(`${SITE}/stuck`).pipe(Effect.forkChild);
      yield* TestClock.adjust('1 millis');
      const waiting = yield* text(`${SITE}/waiting`).pipe(Effect.forkChild);
      yield* TestClock.adjust('1 millis');
      yield* Fiber.interrupt(waiting);
      yield* Fiber.interrupt(stuck);
      expect(yield* text(`${SITE}/next`)).toBe('/next');
    }).pipe(
      Effect.provideService(CurrentRequestLimits, limits({ concurrency: 1 })),
      Effect.provide(layer()),
      Effect.runPromise,
    );
    expect(requests.map(({ path }) => path)).toEqual(['/stuck', '/next']);
  });
});
