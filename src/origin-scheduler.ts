import type { Exit } from 'effect';

import { Clock, Console, Deferred, Effect, Random } from 'effect';
import { randomUUID } from 'node:crypto';

import type { AdmissionDecision, RequestOutcome } from './origin-state.ts';
import type { OriginStore } from './origin-store.ts';
import type { RequestLimits } from './request-policy.ts';

import {
  admitRequest,
  LEASE_DURATION_MS,
  reportOutcome,
  withKnownCooldown,
  withoutCrawler,
} from './origin-state.ts';
import { makeMemoryOriginStore } from './origin-store.ts';
import {
  CurrentExecutionPermit,
  CurrentRequestLimits,
  OriginDeferredError,
} from './request-policy.ts';

/**
 * Milliseconds in one second, the unit shown to users.
 */
const MS_PER_SECOND = 1000;

/**
 * Nanoseconds in one millisecond.
 */
const NANOS_PER_MS = 1_000_000;

/**
 * Replaceable parts of the scheduler.
 */
export type OriginSchedulerOptions = {
  /**
   * Creates the place origin state lives in from a clock that returns epoch milliseconds; defaults
   * to this process's memory.
   */
  readonly makeStore?: (now: Effect.Effect<number>) => OriginStore;

  /**
   * Random number from 0 to 1 that spreads fallback waits; defaults to Effect's random service.
   */
  readonly jitter?: Effect.Effect<number>;

  /**
   * How long an unreported request keeps its slot, in milliseconds.
   */
  readonly leaseDurationMs?: number;
};

/**
 * How a request asks for admission.
 */
type ScheduledRequest<A, E, R> = {
  /**
   * Normalized origin the request goes to.
   */
  readonly origin: string;

  /**
   * Whether this repeats a throttled request, which goes ahead of new work.
   */
  readonly isThrottledRetry: boolean;

  /**
   * Sends the request once and completes when the response headers arrive.
   */
  readonly attempt: Effect.Effect<A, E, R>;

  /**
   * Interprets the finished request.
   */
  readonly classify: (exit: Exit.Exit<A, E>) => Effect.Effect<RequestOutcome>;
};

/**
 * A finished request with what it said about its origin.
 */
export type ScheduledResult<A, E> = {
  /**
   * Response or failure of the attempt.
   */
  readonly exit: Exit.Exit<A, E>;

  /**
   * Interpretation already applied to the origin.
   */
  readonly outcome: RequestOutcome;
};

/**
 * Admits every request of one invocation, origin by origin.
 */
export type OriginScheduler = {
  /**
   * Waits until the origin allows a request, sends it and records its outcome before the slot is
   * freed. Fails without sending when the origin's cooldown outlasts the wait budget.
   */
  readonly run: <A, E, R>(
    request: ScheduledRequest<A, E, R>,
  ) => Effect.Effect<ScheduledResult<A, E>, OriginDeferredError, R>;

  /**
   * Gives up on an origin for the rest of the invocation, keeping its cooldown.
   */
  readonly defer: (origin: string) => Effect.Effect<OriginDeferredError>;

  /**
   * Withdraws this invocation from every origin it contacted.
   */
  readonly close: Effect.Effect<void>;
};

/**
 * One request waiting for its turn.
 */
type Waiter = {
  /**
   * Whether the request goes ahead of new work.
   */
  readonly isThrottledRetry: boolean;
};

/**
 * What this process tracks about an origin besides the shared record.
 */
type LocalOrigin = {
  /**
   * Normalized origin, such as `https://example.com`.
   */
  readonly origin: string;

  /**
   * Waiting requests; only the first one consults the store.
   */
  readonly queue: Array<Waiter>;

  /**
   * Completed and replaced whenever something a waiter depends on changed.
   */
  changed: Deferred.Deferred<void>;

  /**
   * Set once the origin is given up on.
   */
  deferred: OriginDeferredError | undefined;

  /**
   * Cooldown already waited out, in milliseconds.
   */
  waitedMs: number;

  /**
   * Deadline shown to the user, in whole epoch seconds, while a pause is announced.
   */
  announcedUntil: number | undefined;
};

/**
 * Starts a clock that reads epoch milliseconds but advances with the monotonic clock, so changing
 * the system time cannot shorten or stretch a wait.
 */
export const makeMonotonicClock: Effect.Effect<{ readonly now: Effect.Effect<number> }> =
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    const origin = yield* Clock.monotonicTimeNanos;
    return {
      now: Effect.map(Clock.monotonicTimeNanos, (nanos) =>
        Math.floor(startedAt + Number(nanos - origin) / NANOS_PER_MS),
      ),
    };
  });

/**
 * Wakes every waiter of an origin so each can check whether its turn came.
 *
 * Waiters resume synchronously and may wait again at once, so the new signal has to be in place
 * before the old one completes.
 */
const notify = (local: LocalOrigin): void => {
  const { changed } = local;
  local.changed = Deferred.makeUnsafe();
  Deferred.doneUnsafe(changed, Effect.void);
};

/**
 * Adds a waiter behind earlier requests of the same priority.
 */
const enqueue = (local: LocalOrigin, waiter: Waiter): void => {
  const firstNewRequest = local.queue.findIndex((queued) => !queued.isThrottledRetry);
  if (waiter.isThrottledRetry && firstNewRequest !== -1) {
    local.queue.splice(firstNewRequest, 0, waiter);
    notify(local);
    return;
  }

  local.queue.push(waiter);
};

/**
 * Removes a waiter that was admitted, deferred or interrupted.
 */
const dequeue = (local: LocalOrigin, waiter: Waiter): void => {
  local.queue.splice(local.queue.indexOf(waiter), 1);
  notify(local);
};

/**
 * Waits interruptibly, giving the fiber's execution permit to other work in the meantime.
 */
const waitWithoutPermit = (wait: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const permit = yield* CurrentExecutionPermit;
    const interruptibleWait = Effect.interruptible(wait);
    if (permit === undefined) {
      yield* interruptibleWait;
      return;
    }

    yield* Effect.acquireUseRelease(
      permit.release(1),
      () => interruptibleWait,
      () => permit.take(1),
    );
  });

/**
 * Waits until a request is first in line or its origin was given up on.
 */
const awaitTurn = (local: LocalOrigin, waiter: Waiter): Effect.Effect<void> =>
  Effect.suspend(() =>
    local.queue[0] === waiter || local.deferred
      ? Effect.void
      : Deferred.await(local.changed).pipe(Effect.andThen(awaitTurn(local, waiter))),
  );

/**
 * Waits for a change that affects waiters, for at most `waitMs` milliseconds.
 */
const changedWithin = (changed: Deferred.Deferred<void>, waitMs: number): Effect.Effect<void> =>
  Effect.timeoutOrElse(Deferred.await(changed), {
    duration: waitMs,
    orElse: () => Effect.void,
  });

/**
 * Everything the steps of one scheduler share.
 */
type SchedulerContext = {
  /**
   * Shared scheduling state.
   */
  readonly store: OriginStore;

  /**
   * Random number from 0 to 1 that spreads fallback waits.
   */
  readonly jitter: Effect.Effect<number>;

  /**
   * How long an unreported request keeps its slot, in milliseconds.
   */
  readonly leaseDurationMs: number;

  /**
   * Identifies this invocation among the crawls sharing an origin.
   */
  readonly crawlerId: string;

  /**
   * Bookkeeping of every origin contacted so far.
   */
  readonly origins: Map<string, LocalOrigin>;
};

/**
 * Returns this process's bookkeeping for an origin, creating it on first contact.
 */
const localOrigin = (context: SchedulerContext, origin: string): LocalOrigin => {
  const existing = context.origins.get(origin);
  if (existing) {
    return existing;
  }

  const created: LocalOrigin = {
    origin,
    queue: [],
    changed: Deferred.makeUnsafe(),
    deferred: undefined,
    waitedMs: 0,
    announcedUntil: undefined,
  };
  context.origins.set(origin, created);
  return created;
};

/**
 * Marks an origin as given up on and tells its waiters.
 */
const deferLocal = (
  local: LocalOrigin,
  retryAt: number,
  reason: OriginDeferredError['reason'],
): OriginDeferredError => {
  const deferred = new OriginDeferredError({ origin: local.origin, retryAt, reason });
  local.deferred = deferred;
  notify(local);
  return deferred;
};

/**
 * A pause the first waiter ran into, with the time that was left when it looked.
 */
type Pause = Extract<AdmissionDecision, { readonly kind: 'cooldown' }> & {
  /**
   * Milliseconds until the deadline.
   */
  readonly waitMs: number;
};

/**
 * Announces a pause once, and again only when its deadline moves to a later second.
 */
const announcePause = Effect.fnUntraced(function* (
  local: LocalOrigin,
  pause: Pause,
  limits: RequestLimits,
) {
  const until = Math.ceil(pause.until / MS_PER_SECOND);
  if (local.announcedUntil !== undefined && until <= local.announcedUntil) {
    return;
  }

  local.announcedUntil = until;

  const { status, hint } = pause.cause;
  const seconds = Math.ceil(pause.waitMs / MS_PER_SECOND);
  const source = hint === 'retry-after' ? 'Retry-After' : 'backoff';
  const queued = limits.queued?.() ?? local.queue.length;
  yield* Console.log(
    `${new URL(local.origin).host}  HTTP ${status}  Waiting ${seconds}s (${source})  ${queued} queued`,
  );
});

/**
 * Waits out part of a cooldown and charges the time to the wait budget. Only the first waiter of an
 * origin gets here, so simultaneous waiters are counted once.
 */
const waitForCooldown = Effect.fnUntraced(function* (
  local: LocalOrigin,
  changed: Deferred.Deferred<void>,
  waitMs: number,
  limits: RequestLimits,
) {
  const before = yield* Clock.monotonicTimeNanos;
  yield* waitWithoutPermit(changedWithin(changed, waitMs));

  const waitedMs = Number((yield* Clock.monotonicTimeNanos) - before) / NANOS_PER_MS;
  local.waitedMs += waitedMs;
  limits.activity.cooldownMs += waitedMs;
});

/**
 * Asks the store once whether the first waiter may start. Returns the lease, or `undefined` after
 * waiting for whatever stood in the way.
 */
const tryAdmit = Effect.fnUntraced(function* (
  context: SchedulerContext,
  local: LocalOrigin,
  limits: RequestLimits,
) {
  const { store, crawlerId, leaseDurationMs } = context;
  // Read before asking, so a change that happens meanwhile still ends the wait below.
  const { changed } = local;
  const request = {
    leaseId: randomUUID(),
    crawler: {
      id: crawlerId,
      concurrency: limits.concurrency,
      requestsPerSecond: limits.requestsPerSecond ?? null,
    },
    leaseDurationMs,
  };
  const { decision, now } = yield* store.modify(local.origin, (record, time) => {
    const known = withKnownCooldown(record, limits.knownCooldowns.get(local.origin), time);
    const [admission, next] = admitRequest(known, request, time);
    return [{ decision: admission, now: time }, next];
  });
  if (decision.kind === 'granted') {
    return decision.lease;
  }

  if (decision.kind === 'cooldown') {
    const waitMs = decision.until - now;
    if (waitMs > limits.maxRateLimitWaitMs - local.waitedMs) {
      deferLocal(local, decision.until, 'wait-budget');
      return undefined;
    }

    yield* announcePause(local, { ...decision, waitMs }, limits);
    yield* waitForCooldown(local, changed, Math.min(waitMs, store.recheckMs), limits);
    return undefined;
  }

  const waitMs =
    decision.kind === 'paced'
      ? Math.min(Math.ceil(decision.until - now), store.recheckMs)
      : store.busyRecheckMs;
  yield* waitWithoutPermit(changedWithin(changed, waitMs));
  return undefined;
});

/**
 * Waits in line until the origin admits the request, or fails once the origin is given up on.
 */
const admit = Effect.fnUntraced(function* (
  context: SchedulerContext,
  local: LocalOrigin,
  waiter: Waiter,
) {
  const limits = yield* CurrentRequestLimits;
  for (;;) {
    if (local.deferred) {
      limits.activity.deferred.set(local.origin, local.deferred);
      return yield* local.deferred;
    }

    if (local.queue[0] !== waiter) {
      yield* waitWithoutPermit(awaitTurn(local, waiter));
      continue;
    }

    const lease = yield* tryAdmit(context, local, limits);
    if (!lease) {
      continue;
    }

    if (local.announcedUntil !== undefined) {
      local.announcedUntil = undefined;
      yield* Console.log(`${new URL(local.origin).host}  Resuming with one request`);
    }

    return lease;
  }
});

/**
 * Sends one admitted request and applies its outcome before anyone else can use the freed slot.
 */
const runWith =
  (context: SchedulerContext): OriginScheduler['run'] =>
  ({ origin, isThrottledRetry, attempt, classify }) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const local = localOrigin(context, origin);
        const waiter: Waiter = { isThrottledRetry };
        enqueue(local, waiter);

        const lease = yield* admit(context, local, waiter).pipe(
          Effect.ensuring(Effect.sync(() => dequeue(local, waiter))),
        );
        const exit = yield* Effect.exit(restore(attempt));
        const outcome = yield* classify(exit);
        const jitter = yield* context.jitter;
        yield* context.store.modify(origin, (record, now) => [
          undefined,
          reportOutcome(record, { lease, outcome, now, jitter }),
        ]);
        notify(local);
        if (outcome.kind === 'throttled') {
          const { activity } = yield* CurrentRequestLimits;
          activity.throttledResponses += 1;
        }

        return { exit, outcome };
      }),
    );

/**
 * Gives up on an origin whose last allowed attempt was throttled.
 */
const deferWith =
  (context: SchedulerContext): OriginScheduler['defer'] =>
  (origin) =>
    Effect.gen(function* () {
      const { activity } = yield* CurrentRequestLimits;
      const retryAt = yield* context.store.modify(origin, (record) => [
        record.cooldownUntil,
        record,
      ]);
      const deferred = deferLocal(localOrigin(context, origin), retryAt, 'attempts');
      activity.deferred.set(origin, deferred);
      return deferred;
    });

/**
 * Creates the scheduler that every request of one invocation shares.
 */
export const makeOriginScheduler = Effect.fnUntraced(function* (
  options: OriginSchedulerOptions = {},
) {
  const { now } = yield* makeMonotonicClock;
  const context: SchedulerContext = {
    store: (options.makeStore ?? makeMemoryOriginStore)(now),
    jitter: options.jitter ?? Random.next,
    leaseDurationMs: options.leaseDurationMs ?? LEASE_DURATION_MS,
    crawlerId: randomUUID(),
    origins: new Map(),
  };
  return {
    run: runWith(context),
    defer: deferWith(context),
    close: Effect.suspend(() =>
      Effect.forEach(
        context.origins.keys(),
        (origin) =>
          context.store.modify(origin, (record) => [
            undefined,
            withoutCrawler(record, context.crawlerId),
          ]),
        { discard: true },
      ),
    ),
  } satisfies OriginScheduler;
});
