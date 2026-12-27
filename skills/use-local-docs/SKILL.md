---
name: use-local-docs
description: Use locally or globally downloaded docsdown documentation for library-dependent development, debugging, configuration, tests, and code reviews. Applies when a project has archives in .docs, ~/.docsdown, docs/libraries, or another directory with docsdown.json files.
---

# Use local docs

Use locally or globally downloaded library documentation as a working reference when developing in a project with docsdown archives. Read the matching pages before relying on remembered APIs, configuration, or integration patterns.

## Find the archives

Start by listing installed archives across the project-local `.docs` directory and the user-global `~/.docsdown` directory:

```sh
docsdown list --json
```

Each entry reports `name`, `scope` (`local`, `global`, or `custom`), `path`, `contentPath`, `source`, `provider`, `lastSyncedAt`, `status`, `pagesDownloaded`, `truncated`, and `failures`. Pass `--output <directory>` if the project stores archives in a custom folder (for example `docs/libraries`).

When `docsdown` is not on `PATH` or archives live in a custom location, fall back to the project's documented directory or discover `docsdown.json` and legacy `.docsdown.json` files directly across the project tree (including hidden directories such as `.docs`) and `~/.docsdown` when it exists:

```sh
if [ -d "$HOME/.docsdown" ]; then
  rg --files --hidden --no-ignore \
    -g 'docsdown.json' -g '.docsdown.json' \
    -g '!**/node_modules/**' -g '!**/.git/**' \
    . "$HOME/.docsdown"
else
  rg --files --hidden --no-ignore \
    -g 'docsdown.json' -g '.docsdown.json' \
    -g '!**/node_modules/**' -g '!**/.git/**' \
    .
fi
```

Ignore any match inside an archive's generated `content/` or `media/` directory — including in-progress archives that currently contain `.docsdown.lock` before `docsdown.json` is written (keep top-level archives even if an archive itself is named `content` or `media`, such as `.docs/content/docsdown.json`).

The directory containing a top-level `docsdown.json` (or legacy `.docsdown.json`, outside any archive's `content/` or `media/` directory) is an archive root. Its configuration identifies the original source and download scope; `manifest.json` indexes downloaded pages, file paths, timestamps, and failures. Website archives and GitHub archives have different layouts, so use the manifest to locate pages when filenames are unclear.

Choose the archive that matches the project's dependency and runtime. Check installed versions in package manifests and lockfiles against the documentation's version or scope. A download timestamp identifies a snapshot, not the installed library version; a source containing `latest` can change between refreshes.

## Read the relevant pages

Search the selected archive for the API symbol, error, or concept involved in the task:

```sh
rg -n --glob '*.md' --glob '*.mdx' 'symbol|concept' path/to/archive
```

Read matching pages and the linked guides needed to understand the API's constraints and examples. Include supplemental archives in the search when present. Keep the lookup focused on the libraries involved in the change.

Before concluding that documentation or an API is absent, check the archive's scope, `truncated`, and `failures` in its manifest. An archive of one product's URL subtree can exclude related products. A partial archive can still contain useful reference pages. When `rateLimit.resumable` is true, `docsdown resume --output <archive path>` downloads the missing pages; suggest it instead of a full update. Follow archive notes to recovered copies when filename collisions or download gaps are documented, and check page provenance and titles to distinguish similarly named functions and types.

## Use the documentation during development

Use the reference to choose supported APIs and adapt examples to the project's installed versions, runtime, and existing conventions. Validate the resulting implementation with the project's appropriate checks.

When the archive is missing, incompatible, ambiguous, or too old for the question, verify the relevant official source through the project's documentation lookup workflow. Page frontmatter and manifests retain the original URLs for that purpose.

When an explanation benefits from evidence, cite the specific local page and its original source URL. State material coverage or version uncertainty. Refresh or extend archives when documentation maintenance is within the task's scope.
