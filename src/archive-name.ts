import { Effect } from 'effect';

import type { ProviderKind } from './providers.ts';

import { ARCHIVE_LOCKS_DIRECTORY } from './archive-lock.ts';
import { InvalidOptionsError, parseInput } from './errors.ts';
import { parseGitHubUrl } from './github-snapshot.ts';
import { normalizeUrl, sanitizeSegment, scopePathFor, shortHash } from './paths.ts';

/**
 * Maximum length of a collection archive folder name, kept short for cross-platform path limits.
 */
export const MAX_ARCHIVE_NAME_LENGTH = 80;

/**
 * Leading `www.` host prefix stripped from derived website archive names.
 */
const WWW_PREFIX_PATTERN = /^www\./i;

/**
 * Path separators, Windows-forbidden filename characters, and ASCII control characters disallowed
 * in archive directory names.
 */
// oxlint-disable-next-line eslint/no-control-regex -- Portable directory names cannot contain reserved or ASCII control characters.
const INVALID_ARCHIVE_NAME_PATTERN = /[<>:"/\\|?*\u0000-\u001f]/;

/**
 * Dot-only directory names (`.` or `..`) that would escape or alias the collection root.
 */
const DOT_ONLY_NAME_PATTERN = /^\.+$/;

/**
 * Trailing dots or spaces that Windows silently strips, causing name aliasing or late failures.
 */
const TRAILING_DOT_OR_SPACE_PATTERN = /[. ]+$/;

/**
 * Reserved Windows DOS device names (including superscript digits `¹`, `²`, `³` and optional
 * extensions) that cannot be used as directory names across platforms.
 */
const WINDOWS_RESERVED_NAME_PATTERN =
  /^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/i;

/**
 * Collection-reserved names used for internal docsdown bookkeeping.
 */
const RESERVED_COLLECTION_NAMES: ReadonlySet<string> = new Set([ARCHIVE_LOCKS_DIRECTORY]);

/**
 * Trailing hyphens, dots, or spaces trimmed from derived archive slugs.
 */
const TRAILING_SLUG_TRIM_PATTERN = /[-. ]+$/;

/**
 * Prefix prepended when a derived slug collides with a Windows reserved device name.
 */
const RESERVED_DERIVED_PREFIX = 'site-';

/**
 * Builds a consistent validation error for invalid archive folder names.
 */
const invalidName = (message: string): InvalidOptionsError => new InvalidOptionsError({ message });

/**
 * Checks whether a single directory name is portable across POSIX and Windows filesystems.
 */
const isPortableArchiveName = (value: string): boolean =>
  value.length > 0 &&
  value.length <= MAX_ARCHIVE_NAME_LENGTH &&
  !RESERVED_COLLECTION_NAMES.has(value.toLowerCase()) &&
  !DOT_ONLY_NAME_PATTERN.test(value) &&
  !INVALID_ARCHIVE_NAME_PATTERN.test(value) &&
  !TRAILING_DOT_OR_SPACE_PATTERN.test(value) &&
  !WINDOWS_RESERVED_NAME_PATTERN.test(value);

/**
 * Validates a user-supplied `--name` value so it stays a single portable directory beneath the
 * collection root across POSIX and Windows.
 */
export const validateArchiveName = (name: string): Effect.Effect<string, InvalidOptionsError> => {
  const trimmed = name.trim();
  if (!trimmed) {
    return Effect.fail(invalidName('--name must be a non-empty directory name'));
  }

  if (!isPortableArchiveName(trimmed)) {
    return Effect.fail(
      invalidName(
        `--name must be a single portable directory name (at most ${MAX_ARCHIVE_NAME_LENGTH} characters, no path separators, reserved characters, trailing dots, or Windows device names)`,
      ),
    );
  }

  return Effect.succeed(trimmed);
};

/**
 * Bounds a derived archive slug to a portable length by truncating and appending a stable hash.
 */
const capArchiveName = (slug: string): string => {
  if (slug.length <= MAX_ARCHIVE_NAME_LENGTH) {
    return slug;
  }

  const hash = shortHash(slug);
  const prefixLength = MAX_ARCHIVE_NAME_LENGTH - hash.length - 1;
  const prefix = slug.slice(0, prefixLength).replace(TRAILING_SLUG_TRIM_PATTERN, '');
  return `${prefix}-${hash}`;
};

/**
 * Normalizes a derived slug after all segment transforms so it can never reduce to `.`, `..`, a
 * trailing-dot name, or a Windows reserved device name.
 */
const finalizeDerivedSlug = (raw: string): string => {
  const trimmed = raw.replace(TRAILING_SLUG_TRIM_PATTERN, '');
  if (!trimmed || DOT_ONLY_NAME_PATTERN.test(trimmed)) {
    return '_';
  }

  const portable = WINDOWS_RESERVED_NAME_PATTERN.test(trimmed)
    ? `${RESERVED_DERIVED_PREFIX}${trimmed}`
    : trimmed;
  return capArchiveName(portable);
};

/**
 * Joins sanitized, lowercase URL or repository segments into a portable flat folder name.
 */
const buildArchiveSlug = (segments: ReadonlyArray<string>, search: string): string => {
  const base = segments.map((segment) => sanitizeSegment(segment).toLowerCase()).join('-');
  const withQuery = search ? `${base}-${shortHash(search)}` : base;
  return finalizeDerivedSlug(withQuery);
};

/**
 * Derives a deterministic, cross-platform-safe archive folder name for `--local` and `--global`.
 *
 * GitHub URLs map to `<owner>-<repo>` plus any selected subpath segments; website URLs map to
 * `<host>` (without a leading `www.`) plus scope path segments and an optional query hash.
 */
export const deriveArchiveName = (
  url: string,
  provider: ProviderKind,
): Effect.Effect<string, InvalidOptionsError> => {
  if (provider === 'github') {
    return parseInput(() => parseGitHubUrl(url)).pipe(
      Effect.map((target) => {
        const subpath = target.repositoryPath.split('/').filter(Boolean);
        return buildArchiveSlug([target.owner, target.repository, ...subpath], '');
      }),
    );
  }

  return parseInput(() => normalizeUrl(url)).pipe(
    Effect.map((parsed) => {
      const host = parsed.host.replace(WWW_PREFIX_PATTERN, '');
      const scopeSegments = scopePathFor(parsed).split('/').filter(Boolean);
      return buildArchiveSlug([host, ...scopeSegments], parsed.search);
    }),
  );
};
