import * as path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { RateLimitReport } from './rate-limit-report.ts';

import { describeDeferral, resumeCommand } from './rate-limit-report.ts';

const report: RateLimitReport = {
  throttledResponses: 1,
  cooldownMs: 0,
  pending: 17,
  earliestRetryAt: '2030-01-01T00:00:00.000Z',
  resumable: true,
};

describe('resume command', () => {
  it.each([
    { directory: path.resolve('docs/site'), expected: './docs/site' },
    { directory: path.resolve('../elsewhere'), expected: path.resolve('../elsewhere') },
    { directory: path.resolve('my docs'), expected: '"./my docs"' },
  ])('names $expected', ({ directory, expected }) => {
    expect(resumeCommand(directory)).toBe(`docsdown resume --output ${expected}`);
  });
});

describe('deferral description', () => {
  const rootDirectory = path.resolve('docs');
  const outcome =
    'Archive remained partial: 17 item(s) deferred by a rate limit until 2030-01-01T00:00:00.000Z';

  it('mentions resume only when a checkpoint exists', () => {
    expect(describeDeferral({ rootDirectory, rateLimit: report })).toBe(
      `${outcome}\nResume with docsdown resume --output ./docs`,
    );
    expect(describeDeferral({ rootDirectory, rateLimit: { ...report, resumable: false } })).toBe(
      outcome,
    );
  });

  it('says nothing when no work was deferred', () => {
    expect(describeDeferral({ rootDirectory })).toBeUndefined();
    expect(
      describeDeferral({ rootDirectory, rateLimit: { ...report, earliestRetryAt: null } }),
    ).toBeUndefined();
  });
});
