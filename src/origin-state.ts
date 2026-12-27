import { Schema } from 'effect';

/**
 * Milliseconds in one second.
 */
const MS_PER_SECOND = 1000;

/**
 * Waits applied to consecutive throttles that carry no usable `Retry-After`; the last one repeats.
 */
const FALLBACK_DELAYS_MS = [30_000, 60_000, 120_000, 240_000] as const;

/**
 * Largest share of a fallback wait added as random jitter.
 */
const MAX_JITTER_RATIO = 0.1;

/**
 * Successful responses needed to raise the effective concurrency by one and end a throttle streak.
 */
const SUCCESSES_PER_STEP = 5;

/**
 * Latest instant JavaScript dates represent, which keeps every deadline printable.
 */
const MAX_DEADLINE_MS = 8_640_000_000_000_000;

/**
 * How long a granted request may stay unreported before its slot is given away. It outlasts the
 * request timeout, so only a crashed process loses a lease.
 */
export const LEASE_DURATION_MS = 45_000;

/**
 * How long a silent crawl keeps influencing the shared concurrency and request rate.
 */
const CRAWLER_EXPIRY_MS = 60_000;

/**
 * Why an origin is paused.
 */
const PauseCause = Schema.Struct({
  /**
   * HTTP status that caused the pause.
   */
  status: Schema.Finite,

  /**
   * Whether the server chose the wait or docsdown fell back to its own backoff.
   */
  hint: Schema.Literals(['retry-after', 'backoff']),
});

/**
 * One crawl currently using an origin.
 */
const Crawler = Schema.Struct({
  /**
   * Random identifier of the process's scheduler.
   */
  id: Schema.String,

  /**
   * Concurrency ceiling the crawl was started with.
   */
  concurrency: Schema.Finite,

  /**
   * Configured request rate, or `null` for unpaced traffic.
   */
  requestsPerSecond: Schema.NullOr(Schema.Finite),

  /**
   * When the crawl stops counting unless it is seen again, in epoch milliseconds.
   */
  expiresAt: Schema.Finite,
});

/**
 * Permission for one physical request.
 */
const Lease = Schema.Struct({
  /**
   * Random identifier of the request.
   */
  id: Schema.String,

  /**
   * Crawl that sent the request.
   */
  crawlerId: Schema.String,

  /**
   * Throttle epoch in which the request started; responses from older epochs cannot end a pause.
   */
  epoch: Schema.Finite,

  /**
   * When an unreported request stops counting, in epoch milliseconds.
   */
  expiresAt: Schema.Finite,
});

/**
 * Everything the scheduler knows about one origin. All times are epoch milliseconds.
 */
export const OriginRecordSchema = Schema.Struct({
  /**
   * No request may start before this moment.
   */
  cooldownUntil: Schema.Finite,

  /**
   * Response that set the current deadline, or `null` before the first throttle.
   */
  cause: Schema.NullOr(PauseCause),

  /**
   * When the most recent request started, or `null` before the first one.
   */
  lastStartAt: Schema.NullOr(Schema.Finite),

  /**
   * Number of backoff steps so far, which tells current responses from outdated ones.
   */
  epoch: Schema.Finite,

  /**
   * Consecutive throttles, which select the fallback wait.
   */
  streak: Schema.Finite,

  /**
   * Whether the origin still waits for one normal response before it reopens.
   */
  recovering: Schema.Boolean,

  /**
   * Reduced concurrency after a throttle, or `null` when only the configured ceiling applies.
   */
  limit: Schema.NullOr(Schema.Finite),

  /**
   * Normal responses since the last throttle.
   */
  successes: Schema.Finite,

  /**
   * Crawls sharing the origin.
   */
  crawlers: Schema.Array(Crawler),

  /**
   * Requests waiting for a response.
   */
  leases: Schema.Array(Lease),
});

/**
 * Scheduling state of one origin.
 */
export type OriginRecord = typeof OriginRecordSchema.Type;

/**
 * Why an origin is paused.
 */
export type OriginPauseCause = typeof PauseCause.Type;

/**
 * Permission for one physical request.
 */
export type OriginLease = typeof Lease.Type;

/**
 * State of an origin no crawl has contacted yet.
 */
export const makeOriginRecord = (): OriginRecord => ({
  cooldownUntil: 0,
  cause: null,
  lastStartAt: null,
  epoch: 0,
  streak: 0,
  recovering: false,
  limit: null,
  successes: 0,
  crawlers: [],
  leases: [],
});

/**
 * Applies a cooldown remembered from an earlier run when it outlasts what the record knows, such as
 * after the shared state was lost. An expired or missing deadline changes nothing.
 */
export const withKnownCooldown = (
  record: OriginRecord,
  until: number | undefined,
  now: number,
): OriginRecord =>
  until === undefined || until <= Math.max(now, record.cooldownUntil)
    ? record
    : {
        ...record,
        cooldownUntil: until,
        cause: { status: 429, hint: 'retry-after' },
        recovering: true,
        limit: 1,
      };

/**
 * One request asking to start.
 */
export type AdmissionRequest = {
  /**
   * Identifier given to the lease when the request may start.
   */
  readonly leaseId: string;

  /**
   * Crawl sending the request, with its current limits.
   */
  readonly crawler: Omit<typeof Crawler.Type, 'expiresAt'>;

  /**
   * How long the lease lasts without a report, in milliseconds.
   */
  readonly leaseDurationMs: number;
};

/**
 * Whether a request may start now, or what it has to wait for.
 */
export type AdmissionDecision =
  | { readonly kind: 'granted'; readonly lease: OriginLease }
  | { readonly kind: 'cooldown'; readonly until: number; readonly cause: OriginPauseCause }
  | { readonly kind: 'paced'; readonly until: number }
  | { readonly kind: 'busy' };

/**
 * What one finished request says about its origin. `released` covers interrupted requests.
 */
export type RequestOutcome =
  | { readonly kind: 'throttled'; readonly status: number; readonly retryAfterMs?: number }
  | { readonly kind: 'normal' }
  | { readonly kind: 'transient' }
  | { readonly kind: 'released' };

/**
 * Milliseconds between request starts under the slowest configured rate, or 0 when unpaced.
 */
const paceIntervalMs = (crawlers: OriginRecord['crawlers']): number =>
  Math.max(
    0,
    ...crawlers.map(({ requestsPerSecond }) =>
      requestsPerSecond === null ? 0 : MS_PER_SECOND / requestsPerSecond,
    ),
  );

/**
 * Registers the asking crawl and forgets crawls and requests that went silent. Deadlines survive.
 */
const refreshed = (record: OriginRecord, request: AdmissionRequest, now: number): OriginRecord => ({
  ...record,
  crawlers: [
    ...record.crawlers.filter(({ id, expiresAt }) => id !== request.crawler.id && expiresAt > now),
    { ...request.crawler, expiresAt: now + CRAWLER_EXPIRY_MS },
  ],
  leases: record.leases.filter(({ expiresAt }) => expiresAt > now),
});

/**
 * Checks the cooldown, the pacing deadline and the available concurrency in one step, and records
 * the start when all three allow it.
 */
export const admitRequest = (
  previous: OriginRecord,
  request: AdmissionRequest,
  now: number,
): readonly [AdmissionDecision, OriginRecord] => {
  const record = refreshed(previous, request, now);
  if (record.cause !== null && record.cooldownUntil > now) {
    return [{ kind: 'cooldown', until: record.cooldownUntil, cause: record.cause }, record];
  }

  const pacedUntil =
    record.lastStartAt === null ? now : record.lastStartAt + paceIntervalMs(record.crawlers);
  if (pacedUntil > now) {
    return [{ kind: 'paced', until: pacedUntil }, record];
  }

  // Requests sent before the throttle are still in flight, but must not delay the recovery request.
  const competing = record.recovering
    ? record.leases.filter(({ epoch }) => epoch === record.epoch)
    : record.leases;
  const ceiling = Math.min(...record.crawlers.map(({ concurrency }) => concurrency));
  if (competing.length >= Math.min(ceiling, record.limit ?? ceiling)) {
    return [{ kind: 'busy' }, record];
  }

  const lease: OriginLease = {
    id: request.leaseId,
    crawlerId: request.crawler.id,
    epoch: record.epoch,
    expiresAt: now + request.leaseDurationMs,
  };
  return [
    { kind: 'granted', lease },
    { ...record, lastStartAt: now, leases: [...record.leases, lease] },
  ];
};

/**
 * One finished request being applied to its origin.
 */
export type OutcomeReport = {
  /**
   * Permission the request ran under.
   */
  readonly lease: OriginLease;

  /**
   * What the request says about the origin.
   */
  readonly outcome: RequestOutcome;

  /**
   * When the request finished, in epoch milliseconds.
   */
  readonly now: number;

  /**
   * Random number from 0 to 1, used only for fallback waits.
   */
  readonly jitter: number;
};

/**
 * Computes when a throttled response allows the next request. Without a server-provided delay, the
 * wait depends on how many throttles came in a row.
 */
const cooldownDeadline = (
  streak: number,
  retryAfterMs: number | undefined,
  { now, jitter }: OutcomeReport,
): number => {
  const step = Math.min(streak, FALLBACK_DELAYS_MS.length) - 1;
  const fallback = Number(FALLBACK_DELAYS_MS[step]) * (1 + MAX_JITTER_RATIO * jitter);
  return Math.min(MAX_DEADLINE_MS, Math.ceil(now + (retryAfterMs ?? fallback)));
};

/**
 * Pauses the origin after a throttled response. Responses to requests sent before the current pause
 * belong to the same backoff step: they may extend the deadline but never advance the backoff.
 */
const throttled = (
  record: OriginRecord,
  outcome: Extract<RequestOutcome, { readonly kind: 'throttled' }>,
  report: OutcomeReport,
): OriginRecord => {
  const isNewStep = report.lease.epoch === record.epoch;
  const streak = isNewStep ? record.streak + 1 : record.streak;
  const until = cooldownDeadline(streak, outcome.retryAfterMs, report);
  const paused: OriginRecord = {
    ...record,
    epoch: isNewStep ? record.epoch + 1 : record.epoch,
    streak,
    recovering: true,
    limit: 1,
    successes: 0,
  };
  if (until <= record.cooldownUntil) {
    return paused;
  }

  const hint = outcome.retryAfterMs === undefined ? 'backoff' : 'retry-after';
  return { ...paused, cooldownUntil: until, cause: { status: outcome.status, hint } };
};

/**
 * Reopens the origin after a normal response and raises its concurrency step by step until the
 * configured ceiling applies again.
 */
const succeeded = (record: OriginRecord, lease: OriginLease): OriginRecord => {
  if (record.limit === null || lease.epoch !== record.epoch) {
    return record;
  }

  const successes = record.successes + 1;
  if (successes % SUCCESSES_PER_STEP !== 0) {
    return { ...record, recovering: false, successes };
  }

  const limit = record.limit + 1;
  const isFullyRecovered = record.crawlers.every(({ concurrency }) => limit >= concurrency);
  return {
    ...record,
    recovering: false,
    successes,
    streak: 0,
    limit: isFullyRecovered ? null : limit,
  };
};

/**
 * Ends a request's lease and applies what its outcome says about the origin in the same step.
 */
export const reportOutcome = (previous: OriginRecord, report: OutcomeReport): OriginRecord => {
  const { lease, outcome } = report;
  const record = { ...previous, leases: previous.leases.filter(({ id }) => id !== lease.id) };
  if (outcome.kind === 'throttled') {
    return throttled(record, outcome, report);
  }

  return outcome.kind === 'normal' ? succeeded(record, lease) : record;
};

/**
 * Removes a finished crawl and its requests. The cooldown and the recovery state stay.
 */
export const withoutCrawler = (record: OriginRecord, crawlerId: string): OriginRecord => ({
  ...record,
  crawlers: record.crawlers.filter(({ id }) => id !== crawlerId),
  leases: record.leases.filter((lease) => lease.crawlerId !== crawlerId),
});
