<p align="center">
  <img src="./assets/docsdown-banner.webp" alt="docsdown: archive documentation as local Markdown" width="1086">
</p>

# docsdown

[![npm version](https://img.shields.io/npm/v/docsdown.svg)](https://www.npmjs.com/package/docsdown)
[![CI](https://github.com/sandrinodm/docsdown/actions/workflows/ci.yml/badge.svg)](https://github.com/sandrinodm/docsdown/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-24.11%2B%20%7C%2026%2B-339933?logo=nodedotjs&logoColor=white)](package.json)

Archive documentation websites and GitHub repositories as searchable, offline Markdown, including referenced images and videos.

```bash
pnpx docsdown https://orpc.unnoq.com/docs --local
```

`docsdown` prefers first-party Markdown, converts HTML only when necessary, preserves the source hierarchy, rewrites links for local navigation, and records every page in a machine-readable manifest. Each archive is reproducible and can be refreshed later with one command.

## Contents

- [Quick start](#quick-start)
- [Why docsdown?](#why-docsdown)
- [Installation](#installation)
- [Usage](#usage)
- [Listing archives](#listing-archives)
- [Updating archives](#updating-archives)
- [Rate limits and resuming](#rate-limits-and-resuming)
- [Using with AI coding agents](#using-with-ai-coding-agents)
- [How content is acquired](#how-content-is-acquired)
- [Output structure](#output-structure)
- [CLI reference](#cli-reference)
- [Scope and limitations](#scope-and-limitations)
- [Contributing](#contributing)

## Quick start

Download a documentation website or GitHub repository into a project-local `.docs` folder (`--local`), a shared `~/.docsdown` folder (`--global`), or an exact folder of your choice (`--output`):

```console
$ pnpx docsdown https://github.com/sindresorhus/p-map --local
Downloaded .github/security.md
Downloaded readme.md

Saved 2 page(s), 0 discovery index(es), and 0 media file(s).
Archive: /path/to/project/.docs/sindresorhus-p-map
Provider: github
```

The archive contains Markdown pages, localized media when pages reference any, and bookkeeping files:

```text
.docs/
└── sindresorhus-p-map/
    ├── content/
    │   ├── readme.md
    │   └── .github/
    │       └── security.md
    ├── docsdown.json
    └── manifest.json
```

Search it with any local tool:

```bash
rg -n "concurrency" .docs/sindresorhus-p-map
```

List installed local and global archives (including paths and last sync timestamps):

```bash
pnpx docsdown list
```

Refresh every archive beneath `./.docs` later:

```bash
pnpx docsdown update --local
```

There is no separate configuration step. A successful initial download creates `docsdown.json` automatically. Add `.docs/` to `.gitignore` if you prefer not to commit downloaded archives.

## Why docsdown?

Documentation is often optimized for browsers, not for local search, editor navigation, offline use, or indexing by developer tools. `docsdown` turns a documentation subtree into a predictable directory of Markdown and media without requiring a site-specific adapter.

- **Best available source:** Tries a `.md` URL and Markdown content negotiation before converting HTML.
- **LLM-aware discovery:** Preserves optional `llms.txt` and `llms-full.txt` files and uses their structured references to find missing pages.
- **Website and GitHub providers:** Crawls documentation sites or reads Markdown and MDX directly from repositories.
- **Offline navigation:** Rewrites links between downloaded pages and localizes referenced media.
- **Focused archives:** Downloads one page, one GitHub folder, or several selected repository folders.
- **Repeatable updates:** Writes `docsdown.json` automatically and refreshes every configured archive with `docsdown update --local`, `--global`, or `--output`.
- **Auditable output:** Records page titles, source URLs, strategies, failures, and file digests in `manifest.json`.
- **Conservative cleanup:** Removes stale generated files only after a complete run and preserves locally edited files.

## Installation

`docsdown` requires Node.js 24.11+ or 26+. Run it without installing:

```bash
pnpx docsdown <url> --local
pnpx docsdown <url> --global
pnpx docsdown <url> --output ./docs/library-name
```

Or install the CLI globally:

```bash
pnpm add --global docsdown
docsdown <url> --global
```

## Usage

```text
docsdown <url> (--local | --global | --output <directory>) [options]
docsdown update (--local | --global | --output <directory>)
docsdown resume --output <directory>
docsdown list [--local] [--global] [--json]
docsdown list --output <directory> [--json]
```

The examples below use `pnpx`.

### Choose a destination

Every download requires exactly one destination flag:

- `--local` (`-l`): stores the archive in `./.docs/<archive-name>`
- `--global` (`-g`): stores the archive in `~/.docsdown/<archive-name>`
- `--output <directory>` (`-o`): stores the archive directly in `<directory>` without appending a derived folder name

For `--local` and `--global`, `docsdown` derives a deterministic folder name from the URL (for example `orpc.unnoq.com-docs` or `sindresorhus-p-map`) and refuses to overwrite an existing subfolder whose `docsdown.json` belongs to a different source URL. Pass `--name <slug>` (`-n`) to choose a shorter or custom subfolder name:

```bash
pnpx docsdown https://tanstack.com/query/latest/docs --local --name tanstack-query
pnpx docsdown https://orpc.unnoq.com/docs --global --name orpc
pnpx docsdown https://orpc.unnoq.com/docs --output ./reference/orpc
```

### Download a documentation website

The starting path defines the crawl boundary. This downloads `/docs` and pages beneath it, but not the rest of the site:

```bash
pnpx docsdown https://tanstack.com/query/latest/docs --local --name tanstack-query
```

When using `--output`, the path names the archive itself and `docsdown` does not append a hostname or repository name. Use a distinct child directory such as `./docs/orpc` for each library when maintaining several custom archives.

Website crawls also use `llms.txt` and `llms-full.txt` indexes when a site publishes them. See [LLM discovery indexes](#llm-discovery-indexes).

### Download one page

Use `--single-page` when you need one page and its referenced media without following page links:

```bash
pnpx docsdown https://example.com/docs/getting-started \
  --single-page \
  --output ./docs/example-getting-started
```

Single-page downloads do not probe or follow LLM discovery indexes.

### Download a large documentation site

docsdown follows the complete selected documentation scope by default. For a rate-sensitive site, use one request at a time and space out the requests, here to one every two seconds:

```bash
pnpx docsdown https://example.com/docs \
  --concurrency 1 \
  --requests-per-second 0.5 \
  --output ./docs/example
```

See [Rate limits and resuming](#rate-limits-and-resuming) for what happens when a site asks docsdown to slow down.

Use `--max-pages` only when you intentionally want to stop after a fixed number of pages. Limited runs are marked as truncated and do not remove stale files.

### Download a complete GitHub repository

GitHub URLs automatically select the GitHub provider. Markdown and MDX files retain their repository-relative paths.

```bash
pnpx docsdown https://github.com/sindresorhus/p-map --output ./docs/p-map
```

Repository, tree, blob, and `raw.githubusercontent.com` URLs are supported.

### Download one GitHub folder

Point to a GitHub tree URL:

```bash
pnpx docsdown https://github.com/owner/repository/tree/main/docs --output ./docs/repository
```

Only Markdown and MDX beneath `docs` are selected. Referenced assets can still be downloaded from elsewhere in the repository.

### Download several GitHub folders

Repeat `--include` to create one focused archive without downloading every Markdown file in the repository:

```bash
pnpx docsdown https://github.com/owner/repository \
  --include docs \
  --include packages/sdk/docs \
  --include examples/guides \
  --output ./docs/repository
```

When the URL already selects a tree, include paths are relative to that tree:

```bash
pnpx docsdown https://github.com/owner/repository/tree/main/docs \
  --include guides \
  --include reference \
  --output ./docs/repository
```

The complete include list describes the desired archive. On a later successful run, previously generated pages outside that selection are eligible for stale-file cleanup. Use `--keep-stale` when intentionally merging multiple runs.

### Download one GitHub Markdown file

A blob URL selects exactly one file and its referenced media:

```bash
pnpx docsdown https://github.com/owner/repository/blob/main/README.md --output ./docs/repository-readme
```

Raw-content URLs work as well:

```bash
pnpx docsdown https://raw.githubusercontent.com/owner/repository/main/README.md --output ./docs/repository-readme
```

### Download a private GitHub repository

Provide a token at runtime:

```bash
GITHUB_TOKEN=github_pat_... pnpx docsdown https://github.com/owner/private-repository \
  --output ./docs/private-repository
```

The token is sent only to GitHub API requests. It is never sent to external media hosts, written to Markdown, or persisted in `docsdown.json`.

Providing a token is also useful for higher GitHub API rate limits when archiving public repositories.

### Force a provider

Provider selection defaults to `auto`. Override it when a URL is routed through a proxy or needs non-standard handling:

```bash
pnpx docsdown https://github.com/owner/repository --provider github --output ./docs/repository
pnpx docsdown https://github.com/owner/repository/tree/main/docs \
  --provider website \
  --output ./docs/rendered-repository
```

Valid values are `auto`, `website`, and `github`. The GitHub provider still requires a supported GitHub URL, and GitHub `--include` paths are rejected by the website provider.

### Limit media downloads

Images and videos are downloaded only when referenced by selected content. Skip individual files larger than a chosen size:

```bash
pnpx docsdown https://example.com/docs --max-media-mb 25 --output ./docs/example
```

The limit is checked against the declared response size and enforced while bytes are received, so an oversized file is abandoned without being buffered in full.

### Inspect request-level progress

Normal output reports completed pages. Use `--verbose` to see probes, page requests, and skipped media:

```bash
pnpx docsdown https://example.com/docs --verbose --output ./docs/example
```

## Listing archives

`docsdown list` inspects installed archives and reports their names, scopes, archive and `content/` paths, source URLs, providers, last sync timestamps, statuses, and counts. Without scope flags, it scans both `./.docs` and `~/.docsdown`:

```bash
pnpx docsdown list
pnpx docsdown list --local
pnpx docsdown list --global
pnpx docsdown list --output ./reference
```

Pass `--json` for machine-readable output that coding agents and scripts can parse directly:

```bash
pnpx docsdown list --json
```

Each entry in `archives` includes `name`, `scope`, `path`, `contentPath`, `configPath`, `manifestPath`, `source`, `provider`, `lastSyncedAt`, `status`, `pagesDownloaded`, `indexesDownloaded`, `mediaDownloaded`, `truncated`, and `failures`. Archives whose latest run was rate limited also have a `rateLimit` object with `throttledResponses`, `cooldownMs`, `pending`, `earliestRetryAt`, and `resumable`. Invalid `docsdown.json` files are reported in `invalid` without hiding healthy archives.

## Updating archives

Every completed download writes a token-free `docsdown.json` beside `manifest.json`. It contains everything needed to reproduce the archive:

```json
{
  "schemaVersion": 1,
  "source": "https://github.com/owner/repository",
  "provider": "github",
  "options": {
    "concurrency": 2,
    "maxMediaBytes": 104857600,
    "singlePage": false,
    "keepStale": false,
    "verbose": false,
    "githubPaths": ["docs", "packages/sdk/docs"]
  }
}
```

`options` also holds `requestsPerSecond`, `maxRateLimitWait`, and `maxPages` when they were set.

`docsdown update` requires `--local`, `--global`, or `--output <directory>` so updates stay explicit:

```bash
pnpx docsdown update --local
pnpx docsdown update --global
pnpx docsdown update --output ./reference
```

> Upgrading from v0.4 or earlier? Pass `docsdown update --output ./docs` to refresh archives stored under the old default `./docs` directory (`--local` searches `./.docs`).

Configuration files are discovered recursively. Archives update sequentially so their individual concurrency limits do not multiply unexpectedly. Invalid configs and failed or partial downloads are reported after every other archive has been attempted, and the command exits unsuccessfully when any update remains incomplete.

Private repositories still require a runtime token:

```bash
GITHUB_TOKEN=github_pat_... pnpx docsdown update --local
```

## Rate limits and resuming

An HTTP 429 response, or a 503 with `Retry-After`, pauses every request to that origin. docsdown waits for as long as `Retry-After` says, or 30 seconds and longer on each repeat when the header is missing. It then continues with one request at a time and speeds up again as requests succeed. Other origins, such as a media CDN, carry on in the meantime. docsdown processes of the same user share these pauses, so two downloads from one site do not work against each other.

By default docsdown waits at most 300 seconds per origin in one run. Change that with `--max-rate-limit-wait <seconds>`; `0` never waits. When the limit is reached, or a page is still rate limited after four attempts, docsdown saves what it has, marks the archive as `partial`, and exits with an error.

An interrupted or rate-limited website download can be continued:

```bash
pnpx docsdown resume --output ./docs/example
```

`resume` takes the exact directory of one archive, also for archives created with `--local` or `--global`. It uses the original options, keeps the pages that were saved, and downloads only what is left. Saved files that you deleted are downloaded again, and files that you edited are kept. It does not send requests before the server's deadline has passed.

GitHub downloads cannot be resumed; run them again with a `GITHUB_TOKEN` for a higher limit. `docsdown update` always starts a full refresh.

## Using with AI coding agents

The [use-local-docs skill](skills/use-local-docs/SKILL.md) helps coding agents discover and use downloaded documentation while developing, debugging, and reviewing a project. It covers focused searches, version compatibility, archive coverage, and fallback to official sources.

The skill is not included in the npm package. Copy it from this repository into your agent's skills directory, for example for Claude Code:

```bash
git clone --depth 1 https://github.com/sandrinodm/docsdown.git /tmp/docsdown
mkdir -p .claude/skills
cp -r /tmp/docsdown/skills/use-local-docs .claude/skills/
```

## How content is acquired

The website provider tries three strategies in order for every page:

1. **Markdown suffix:** Requests the page path with `.md` appended and accepts Markdown or non-HTML plain text.
2. **Markdown content negotiation:** Requests the original URL with `Accept: text/markdown` and requires a Markdown content type.
3. **HTML conversion:** Extracts the likely documentation content and converts it through the unified/remark pipeline.

This ordering preserves first-party Markdown whenever a site exposes it, including the Markdown content-negotiation convention pioneered by Cloudflare. HTML conversion remains the broad compatibility fallback.

The GitHub provider uses the recursive Git Trees API to discover Markdown and MDX, then downloads raw file contents. Relative Markdown links are rewritten when their targets are part of the selection. Referenced repository media is stored beneath `media/repository`; external media is grouped by host.

### LLM discovery indexes

Website crawls probe for `llms.txt` and `llms-full.txt` at both the origin root and the selected crawl scope. Files that exist are preserved verbatim at their corresponding archive paths. File-list links from `llms.txt` and `Source:` page boundaries from `llms-full.txt` supplement ordinary link discovery; the normal same-origin and path-scope rules still decide which pages enter the crawl.

Absolute, protocol-relative, root-relative, and document-relative references are resolved against the index URL. References outside the allowed origin or path are skipped with a warning, deduplicated by resolved URL. Discovery indexes do not count against `--max-pages`.

## Output structure

Website archives mirror URL paths beneath `content/` in the exact output directory. When the site exposes LLM discovery indexes, their remote root or scope placement is preserved alongside the pages:

```text
docs/
└── example/
    ├── content/
    │   ├── llms.txt
    │   ├── llms-full.txt
    │   ├── docs.md
    │   └── docs/
    │       ├── installation.md
    │       ├── llms.txt
    │       ├── llms-full.txt
    │       └── guides/
    │           └── routing.md
    ├── media/
    │   ├── example.com/images/logo.svg
    │   └── cdn.example.net/videos/demo.mp4
    ├── docsdown.json
    └── manifest.json
```

GitHub archives preserve repository paths beneath `content/` in their chosen output directory:

```text
docs/
└── repository/
    ├── content/
    │   ├── README.md
    │   └── docs/
    │       └── installation.md
    ├── media/
    │   └── repository/images/logo.svg
    ├── docsdown.json
    └── manifest.json
```

Every generated documentation page begins with provenance frontmatter. Preserved `llms.txt` and `llms-full.txt` indexes remain byte-for-byte identical to their remote sources:

```yaml
---
source: 'https://example.com/docs/installation'
title: 'Installation'
downloaded_at: '2026-08-09T10:00:00.000Z'
content_type: 'text/markdown'
download_strategy: 'markdown-content-negotiation'
---
```

Common aliases of one page, such as `/guide`, `/guide/`, `/guide.md`, and `/guide/index.html`, share a single archive file, so local links resolve no matter which form a page uses. Query strings are represented by stable hash suffixes so distinct URLs cannot overwrite each other.

`manifest.json` records the run status, every downloaded page and media file with its SHA-256 digest, acquisition strategy counts, and failures. Stale files are removed only after a complete, failure-free run, and files you edited locally are preserved. See [docs/internals.md](docs/internals.md) for the manifest format and cleanup rules.

## CLI reference

### Download options

| Option                            | Default | Description                                                                                         |
| --------------------------------- | ------: | --------------------------------------------------------------------------------------------------- |
| `--local, -l`                     |     off | Store the archive beneath `./.docs/<name>`.                                                         |
| `--global, -g`                    |     off | Store the archive beneath `~/.docsdown/<name>`.                                                     |
| `--output, -o <directory>`        |    none | Custom exact destination directory for this archive (mutually exclusive with `--local`/`--global`). |
| `--name, -n <name>`               | derived | Archive folder name beneath `--local` or `--global` (cannot be combined with `--output`).           |
| `--concurrency, -c <n>`           |     `2` | Maximum simultaneous page, discovery index, or media requests within one archive.                   |
| `--requests-per-second <n>`       |    none | Limits request starts per second and origin, such as `0.5`.                                         |
| `--max-rate-limit-wait <seconds>` |   `300` | Longest total wait for rate limits of one origin; `0` never waits.                                  |
| `--max-pages <n>`                 |    none | Optional ceiling for selected or crawled Markdown pages; omitted downloads the full scope.          |
| `--max-media-mb <n>`              |   `100` | Maximum size of one referenced media file.                                                          |
| `--single-page`                   |     off | Stops after one selected page; use a GitHub blob URL to select an exact repository file.            |
| `--keep-stale`                    |     off | Disables stale-file deletion for this archive while retaining ownership metadata.                   |
| `--verbose`                       |     off | Prints probes, requests, and skipped media.                                                         |
| `--provider <provider>`           |  `auto` | Selects `auto`, `website`, or `github`.                                                             |
| `--include <path>`                |    none | Adds a GitHub path to the selection; repeat the flag for multiple paths.                            |

### Update options

Exactly one of `--local`, `--global`, or `--output` is required:

| Option                     | Default | Description                                                |
| -------------------------- | ------: | ---------------------------------------------------------- |
| `--local, -l`              |     off | Refresh every configured archive beneath `./.docs`.        |
| `--global, -g`             |     off | Refresh every configured archive beneath `~/.docsdown`.    |
| `--output, -o <directory>` |    none | Custom directory searched recursively for `docsdown.json`. |

### Resume options

| Option                     | Default | Description                                            |
| -------------------------- | ------: | ------------------------------------------------------ |
| `--output, -o <directory>` |    none | Exact directory of the archive to continue (required). |

### List options

With no scope flags, `docsdown list` inspects both `./.docs` and `~/.docsdown`:

| Option                     | Default | Description                                                   |
| -------------------------- | ------: | ------------------------------------------------------------- |
| `--local, -l`              |     off | Include archives beneath `./.docs`.                           |
| `--global, -g`             |     off | Include archives beneath `~/.docsdown`.                       |
| `--output, -o <directory>` |    none | Inspect a custom directory instead of `--local` / `--global`. |
| `--json`                   |     off | Print machine-readable JSON for agents and scripts.           |

The Effect CLI runtime also supplies `--help`, `--version`, shell completions, log-level selection, and interactive wizard mode. Run `docsdown --help` or `docsdown update --help` for generated help.

## Scope and limitations

- Website crawling stays on the starting origin and within the starting path subtree. Referenced media may come from external origins.
- Root and selected-scope LLM indexes may be preserved from outside that subtree, but only their in-scope page references are crawled.
- JavaScript-rendered content that is absent from the server response is not rendered in a browser.
- Images and videos are downloaded only when referenced by selected Markdown or converted content.
- GitHub branch names containing `/` are ambiguous in browser tree URLs. Prefer a commit SHA, a tag without slashes, or a raw-content URL.
- GitHub recursive tree responses are limited by GitHub to 100,000 entries and 7 MB. A truncated response creates a partial manifest and never triggers cleanup.
- Cross-scope links remain remote when their target page is not part of the archive.
- Sites may block or rate-limit automated requests. Each request times out after 30 seconds. Timeouts, network errors, and HTTP 408, 429, 502, 503, and 504 responses share a budget of three retries per page. Rate limits are waited out as described in [Rate limits and resuming](#rate-limits-and-resuming). Respect the site's terms and robots policy.
- `docsdown` is currently pre-1.0.

## Security

Remote documentation is treated as untrusted input: page URLs, repository paths, media references, and manifest records cannot write outside the resolved archive destination (`--local`, `--global`, or `--output`). See [docs/internals.md](docs/internals.md#filesystem-safety) for the full filesystem boundary.

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, quality checks, and the release workflow.

## License

[MIT](LICENSE)
