# Contributing

Thanks for helping improve docsdown.

## Setup

Use Node.js 24.11+ or 26+ and the pnpm version declared in `package.json` (`devEngines`).

```bash
pnpm install
pnpm check
pnpm test
```

`pnpm check` formats, lints and type-checks through `effect-tsgo`, which adds Effect's type-aware rules to `vp check`. The lint preset is [`@yieldkit/oxlint-config`](https://github.com/yieldkit/oxlint-config). Run the CLI from source with `pnpm dev <url> --output <directory>`.

## Layout

- `src/cli.ts`: the `docsdown` command, its flags and the production layers. It is the only entrypoint.
- `src/<module>.ts`: one concern per file, with `<module>.test.ts` next to it.
- `docs/internals.md`: the manifest format, cleanup rules and filesystem guarantees.
- `skills/use-local-docs/`: the agent skill described in the README. It is not part of the npm package.

## Changing archive behaviour

`docs/internals.md` is the contract for what docsdown writes and removes. Remote documentation, repository paths, links and manifest records are untrusted: every change that writes, moves or deletes files needs a test that keeps the output inside the resolved archive or collection boundary (`--local`, `--global`, or `--output`). Keep network tests deterministic with a local server or explicit fixtures instead of a public website, and keep test coverage at 100% (`pnpm test:coverage`).

## Before opening a pull request

```bash
pnpm check
pnpm test:coverage
pnpm pack --out /tmp/docsdown.tgz
pnpm test:package /tmp/docsdown.tgz
```

`test:package` installs the packed tarball into a temporary project, runs the installed `docsdown` bin with `--version` and `--help`, archives a page from a local server using both `--output` and `--local`, and verifies `docsdown list --local --json`.

## Commits and releases

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `build`, `ci`, `chore`).

To release, bump `version` in `package.json` on `main`, wait for CI to pass, then publish a GitHub release tagged `v<version>`. The publish workflow checks the tag matches `package.json` and CI passed for that commit, then publishes to npm with trusted publishing and provenance.
