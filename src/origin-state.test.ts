import { describe, expect, it } from 'vite-plus/test';

import type { AdmissionRequest, OriginRecord, RequestOutcome } from './origin-state.ts';

import {
  admitRequest,
  LEASE_DURATION_MS,
  makeOriginRecord,
  reportOutcome,
  withoutCrawler,
} from './origin-state.ts';

const request = (
  leaseId: string,
  crawler: Partial<AdmissionRequest['crawler']> = {},
): AdmissionRequest => ({
  leaseId,
  crawler: { id: 'crawl', concurrency: 2, requestsPerSecond: null, ...crawler },
  leaseDurationMs: LEASE_DURATION_MS,
});

/**
 * Admits a request that must be granted and returns its lease with the new record.
 */
const grant = (record: OriginRecord, asking: AdmissionRequest, now: number) => {
  const [decision, next] = admitRequest(record, asking, now);
  if (decision.kind !== 'granted') {
    throw new Error(`Expected a grant, got ${decision.kind}`);
  }

  return { lease: decision.lease, record: next };
};

/**
 * Sends one request at `now` and applies its outcome immediately, without jitter.
 */
const exchange = (record: OriginRecord, outcome: RequestOutcome, now: number) => {
  const granted = grant(record, request(`at-${now}`), now);
  return reportOutcome(granted.record, { lease: granted.lease, outcome, now, jitter: 0 });
};

describe('origin state', () => {
  it('caps the fallback wait at 240 seconds and starts over after five successes', () => {
    let record = makeOriginRecord();
    let now = 0;
    const waits: Array<number> = [];
    for (let step = 0; step < 6; step += 1) {
      record = exchange(record, { kind: 'throttled', status: 429 }, now);
      waits.push((record.cooldownUntil - now) / 1000);
      now = record.cooldownUntil;
    }

    expect(waits).toEqual([30, 60, 120, 240, 240, 240]);

    for (let success = 0; success < 5; success += 1) {
      record = exchange(record, { kind: 'normal' }, now);
    }

    expect(record).toMatchObject({ streak: 0, limit: null, recovering: false });
    record = exchange(record, { kind: 'throttled', status: 429 }, now);
    expect(record.cooldownUntil - now).toBe(30_000);
  });

  it('adds at most ten percent jitter to fallback waits and none to server delays', () => {
    const { lease, record } = grant(makeOriginRecord(), request('a'), 0);
    const outcome = { kind: 'throttled', status: 429 } as const;
    expect(reportOutcome(record, { lease, outcome, now: 0, jitter: 1 }).cooldownUntil).toBe(33_000);
    expect(
      reportOutcome(record, {
        lease,
        outcome: { ...outcome, retryAfterMs: 60_000 },
        now: 0,
        jitter: 1,
      }).cooldownUntil,
    ).toBe(60_000);
  });

  it('counts simultaneous throttles as one step and ignores an older success', () => {
    const first = grant(makeOriginRecord(), request('a', { concurrency: 3 }), 0);
    const second = grant(first.record, request('b', { concurrency: 3 }), 0);
    const third = grant(second.record, request('c', { concurrency: 3 }), 0);
    const throttled = { kind: 'throttled', status: 429 } as const;
    let record = reportOutcome(third.record, {
      lease: first.lease,
      outcome: { ...throttled, retryAfterMs: 90_000 },
      now: 0,
      jitter: 0,
    });
    record = reportOutcome(record, { lease: second.lease, outcome: throttled, now: 1, jitter: 0 });
    expect(record).toMatchObject({ streak: 1, epoch: 1, cooldownUntil: 90_000 });
    record = reportOutcome(record, {
      lease: third.lease,
      outcome: { kind: 'normal' },
      now: 2,
      jitter: 0,
    });
    expect(record).toMatchObject({ recovering: true, cooldownUntil: 90_000, leases: [] });
  });

  it('keeps single-request recovery after a transport failure', () => {
    const paused = exchange(
      makeOriginRecord(),
      { kind: 'throttled', status: 429, retryAfterMs: 1000 },
      0,
    );
    const failed = exchange(paused, { kind: 'transient' }, 1000);
    expect(failed.recovering).toBe(true);
    const recovery = grant(failed, request('retry'), 1500);
    expect(admitRequest(recovery.record, request('other'), 1500)[0]).toEqual({ kind: 'busy' });
  });

  it('replaces an abandoned recovery request once its lease expires', () => {
    const paused = exchange(
      makeOriginRecord(),
      { kind: 'throttled', status: 429, retryAfterMs: 1000 },
      0,
    );
    const abandoned = grant(paused, request('lost', { id: 'killed' }), 1000);
    const waiting = request('replacement');
    expect(admitRequest(abandoned.record, waiting, 1000)[0].kind).toBe('busy');

    const replaced = grant(abandoned.record, waiting, 1000 + LEASE_DURATION_MS);
    expect(replaced.record.leases).toHaveLength(1);
  });

  it('applies the lowest concurrency and rate of all active crawls', () => {
    const slow = request('a', { id: 'slow', concurrency: 1, requestsPerSecond: 0.5 });
    const fast = request('b', { id: 'fast', concurrency: 8, requestsPerSecond: 10 });
    const { record, lease } = grant(makeOriginRecord(), slow, 0);
    expect(admitRequest(record, fast, 500)[0]).toEqual({ kind: 'paced', until: 2000 });
    expect(admitRequest(record, fast, 2000)[0]).toEqual({ kind: 'busy' });

    const idle = reportOutcome(record, { lease, outcome: { kind: 'normal' }, now: 1, jitter: 0 });
    expect(admitRequest(idle, fast, 1999)[0].kind).toBe('paced');
    expect(admitRequest(withoutCrawler(idle, 'slow'), fast, 1999)[0].kind).toBe('granted');
  });

  it('withdraws a crawl without touching the cooldown', () => {
    const paused = exchange(makeOriginRecord(), { kind: 'throttled', status: 429 }, 0);
    const { record } = grant(paused, request('a'), 30_000);
    expect(withoutCrawler(record, 'crawl')).toMatchObject({
      cooldownUntil: 30_000,
      recovering: true,
      crawlers: [],
      leases: [],
    });
  });
});
