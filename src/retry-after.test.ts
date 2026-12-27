import { describe, expect, it } from 'vite-plus/test';

import { parseHttpDate, parseRetryAfter } from './retry-after.ts';

/**
 * The moment RFC 9110 uses in its HTTP date examples.
 */
const RFC_EXAMPLE = Date.UTC(1994, 10, 6, 8, 49, 37);

/**
 * Parses a `Retry-After` value received at `receivedAt` together with the response's `Date`.
 */
const parse = (retryAfter: string | undefined, date?: string, receivedAt = RFC_EXAMPLE) =>
  parseRetryAfter({ retryAfter, date }, receivedAt);

describe('HTTP dates', () => {
  it.each([
    'Sun, 06 Nov 1994 08:49:37 GMT',
    'Sunday, 06-Nov-94 08:49:37 GMT',
    'Sun Nov  6 08:49:37 1994',
  ])('parses %s', (value) => {
    expect(parseHttpDate(value)).toBe(RFC_EXAMPLE);
  });

  it('places two-digit years below 70 in this century', () => {
    expect(parseHttpDate('Wednesday, 06-Jan-27 00:00:00 GMT')).toBe(Date.UTC(2027, 0, 6));
  });

  it.each([
    '',
    'Mon 2020',
    '2026-12-27T00:00:00Z',
    'Sun, 31 Feb 2027 00:00:00 GMT',
    'Sun, 06 Foo 1994 08:49:37 GMT',
    'Sun, 06 Nov 1994 08:49:37 +0100',
  ])('rejects %j', (value) => {
    expect(parseHttpDate(value)).toBeUndefined();
  });
});

describe('Retry-After', () => {
  it('reads whole seconds and waits at least one', () => {
    expect(parse('60')).toBe(60_000);
    expect(parse(' 5 ')).toBe(5000);
    expect(parse('0')).toBe(1000);
  });

  it('measures dates from the response date rather than a skewed local clock', () => {
    const skewedClock = RFC_EXAMPLE + 86_400_000;
    const retryAfter = 'Sun, 06 Nov 1994 08:50:07 GMT';
    expect(parse(retryAfter, 'Sun, 06 Nov 1994 08:49:37 GMT', skewedClock)).toBe(30_000);
  });

  it('falls back to the receipt time without a valid response date', () => {
    const retryAfter = 'Sun, 06 Nov 1994 08:50:07 GMT';
    expect(parse(retryAfter)).toBe(30_000);
    expect(parse(retryAfter, 'yesterday')).toBe(30_000);
  });

  it('waits one second for a past date', () => {
    expect(parse('Sun, 06 Nov 1994 08:00:00 GMT')).toBe(1000);
  });

  it.each([undefined, '', '-1', '1.5', '1e3', 'soon'])('ignores %j', (value) => {
    expect(parse(value)).toBeUndefined();
  });
});
