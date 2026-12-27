# docsdown internals

This page describes the archive bookkeeping and filesystem guarantees behind docsdown. See the [README](../README.md) for installation and usage.

## Manifests

`manifest.json` is both the latest run report and the ownership registry used for safe cleanup. It includes:

- Run status, timestamp, provider, source, and selected scopes.
- Page, discovery index, and media totals; indexes remain separate from the page count.
- The source URL and resolved title of every downloaded page.
- Counts for each acquisition strategy.
- Page, media, transport, and cleanup failures.
- How rate limits affected the run (`rateLimit`), when they did.
- Every generated file's relative path, source URL, byte size, kind (`page`, `index`, or `media`), and SHA-256 digest.

A shortened example:

```json
{
  "schemaVersion": 1,
  "status": "success",
  "provider": "website",
  "source": "https://example.com/docs",
  "scopePaths": ["/docs"],
  "pagesDownloaded": 2,
  "indexesDownloaded": 2,
  "mediaDownloaded": 1,
  "pages": [
    {
      "url": "https://example.com/docs",
      "title": "Documentation"
    },
    {
      "url": "https://example.com/docs/installation",
      "title": "Installation"
    }
  ],
  "strategies": {
    "markdown-suffix": 1,
    "markdown-content-negotiation": 0,
    "html-conversion": 1
  },
  "failures": [],
  "truncated": false
}
```

Each run replaces `manifest.json`; docsdown keeps no history of earlier runs.

A run that a server throttled also records:

```json
{
  "rateLimit": {
    "throttledResponses": 4,
    "cooldownMs": 210000,
    "pending": 17,
    "earliestRetryAt": "2026-08-09T11:00:00.000Z",
    "resumable": true
  }
}
```

`pending` counts the known pages, navigation lookups and media that were left for later. It is `0`, and `earliestRetryAt` is `null`, when the run waited out every pause. A run with pending work is `partial`, even when nothing failed. Reaching `--max-pages` is reported separately as `truncated`.

## Resume checkpoint

A website download keeps its progress in `.docsdown-resume.json`. The file is written before the first request, about every two seconds during the crawl, and once more when the run is interrupted, deferred or fails with work left. It is removed after the manifest of a run without pending work is written.

The checkpoint holds the source and options as in `docsdown.json`, the saved pages and files with their digests, queued and in-flight pages, navigation lookups and media that are still owed, known page keys, failures, and the deadlines of paused origins. It contains no credentials. A page is recorded together with its links, so a crash repeats in-flight work but loses no discovered page.

`docsdown resume` takes the archive lock, then checks the checkpoint before any request:

- An unknown version, an unsafe path, or a page outside the source's scope is rejected with an explanation.
- When `docsdown.json` names another source, resuming is refused. An existing `docsdown.json` is not changed.
- Saved files are compared with their digests. Missing files are queued again; edited files are kept and reported.

The new run continues the old counts, so `--max-pages` covers both runs together and the manifest describes the combined archive.

## Shared rate-limit state

docsdown processes of one user coordinate through one small JSON file per origin in the user's cache directory: `$XDG_CACHE_HOME/docsdown/origins`, or by default `~/Library/Caches/docsdown/origins` on macOS, `%LOCALAPPDATA%\docsdown\Cache\origins` on Windows, and `~/.cache/docsdown/origins` elsewhere. Each file holds the origin, its pause and its active requests, but no page URLs or credentials. The lowest concurrency and request rate of the active processes apply. Requests of a crashed process expire after 45 seconds.

When the directory cannot be used, docsdown prints a warning and coordinates within its own process only. The files can be deleted at any time when no download is running; doing so forgets outstanding pauses.

## Safe stale-file cleanup

After a complete update, files owned by the previous archive but absent from the new result become stale. Cleanup is intentionally conservative:

| Situation                    | Behavior                                                        |
| ---------------------------- | --------------------------------------------------------------- |
| Complete, failure-free run   | Removes stale files whose recorded digest still matches.        |
| Page or media failure        | Records a partial run and removes nothing.                      |
| Work deferred or interrupted | Keeps a checkpoint and removes nothing.                         |
| `--max-pages` reached        | Records a truncated run and removes nothing.                    |
| Stale file edited locally    | Preserves the file and records it in the manifest.              |
| `--keep-stale` used          | Retains stale files while preserving ownership for a later run. |
| File absent already          | Treats it as safely removed.                                    |

Only paths previously recorded by docsdown with a valid digest are cleanup candidates. `docsdown.json`, `manifest.json` and `.docsdown-resume.json` are never cleanup targets.

## Filesystem safety

Remote documentation is treated as untrusted input. Page URLs, GitHub tree entries, media references, manifest records, resume checkpoints, and update configurations cannot select a file outside the chosen archive root.

Every filesystem mutation passes through one canonical output boundary:

- Literal, percent-encoded, double-encoded, and Unicode dot segments cannot escape the archive.
- Existing parent directories are resolved before use. A symlink or redirected parent that leaves the archive is rejected.
- Page, media, manifest, and configuration writes use a temporary file followed by an atomic rename. Final symlinks and hard links are not followed for writes.
- Stale cleanup resolves and revalidates owned files before reading or removing them.
- `docsdown update` does not accept configurations reached through a directory symlink outside its search root.
- `docsdown update` ignores `docsdown.json` files inside an archive's `content/` and `media/` trees, so downloaded content can never act as an update configuration.
- Malformed percent-encoding in remote links is tolerated; it cannot abort a run.

Trust anchors and locking:

- **Custom (`--output <directory>`):** The user-supplied path is the trust anchor. If that path is itself a symlink, its canonical target becomes the archive root.
- **Collections (`--local` `./.docs` and `--global` `~/.docsdown`):** The collection root is the trust anchor (if the collection root itself is a symlink, its canonical target becomes the collection root). Every archive child beneath it must be a portable single path segment (at most 80 characters, rejecting path separators, reserved characters, dot-only names, trailing dots/spaces, and Windows device names including `COM¹`–`COM³` and `LPT¹`–`LPT³`; derived slugs are transformed safely into portable names). Pre-existing symlinked or non-directory children are rejected, and existing `docsdown.json` and legacy `.docsdown.json` paths are verified through the boundary with `lstat` before writes begin (both during direct downloads and during `docsdown update`).
- **Per-archive locking & safe discovery:** Every download, update and resume (`--local`, `--global`, `--output`, `docsdown update`, and `docsdown resume`) acquires an exclusive `.docsdown.lock` file inside the physical archive root itself, so all entry points and case-insensitive filesystem aliases contend on the same lock without writing outside the archive. Archive discovery and `docsdown list` use `lstat`, skip transient files that disappear mid-walk, and read only regular files so dangling symlinks, in-flight atomic-write temporaries, or special files (such as FIFOs) cannot abort or hang a listing.

The boundary protects against remote path input and pre-existing redirected paths. As with other portable filesystem tools, the output tree should not be concurrently mutated by an untrusted local process while a run is in progress.

Please report vulnerabilities privately as described in [SECURITY.md](../SECURITY.md).
