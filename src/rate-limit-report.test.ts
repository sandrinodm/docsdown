import * as path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { RateLimitReport } from './rate-limit-report.ts';

import { describeDeferral, resumeCommand, shellPath } from './rate-limit-report.ts';

const report: RateLimitReport = {
  throttledResponses: 1,
  cooldownMs: 0,
  pending: 17,
  earliestRetryAt: '2030-01-01T00:00:00.000Z',
  resumable: true,
};

describe('resume command', () => {
  it('names an archive beneath the working directory by its relative path', () => {
    expect(resumeCommand(path.resolve('docs/site'))).toBe('docsdown resume --output ./docs/site');
  });

  it('names an archive elsewhere by its absolute path', () => {
    const directory = path.resolve('../elsewhere');
    expect(resumeCommand(directory)).toBe(
      `docsdown resume --output ${shellPath(directory, process.platform)}`,
    );
  });

  it.each([
    { platform: 'linux', value: '/docs/a-b_1', expected: '/docs/a-b_1' },
    { platform: 'linux', value: '/my $HOME', expected: "'/my $HOME'" },
    { platform: 'linux', value: "/it's", expected: String.raw`'/it'\''s'` },
    { platform: 'win32', value: String.raw`C:\docs\RUNNER~1`, expected: 'C:/docs/RUNNER~1' },
    { platform: 'win32', value: String.raw`C:\my docs`, expected: '"C:/my docs"' },
  ] as const)('writes $value for $platform shells', ({ platform, value, expected }) => {
    expect(shellPath(value, platform)).toBe(expected);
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
