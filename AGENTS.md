# docsdown

docsdown is a Node.js CLI that archives a documentation website subtree or GitHub repository scope as local Markdown and media. The website provider prefers native Markdown responses and falls back to HTML conversion; the GitHub provider mirrors repository Markdown and referenced assets. Both rewrite links and write `manifest.json` as the archive index.

## Validation

Run `pnpm check` and `pnpm test:coverage` (coverage must stay at 100%) before committing. When package contents, metadata or CLI output change, also run `pnpm pack --out /tmp/docsdown.tgz && pnpm test:package /tmp/docsdown.tgz`.

Vite+ (`vp`) owns formatting, linting, tests and builds; `pnpm check` runs it through `effect-tsgo` with the [`@yieldkit/oxlint-config`](https://github.com/yieldkit/oxlint-config) Effect preset, configured in `vite.config.ts`. Fix lint findings in the code; add a per-file override only when a rule does not fit, with a comment explaining why. Do not introduce Biome, ESLint, Prettier or standalone tool configuration alongside it.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>[optional scope]: <description>
```

Keep the description concise and imperative.
