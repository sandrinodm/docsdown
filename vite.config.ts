import { fmtConfig } from '@yieldkit/oxlint-config';
import oxlintConfig from '@yieldkit/oxlint-config/effect';
import { defineConfig } from 'vite-plus';

/**
 * Paths neither the formatter nor the linter touches: build output, packed tarballs, coverage,
 * archives downloaded while trying the CLI out and the HTML conversion prototype.
 */
const ignoredPatterns = [
  'coverage/**',
  '*.tgz',
  'pnpm-lock.yaml',
  '.docs/**',
  'downloaded-docs/**',
  'src/html-to-markdown-PROTOTYPE.html',
];

export default defineConfig({
  pack: {
    entry: ['src/cli.ts'],
    platform: 'node',
    format: ['esm'],
    dts: false,
    fixedExtension: false,
    sourcemap: true,
  },
  staged: {
    '*': 'effect-tsgo vp check --fix',
  },
  fmt: {
    ...fmtConfig,
    ignorePatterns: [...fmtConfig.ignorePatterns, ...ignoredPatterns],
  },
  lint: {
    ...oxlintConfig,
    ignorePatterns: [...oxlintConfig.ignorePatterns, ...ignoredPatterns],
    rules: {
      ...oxlintConfig.rules,
      // `FileSystem`, `HttpClient`, `NodeServices` and `NodeHttpClient` live in Effect's unstable
      // modules; docsdown builds on them by design, and pins `effect` and `@effect/platform-node`
      // to `4.1.7` in `pnpm-workspace.yaml`.
      'effecttsgo/unstable-api-usage': 'off',
    },
    overrides: [
      ...oxlintConfig.overrides,
      {
        // Tests and fixtures run effects directly.
        files: ['src/**/*.test.ts', 'src/**/*.fixture.ts'],
        rules: {
          'slop/no-effect-run-outside-entry': 'off',
        },
      },
      {
        // The CLI entrypoint is where the program runs: it provides the production layers and
        // hands the command to `NodeRuntime.runMain`. It is `cli.ts` rather than `main.ts` because
        // the published `bin` is `dist/cli.js`.
        files: ['src/cli.ts'],
        rules: {
          'slop/no-effect-run-outside-entry': 'off',
        },
      },
      {
        // The one place docsdown parses JSON text: a Schema getter that turns a syntax error into a
        // typed issue carrying the parser's message, which names the position of the error.
        // `SchemaGetter.parseJson` does the same with `JSON.parse` but drops that message. The
        // value comes back as `unknown` and is decoded right away with the config or manifest
        // schema.
        files: ['src/json-text.ts'],
        rules: {
          'slop/no-raw-json-parse': 'off',
          'effecttsgo/global-json-in-effect': 'off',
          'quality/no-unknown-returns': 'off',
        },
      },
      {
        files: ['scripts/**/*.mjs'],
        rules: {
          'no-console': 'off',
          // Plain Node scripts without Effect: JSON comes from files this repository controls.
          'slop/no-raw-json-parse': 'off',
        },
      },
    ],
  },
  test: {
    include: ['src/**/*.test.ts'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.fixture.ts', 'src/cli.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
  run: {
    cache: { scripts: false, tasks: true },
  },
});
