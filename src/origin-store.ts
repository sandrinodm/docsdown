import { Effect } from 'effect';

import type { OriginRecord } from './origin-state.ts';

import { makeOriginRecord } from './origin-state.ts';

/**
 * Upper bound between two looks at a paused origin, so a waiting crawl stays registered and notices
 * deadlines moved by others.
 */
const MAX_RECHECK_MS = 15_000;

/**
 * Atomic access to the scheduling state of every origin.
 */
export type OriginStore = {
  /**
   * Longest time a waiting request may go without looking at the state again, in milliseconds.
   */
  readonly recheckMs: number;

  /**
   * Longest time to wait for a free slot without looking again, in milliseconds.
   */
  readonly busyRecheckMs: number;

  /**
   * Replaces one origin's record in a single step. `update` receives the current time in epoch
   * milliseconds and returns a result together with the new record.
   */
  readonly modify: <A>(
    origin: string,
    update: (record: OriginRecord, now: number) => readonly [A, OriginRecord],
  ) => Effect.Effect<A>;
};

/**
 * Keeps origin state inside this process. `now` returns the current time in epoch milliseconds.
 */
export const makeMemoryOriginStore = (now: Effect.Effect<number>): OriginStore => {
  const records = new Map<string, OriginRecord>();
  return {
    recheckMs: MAX_RECHECK_MS,
    busyRecheckMs: MAX_RECHECK_MS,
    modify: (origin, update) =>
      Effect.map(now, (time) => {
        const [result, record] = update(records.get(origin) ?? makeOriginRecord(), time);
        records.set(origin, record);
        return result;
      }),
  };
};
