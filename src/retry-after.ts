/**
 * Milliseconds in one second.
 */
const MS_PER_SECOND = 1000;

/**
 * Shortest wait applied when a server asks for no delay or names a moment that already passed.
 */
const MIN_RETRY_AFTER_MS = 1000;

/**
 * Pivot of two-digit HTTP years: 70 to 99 belong to the previous century.
 */
const TWO_DIGIT_YEAR_PIVOT = 70;

/**
 * The delay form of `Retry-After`: a nonnegative whole number of seconds.
 */
const DELAY_SECONDS_PATTERN = /^\d+$/u;

/**
 * The preferred HTTP date, such as `Sun, 06 Nov 1994 08:49:37 GMT`.
 */
const IMF_FIXDATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/u;

/**
 * The obsolete RFC 850 date, such as `Sunday, 06-Nov-94 08:49:37 GMT`.
 */
const RFC850_DATE_PATTERN =
  /^(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/u;

/**
 * The obsolete C `asctime` date, such as `Sun Nov 6 08:49:37 1994`, always in UTC.
 */
const ASCTIME_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>[A-Z][a-z]{2}) (?<day>[ \d]\d) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4})$/u;

/**
 * Every date form RFC 9110 requires recipients to accept.
 */
const HTTP_DATE_PATTERNS = [IMF_FIXDATE_PATTERN, RFC850_DATE_PATTERN, ASCTIME_DATE_PATTERN];

/**
 * Month abbreviations of HTTP dates, in calendar order.
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Expands a two-digit HTTP year; four-digit years are returned unchanged.
 */
const fullYear = (year: string): number => {
  const value = Number(year);
  if (year.length > 2) {
    return value;
  }

  return value + (value >= TWO_DIGIT_YEAR_PIVOT ? 1900 : 2000);
};

/**
 * Parses an HTTP date into epoch milliseconds, or returns `undefined` when the value matches none
 * of the three standard forms or names a day that does not exist.
 */
export const parseHttpDate = (value: string): number | undefined => {
  const groups = HTTP_DATE_PATTERNS.map((pattern) => pattern.exec(value)?.groups).find(Boolean);
  if (!groups) {
    return undefined;
  }

  const { year = '', month = '', day, hour, minute, second } = groups;
  const date = new Date(
    Date.UTC(
      fullYear(year),
      MONTHS.indexOf(month),
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    ),
  );
  // `Date.UTC` rolls impossible days and unknown months over into a neighboring month.
  return date.getUTCDate() === Number(day) && date.getUTCMonth() === MONTHS.indexOf(month)
    ? date.getTime()
    : undefined;
};

/**
 * The response headers a retry delay is computed from.
 */
type RetryAfterHeaders = {
  /**
   * Raw `Retry-After` value.
   */
  readonly retryAfter: string | undefined;

  /**
   * Raw `Date` value, which removes the difference between the server's clock and ours.
   */
  readonly date: string | undefined;
};

/**
 * Computes how many milliseconds after receipt a server allows the next request, or `undefined`
 * when `Retry-After` is absent or malformed.
 *
 * Dates are measured from the response's own `Date` when it is valid and from `receivedAt` (epoch
 * milliseconds) otherwise. Zero and past dates still wait one second.
 */
export const parseRetryAfter = (
  headers: RetryAfterHeaders,
  receivedAt: number,
): number | undefined => {
  const value = headers.retryAfter?.trim();
  if (value === undefined) {
    return undefined;
  }

  if (DELAY_SECONDS_PATTERN.test(value)) {
    return Math.max(MIN_RETRY_AFTER_MS, Number(value) * MS_PER_SECOND);
  }

  const retryAt = parseHttpDate(value);
  if (retryAt === undefined) {
    return undefined;
  }

  const sentAt = parseHttpDate(headers.date?.trim() ?? '') ?? receivedAt;
  return Math.max(MIN_RETRY_AFTER_MS, retryAt - sentAt);
};
