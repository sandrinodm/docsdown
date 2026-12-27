import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

/**
 * How long `npm install` of the tarball may take: it downloads every dependency on a cold cache.
 */
const INSTALL_TIMEOUT_MS = 300_000;

/**
 * How long one run of the installed `docsdown` bin may take.
 */
const COMMAND_TIMEOUT_MS = 120_000;

/**
 * TypeScript sources, which must not ship: the bin runs the built JavaScript from `node_modules`,
 * where Node does not strip types.
 */
const TYPESCRIPT_SOURCE_PATTERN = /\.(ts|tsx|mts|cts)$/;

/**
 * The Markdown page the local documentation server returns for the offline archive run.
 */
const SMOKE_PAGE = '# Smoke documentation\n\nArchived from the installed package.\n';

/**
 * Runs a command without blocking the event loop, so the local server below can answer the CLI.
 */
const run = promisify(execFile);

/**
 * The repository the tarball was packed from.
 */
const root = resolve(import.meta.dirname, '..');

/**
 * The tarball supplied by CI or a local `pnpm pack` command.
 */
const tarball = process.argv[2];
assert.ok(tarball, 'Usage: pnpm test:package /absolute/path/to/docsdown.tgz');

/**
 * The manifest of the checkout, which the packed tarball must match.
 */
const sourceManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/**
 * An isolated consumer project outside the checkout and its development dependencies, removed when
 * the script exits.
 */
const consumer = mkdtempSync(join(tmpdir(), 'docsdown-package-'));
process.on('exit', () => rmSync(consumer, { recursive: true, force: true }));

writeFileSync(
  join(consumer, 'package.json'),
  JSON.stringify({ name: 'consumer', private: true, type: 'module' }, null, 2),
);

// Dependencies resolve outside the lockfile here, so install scripts stay off. On Windows `npm` is
// a `.cmd` shim, which Node only spawns through a shell.
execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', resolve(tarball)], {
  cwd: consumer,
  stdio: 'inherit',
  timeout: INSTALL_TIMEOUT_MS,
  shell: process.platform === 'win32',
});

/**
 * Where npm installed the package under test inside the consumer.
 */
const installed = join(consumer, 'node_modules', sourceManifest.name);

/**
 * The manifest npm installed from the tarball.
 */
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
assert.equal(manifest.version, sourceManifest.version);
assert.deepEqual(manifest.bin, { docsdown: 'dist/cli.js' });

for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
  for (const version of Object.values(manifest[section] ?? {})) {
    assert.ok(
      !version.startsWith('catalog:') && !version.startsWith('workspace:'),
      'pnpm must resolve catalog and workspace versions before publishing',
    );
  }
}

/**
 * Every path inside the installed package.
 */
const shipped = readdirSync(installed, { recursive: true }).map(String);

/**
 * Shipped TypeScript sources, which must be empty.
 */
const sources = shipped.filter((name) => TYPESCRIPT_SOURCE_PATTERN.test(name));
assert.deepEqual(sources, [], 'The package must not ship TypeScript sources');
assert.ok(!shipped.some((name) => name.includes('.test.')), 'The package must not ship tests');
assert.ok(
  readFileSync(join(installed, manifest.bin.docsdown), 'utf8').startsWith('#!/usr/bin/env node\n'),
  'The bin must start with a Node shebang',
);

/**
 * Runs the installed `docsdown` bin with `args`. On POSIX this is the command npm linked into
 * `node_modules/.bin`, which is what a user runs; on Windows that link is a `.cmd` shim Node only
 * spawns through a shell, so the bin's file runs on the current Node instead.
 */
const runBin = (args) =>
  process.platform === 'win32'
    ? run(process.execPath, [join(installed, manifest.bin.docsdown), ...args], options)
    : run(join(consumer, 'node_modules', '.bin', 'docsdown'), args, options);

/**
 * Process options shared by every run of the bin.
 */
const options = {
  /**
   * Run inside the consumer project, so nothing resolves from the checkout.
   */
  cwd: consumer,

  /**
   * An unauthenticated run: a token from the CI environment must not reach the CLI. Rate-limit
   * state stays inside the consumer project.
   */
  env: { ...process.env, XDG_CACHE_HOME: join(consumer, 'cache'), GITHUB_TOKEN: '' },

  /**
   * Fail instead of hanging on a stuck process.
   */
  timeout: COMMAND_TIMEOUT_MS,
};

/**
 * The output of `docsdown --version`, which must name the packed version.
 */
const version = await runBin(['--version']);
assert.ok(
  version.stdout.includes(manifest.version),
  `--version printed ${JSON.stringify(version.stdout)}`,
);

/**
 * The output of `docsdown --help`, which must describe the command and its subcommand.
 */
const help = await runBin(['--help']);
assert.ok(help.stdout.includes('docsdown'), 'The help names the command');
assert.ok(help.stdout.includes('update'), 'The help lists the update subcommand');
assert.ok(help.stdout.includes('resume'), 'The help lists the resume subcommand');
assert.ok(help.stdout.includes('list'), 'The help lists the list subcommand');
assert.match(help.stdout, /--concurrency.*default: 2/u, 'The help shows option defaults');

/**
 * A documentation site on the loopback interface that serves one Markdown page, so the archive run
 * needs no network access.
 */
const server = createServer((request, response) => {
  if (request.url === '/docs.md') {
    response.writeHead(200, { 'content-type': 'text/markdown' });
    response.end(SMOKE_PAGE);
    return;
  }

  response.writeHead(404).end('missing');
});
await new Promise((resolveListen) => {
  server.listen(0, '127.0.0.1', resolveListen);
});

/**
 * Where the offline run writes its archive.
 */
const archive = join(consumer, 'archive');

try {
  const { port } = server.address();
  const sourceUrl = `http://127.0.0.1:${port}/docs`;
  const download = await runBin([sourceUrl, '--output', archive, '--single-page']);
  assert.ok(download.stdout.includes('Saved 1 page(s)'), download.stdout);

  const localDownload = await runBin([sourceUrl, '--local', '--name', 'smoke', '--single-page']);
  assert.ok(localDownload.stdout.includes('Saved 1 page(s)'), localDownload.stdout);

  const listed = await runBin(['list', '--local', '--json']);
  const listing = JSON.parse(listed.stdout);
  assert.equal(listing.archives.length, 1);
  assert.equal(listing.archives[0].name, 'smoke');
  assert.equal(listing.archives[0].scope, 'local');
  assert.equal(listing.archives[0].status, 'success');
} finally {
  server.closeAllConnections();
  server.close();
}

/**
 * The archive's run report, which lists every file the CLI wrote.
 */
const archiveManifest = JSON.parse(readFileSync(join(archive, 'manifest.json'), 'utf8'));
assert.equal(archiveManifest.pagesDownloaded, 1);

/**
 * The archived page, found through the manifest rather than a hard-coded layout.
 */
const page = archiveManifest.files.find((file) => file.kind === 'page');
assert.ok(page, 'The manifest lists the archived page');
/**
 * The archived Markdown: frontmatter that records the download, then the page as served.
 */
const archivedPage = readFileSync(join(archive, page.path), 'utf8');
assert.ok(archivedPage.endsWith(`---\n${SMOKE_PAGE}`), archivedPage);
assert.ok(archivedPage.includes('title: "Smoke documentation"\n'), archivedPage);
assert.ok(
  readdirSync(archive).includes('docsdown.json'),
  'The run writes its archive configuration',
);

console.log(`Package smoke test passed for ${manifest.name}@${manifest.version}.`);
