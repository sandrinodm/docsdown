import type { NodeServices } from '@effect/platform-node';

import { Clock, Effect, Fiber, FileSystem, Option } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';
import { TestClock } from 'effect/testing';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { OriginRecord } from './origin-state.ts';
import type { OriginStore } from './origin-store.ts';

import {
  markdown,
  runToCompletion,
  simulatedTransport,
  tooManyRequests,
  observedNodeServices,
} from './http-transport.fixture.ts';
import { JsonObject, parseJson } from './json.fixture.ts';
import { makeOriginRecord } from './origin-state.ts';
import { CurrentRequestLimits, deferralOf, makeRequestActivity } from './request-policy.ts';
import { makeSharedOriginStore, originStateDirectory } from './shared-origin-store.ts';

/**
 * Origin whose state the tests share.
 */
const SITE = 'https://docs.example.com';

/**
 * Modification time of locks left behind by a crashed process.
 */
const LONG_AGO = new Date(0);

/**
 * State directory of the current test.
 */
let directory = '';

/**
 * Creates one process's view of the shared state.
 */
const openStore = (now: Effect.Effect<number> = Clock.currentTimeMillis) =>
  Effect.map(FileSystem.FileSystem, (fileSystem) =>
    makeSharedOriginStore({ fileSystem, directory, now }),
  );

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  effect.pipe(Effect.provide(observedNodeServices), Effect.runPromise);

/**
 * Adds one to the epoch of an origin's record and returns the new value.
 */
const increment = (store: OriginStore) =>
  store.modify(SITE, (record) => {
    const next: OriginRecord = { ...record, epoch: record.epoch + 1 };
    return [next.epoch, next];
  });

/**
 * Lease length in the takeover test, shorter than the request timeout.
 */
const TEST_LEASE_MS = 20_000;

/**
 * Requests pages one after another like an independent process: its own scheduler on the shared
 * state.
 */
const crawl = (
  transport: ReturnType<typeof simulatedTransport>,
  pages: ReadonlyArray<string>,
  requestsPerSecond?: number,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const layer = transport.clientLayer({
      leaseDurationMs: TEST_LEASE_MS,
      makeStore: (now) => makeSharedOriginStore({ fileSystem, directory, now }),
    });
    yield* Effect.forEach(pages, (page) => HttpClient.get(`${SITE}${page}`), {
      discard: true,
    }).pipe(
      Effect.provideService(CurrentRequestLimits, {
        concurrency: 2,
        requestsPerSecond,
        maxRateLimitWaitMs: 300_000,
        verbose: false,
        activity: makeRequestActivity(),
        queued: undefined,
        knownCooldowns: new Map(),
      }),
      Effect.provide(layer),
    );
  });

/**
 * Paths of the current origin's lock and state files.
 */
const stateFiles = async () => {
  const names = await readdir(directory);
  const state = names.find((name) => name.endsWith('.json')) ?? '';
  return {
    names,
    state: path.join(directory, state),
    lock: path.join(directory, state.replace('.json', '.lock')),
  };
};

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'docsdown-origins-test-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('origin state directory', () => {
  const environment = { platform: 'linux', homeDirectory: '/home/me', variables: {} };

  it.each([
    { overrides: {}, expected: ['/home/me', '.cache', 'docsdown', 'origins'] },
    {
      overrides: { variables: { XDG_CACHE_HOME: '/cache' } },
      expected: ['/cache', 'docsdown', 'origins'],
    },
    {
      overrides: { variables: { XDG_CACHE_HOME: 'relative' } },
      expected: ['/home/me', '.cache', 'docsdown', 'origins'],
    },
    {
      overrides: { platform: 'darwin' },
      expected: ['/home/me', 'Library', 'Caches', 'docsdown', 'origins'],
    },
    {
      overrides: { platform: 'win32' },
      expected: ['/home/me', 'AppData', 'Local', 'docsdown', 'Cache', 'origins'],
    },
    {
      overrides: { platform: 'win32', variables: { LOCALAPPDATA: '/local' } },
      expected: ['/local', 'docsdown', 'Cache', 'origins'],
    },
  ])('resolves $overrides', ({ overrides, expected }) => {
    expect(originStateDirectory({ ...environment, ...overrides })).toBe(path.join(...expected));
  });
});

describe('shared origin store', () => {
  it('serializes concurrent updates from several processes', async () => {
    const updates = Effect.gen(function* () {
      const stores = yield* Effect.all([openStore(), openStore(), openStore()]);
      yield* Effect.forEach(
        Array.from({ length: 30 }, (_, index) => stores[index % stores.length]),
        (store) => (store ? increment(store) : Effect.void),
        { concurrency: 'unbounded', discard: true },
      );
      return yield* increment(yield* openStore());
    });
    await expect(run(updates)).resolves.toBe(31);

    const { names } = await stateFiles();
    expect(names).toHaveLength(1);
  });

  it('starts over from a corrupt record', async () => {
    await run(Effect.flatMap(openStore(), increment));
    const { state } = await stateFiles();
    await writeFile(state, '{broken');
    await expect(run(Effect.flatMap(openStore(), increment))).resolves.toBe(1);
  });

  it('removes the lock of a crashed process but waits for a live one', async () => {
    await run(Effect.flatMap(openStore(), increment));
    const { lock } = await stateFiles();
    await writeFile(lock, '');
    await utimes(lock, LONG_AGO, LONG_AGO);
    await expect(run(Effect.flatMap(openStore(), increment))).resolves.toBe(2);

    await writeFile(lock, '');
    let looks = 0;
    const now = Effect.suspend(() => {
      looks += 1;
      // The other process finishes after this one looked at the lock a few times.
      return looks === 4
        ? Effect.as(
            Effect.promise(() => rm(lock)),
            0,
          )
        : Effect.succeed(0);
    });
    await expect(run(Effect.flatMap(openStore(now), increment))).resolves.toBe(3);
  });

  it('keeps a lock that was replaced while it looked stale', async () => {
    await run(Effect.flatMap(openStore(), increment));
    const { lock } = await stateFiles();
    await writeFile(lock, '');
    let checks = 0;
    const survived: Array<boolean> = [];
    const result = await run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const store = makeSharedOriginStore({
          fileSystem: {
            ...fileSystem,
            stat: (file) =>
              Effect.gen(function* () {
                const info = yield* fileSystem.stat(file);
                checks += 1;
                if (checks === 3) {
                  // The replaced lock is still there after the first attempt; its owner is done now.
                  survived.push(yield* fileSystem.exists(lock));
                  yield* fileSystem.remove(lock);
                }

                return checks === 1 ? { ...info, mtime: Option.some(LONG_AGO) } : info;
              }),
          },
          directory,
          now: Clock.currentTimeMillis,
        });
        return yield* increment(store);
      }),
    );
    expect(result).toBe(2);
    expect(survived).toEqual([true]);
  });

  it('leaves a stale lock to the process already removing it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await run(Effect.flatMap(openStore(), increment));
    const { lock } = await stateFiles();
    await writeFile(lock, '');
    await utimes(lock, LONG_AGO, LONG_AGO);
    await writeFile(`${lock}.0`, '');

    // Each look at the clock moves it by four seconds, so the lock attempt gives up quickly.
    let time = 0;
    const now = Effect.sync(() => (time += 4000));
    const store = await run(openStore(now));
    await expect(run(increment(store))).resolves.toBe(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain('within this process only');
    expect((await stateFiles()).names).toContain(path.basename(lock));

    // Later updates stay in this process without another warning.
    await expect(run(increment(store))).resolves.toBe(2);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('never overwrites state after its own lock expired', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await run(Effect.flatMap(openStore(), increment));
    const { state } = await stateFiles();
    const before = await readFile(state, 'utf8');
    let time = 0;
    const slowClock = Effect.sync(() => (time += 6000));
    await run(Effect.flatMap(openStore(slowClock), increment));
    expect(await readFile(state, 'utf8')).toBe(before);
  });

  it('continues from the last known cooldown when the files become unusable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = await run(openStore());
    await run(increment(store));
    await rm(directory, { recursive: true });
    await writeFile(directory, 'not a directory');
    await expect(run(increment(store))).resolves.toBe(2);
  });

  it('stores nothing but the origin and its schedule', async () => {
    await run(Effect.flatMap(openStore(), increment));
    const { state } = await stateFiles();
    const content = await readFile(state, 'utf8');
    expect(parseJson(JsonObject, content)).toEqual({
      schemaVersion: 1,
      origin: SITE,
      record: { ...makeOriginRecord(), epoch: 1 },
    });
  });
});

describe('crawls sharing an origin', () => {
  it('spaces the combined requests of two processes by the slowest rate', async () => {
    const transport = simulatedTransport(() => markdown('# Page'));
    await run(
      Effect.gen(function* () {
        const crawls = yield* Effect.all(
          [crawl(transport, ['/a', '/b', '/c'], 0.5), crawl(transport, ['/d', '/e', '/f'], 100)],
          { concurrency: 'unbounded' },
        ).pipe(Effect.forkChild);
        yield* runToCompletion(crawls, '50 millis');
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(transport.requests).toHaveLength(6);

    // The slow rate applies from the slow crawl's first request to its last. The fast crawl may
    // finish requests before the slow one joins, or go on at its own rate afterwards.
    const first = transport.requests.findIndex(({ path: url }) => url === '/a');
    const last = transport.requests.findIndex(({ path: url }) => url === '/c');
    const starts = transport.requests.slice(first, last + 1).map(({ at }) => at);
    const gaps = starts.slice(1).map((at, index) => at - Number(starts[index]));
    expect(gaps.length).toBeGreaterThanOrEqual(2);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2);
  });

  it('observes a cooldown left by a finished process before its first request', async () => {
    const throttled = simulatedTransport(() => tooManyRequests('3600'));
    const later = simulatedTransport(() => markdown('# Page'));
    const errors = await run(
      Effect.forEach([throttled, later], (transport) =>
        crawl(transport, ['/page']).pipe(Effect.flip),
      ),
    );
    expect(later.requests).toEqual([]);
    expect(errors.map((error) => deferralOf(error)?.reason)).toEqual([
      'wait-budget',
      'wait-budget',
    ]);
  });

  it(
    'lets one process take over when the recovering one is killed',
    { timeout: 20_000 },
    async () => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const killed = simulatedTransport((_request, index) =>
        index === 0 ? tooManyRequests('10') : Effect.never,
      );
      const survivor = simulatedTransport(() => markdown('# Page'));
      await run(
        Effect.gen(function* () {
          const lost = yield* crawl(killed, ['/lost']).pipe(Effect.forkChild);
          for (let step = 0; step < 300 && killed.requests.length < 2; step += 1) {
            yield* runToCompletion(yield* Effect.forkChild(Effect.sleep('50 millis')), '50 millis');
          }

          const pages = yield* crawl(survivor, ['/a', '/b']).pipe(Effect.forkChild);
          yield* runToCompletion(pages, '50 millis');
          yield* Fiber.interrupt(lost);
        }).pipe(Effect.provide(TestClock.layer())),
      );
      const recoveryStart = Number(killed.requests[1]?.at);
      expect(recoveryStart).toBeGreaterThanOrEqual(10);
      // The lost request blocks everyone until its lease expires.
      expect(survivor.requests).toHaveLength(2);
      expect(Number(survivor.requests[0]?.at) - recoveryStart).toBeGreaterThanOrEqual(
        TEST_LEASE_MS / 1000,
      );
    },
  );
});
