import * as path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { LocalizationPolicy } from './markdown.ts';

import { localizeDocument } from './markdown.ts';

const websitePolicy = (
  pageFile: LocalizationPolicy['pageFile'] = () => undefined,
  mediaFile: LocalizationPolicy['mediaFile'] = () => undefined,
): LocalizationPolicy => ({ pageFile, mediaFile });

const localizeHtml = (source: string, url = new URL('https://example.com/docs/page')) =>
  localizeDocument(
    {
      format: 'html',
      source,
      url,
      file: '/tmp/page.md',
    },
    websitePolicy(),
  );

describe('Document localization', () => {
  it('converts and localizes a website HTML document through one public seam', () => {
    const root = path.resolve('/tmp/site');
    const result = localizeDocument(
      {
        format: 'html',
        source:
          '<main><h1>Install</h1><p><a href="./next#step">Next</a></p><img src="/logo.svg"></main>',
        url: new URL('https://example.com/docs/install'),
        file: path.join(root, 'docs', 'install.md'),
      },
      {
        pageFile: (url) =>
          url.pathname.startsWith('/docs/')
            ? path.join(root, 'docs', `${path.basename(url.pathname)}.md`)
            : undefined,
        mediaFile: (url) => path.join(root, 'media', url.host, url.pathname),
      },
    );
    expect(result).toEqual({
      markdown: '# Install\n\n[Next](./next.md#step)\n\n![](../media/example.com/logo.svg)\n',
      title: 'Install',
      links: [new URL('https://example.com/docs/next#step')],
      media: [new URL('https://example.com/logo.svg')],
    });
  });

  it('localizes GitHub MDX while preserving frontmatter, JSX, fragments, and fenced examples', () => {
    const root = path.resolve('/tmp/repository');
    const pageUrl = new URL('https://raw.githubusercontent.com/acme/tool/main/docs/api.mdx');
    const result = localizeDocument(
      {
        format: 'mdx',
        source: `---
title: API
---
# API \`Reference\`

<Component mode={"compact"} />

[Guide](./guide.md#usage)
![Diagram](./diagram.png)

\`\`\`md
[Example](./not-local.md)
\`\`\`
`,
        url: pageUrl,
        file: path.join(root, 'docs', 'api.mdx'),
      },
      {
        pageFile: (url) =>
          url.pathname.endsWith('/docs/guide.md') ? path.join(root, 'docs', 'guide.md') : undefined,
        mediaFile: (url) =>
          path.join(root, 'media', 'repository', url.pathname.split('/').slice(4).join('/')),
      },
    );
    expect(result).toEqual({
      markdown: `---
title: API
---

# API \`Reference\`

<Component mode={"compact"} />

[Guide](./guide.md#usage)
![Diagram](../media/repository/docs/diagram.png)

\`\`\`md
[Example](./not-local.md)
\`\`\`
`,
      title: 'API',
      links: [new URL('https://raw.githubusercontent.com/acme/tool/main/docs/guide.md#usage')],
      media: [new URL('https://raw.githubusercontent.com/acme/tool/main/docs/diagram.png')],
    });
  });

  it('prefers Markdown frontmatter titles and removes heading anchor annotations as a fallback', () => {
    const withFrontmatter = localizeDocument(
      {
        format: 'markdown',
        source: '---\ntitle: "Quick Start"\n---\n\n## Creating components {/*components*/}\n',
        url: new URL('https://react.dev/learn.md'),
        file: '/tmp/learn.md',
      },
      websitePolicy(),
    );
    const withAnchor = localizeDocument(
      {
        format: 'markdown',
        source: '# Plugin API {#plugin-api}\n',
        url: new URL('https://example.com/plugin.md'),
        file: '/tmp/plugin.md',
      },
      websitePolicy(),
    );
    const withSingleQuotes = localizeDocument(
      {
        format: 'markdown',
        source: "---\ntitle: 'Maintainer''s Guide'\n---\n",
        url: new URL('https://example.com/maintainers.md'),
        file: '/tmp/maintainers.md',
      },
      websitePolicy(),
    );
    const withMalformedDoubleQuotes = localizeDocument(
      {
        format: 'markdown',
        source: '---\ntitle: "Invalid \\q escape"\n---\n',
        url: new URL('https://example.com/invalid.md'),
        file: '/tmp/invalid.md',
      },
      websitePolicy(),
    );
    const withGenericFrontmatter = localizeDocument(
      {
        format: 'markdown',
        source: '---\ntitle: index\n---\n\n# Vercel Documentation\n',
        url: new URL('https://vercel.com/docs.md'),
        file: '/tmp/vercel.md',
      },
      websitePolicy(),
    );
    const withGenericFrontmatterOnly = localizeDocument(
      {
        format: 'markdown',
        source: '---\ntitle: index\n---\n',
        url: new URL('https://example.com/index.md'),
        file: '/tmp/index.md',
      },
      websitePolicy(),
    );

    expect(withFrontmatter.title).toBe('Quick Start');
    expect(withAnchor.title).toBe('Plugin API');
    expect(withSingleQuotes.title).toBe("Maintainer's Guide");
    expect(withMalformedDoubleQuotes.title).toBe(String.raw`Invalid \q escape`);
    expect(withGenericFrontmatter.title).toBe('Vercel Documentation');
    expect(withGenericFrontmatterOnly.title).toBe('index');
  });

  it('normalizes backtick-wrapped media destinations emitted by documentation hosts', () => {
    const root = path.resolve('/tmp/vercel');
    const result = localizeDocument(
      {
        format: 'markdown',
        source: '![Repositories](`/docs-assets/repositories.png`)\n',
        url: new URL('https://vercel.com/docs/git.md'),
        file: path.join(root, 'docs', 'git.md'),
      },
      websitePolicy(
        () => undefined,
        (url) => path.join(root, 'media', url.hostname, url.pathname),
      ),
    );
    expect(result.markdown).toBe(
      '![Repositories](../media/vercel.com/docs-assets/repositories.png)\n',
    );
    expect(result.media).toEqual([new URL('https://vercel.com/docs-assets/repositories.png')]);
  });

  it('normalizes documentation section queries and per-page llms reference bases', () => {
    const root = path.resolve('/tmp/docs');
    const section = localizeDocument(
      {
        format: 'markdown',
        source: '[Strings](https://zod.dev/api?id=strings)\n',
        url: new URL('https://zod.dev/'),
        file: path.join(root, 'index.md'),
      },
      websitePolicy(() => path.join(root, 'api.md')),
    );
    const llms = localizeDocument(
      {
        format: 'markdown',
        source: '[Bindable](./$bindable)\n',
        url: new URL('https://svelte.dev/docs/svelte/$props/llms.txt'),
        file: path.join(root, 'docs', 'svelte', '$props', 'llms.txt.md'),
      },
      websitePolicy(() => path.join(root, 'docs', 'svelte', '$bindable.md')),
    );
    const directoryMarkdown = localizeDocument(
      {
        format: 'markdown',
        source: '[Server](/docs/latest/Reference/Server/.md)\n',
        url: new URL('https://fastify.dev/docs/latest.md'),
        file: path.join(root, 'fastify.md'),
      },
      websitePolicy(() => path.join(root, 'Reference', 'Server', 'index.md')),
    );
    const rootLlms = localizeDocument(
      {
        format: 'markdown',
        source: '[Home](./)\n',
        url: new URL('https://example.com/llms.txt'),
        file: path.join(root, 'llms.txt.md'),
      },
      websitePolicy(() => path.join(root, 'index.md')),
    );
    const emptySection = localizeDocument(
      {
        format: 'markdown',
        source: '[API](https://zod.dev/api?id=)\n',
        url: new URL('https://zod.dev/'),
        file: path.join(root, 'index.md'),
      },
      websitePolicy(() => path.join(root, 'api.md')),
    );

    expect(section.markdown).toBe('[Strings](./api.md#strings)\n');
    expect(section.links).toEqual([new URL('https://zod.dev/api#strings')]);
    expect(llms.markdown).toBe('[Bindable](../$bindable.md)\n');
    expect(llms.links).toEqual([new URL('https://svelte.dev/docs/svelte/$bindable')]);
    expect(directoryMarkdown.links).toEqual([
      new URL('https://fastify.dev/docs/latest/Reference/Server/'),
    ]);
    expect(rootLlms.links).toEqual([new URL('https://example.com/')]);
    expect(emptySection.links).toEqual([new URL('https://zod.dev/api?id=')]);
  });
});

describe('HTML conversion', () => {
  it('selects main content, removes navigation, and preserves media', () => {
    const result = localizeHtml(
      `
      <html><head><title>Fallback title</title></head><body>
        <nav>Skip me</nav>
        <main><header><h1>Install</h1></header><p>Read the guide.</p>
          <a href="https://example.com/source"><i class="icon"></i>Source</a>
          <img data-src="/images/setup.png">
          <video><source src="/video/demo.mp4"></video>
          <table><thead><tr><th>Option</th><th>Value</th></tr></thead>
            <tbody><tr><td><code>mode</code></td><td><del>legacy</del></td></tr></tbody></table>
        </main>
      </body></html>
    `,
      new URL('https://example.com/docs/install'),
    );
    expect(result.title).toBe('Install');
    expect(result.markdown).toContain('# Install');
    expect(result.markdown).not.toContain('Skip me');
    expect(result.markdown).toContain('[Source](https://example.com/source)');
    expect(result.markdown).toContain('https://example.com/images/setup.png');
    expect(result.markdown).toContain('https://example.com/video/demo.mp4');
    expect(result.markdown).toContain('| Option | Value');
    expect(result.markdown).toContain('| `mode` | ~~legacy~~ |');
  });

  it('falls back to body content and ignores malformed or non-HTTP resources', () => {
    const result = localizeHtml(
      `
      <html><head><title>Body fallback</title></head><body>
        <article></article>
        <p><a href="mailto:team@example.com">Email</a></p>
        <p><a href="http://[invalid">Broken</a></p>
        <img srcset="/images/first.webp 1x, /images/second.webp 2x">
        <img src="data:image/png;base64,AAAA">
        <img>
        <video poster="/poster.jpg" srcset="/video/demo.webm 1x"></video>
        <video poster=""></video>
        <i></i>
      </body></html>
    `,
      new URL('https://example.com/docs/page'),
    );
    expect(result.title).toBe('Body fallback');
    expect(result.markdown).toContain('[Email](mailto:team@example.com)');
    expect(result.markdown).toContain(String.raw`[Broken](http://\[invalid)`);
    expect(result.markdown).toContain('https://example.com/images/first.webp');
    expect(result.markdown).toContain('data:image/png;base64,AAAA');
    expect(result.markdown).toContain('https://example.com/poster.jpg');
    expect(result.markdown).toContain('https://example.com/video/demo.webm');
  });

  it('uses the full HTML fragment when no preferred container or title exists', () => {
    const result = localizeHtml(
      '<section><p>Loose documentation.</p></section>',
      new URL('https://example.com/docs'),
    );
    expect(result.title).toBeUndefined();
    expect(result.markdown).toContain('Loose documentation.');
  });

  it('selects a preferred container that has no title', () => {
    const result = localizeHtml(
      '<main><p>Untitled documentation.</p></main>',
      new URL('https://example.com/docs'),
    );
    expect(result.title).toBeUndefined();
    expect(result.markdown).toBe('Untitled documentation.\n');
  });
});

describe('Markdown rewriting', () => {
  it('rewrites page and media URLs but leaves code examples alone', () => {
    const root = path.resolve('/tmp/site');
    const pageFile = path.join(root, 'docs', 'intro.md');
    const result = localizeDocument(
      {
        format: 'markdown',
        source: `
# Intro

[Install](./install#requirements)
![Logo](/images/logo.svg)

\`\`\`md
[Example](./do-not-rewrite)
\`\`\`
`,
        url: new URL('https://example.com/docs/intro'),
        file: pageFile,
      },
      websitePolicy(
        (url) =>
          url.pathname.startsWith('/docs/') ? path.join(root, `${url.pathname}.md`) : undefined,
        (url) => path.join(root, 'media', url.host, url.pathname),
      ),
    );
    expect(result.markdown).toContain('[Install](./install.md#requirements)');
    expect(result.markdown).toContain('![Logo](../media/example.com/images/logo.svg)');
    expect(result.markdown).toContain('[Example](./do-not-rewrite)');
    expect(result.links.map((url) => url.href)).toContain(
      'https://example.com/docs/install#requirements',
    );
    expect(result.media.map((url) => url.href)).toContain('https://example.com/images/logo.svg');
  });

  it('rewrites definitions, media links, and embedded HTML while deduplicating discoveries', () => {
    const root = path.resolve('/tmp/site');
    const pageFile = path.join(root, 'docs', 'advanced.md');
    const policy = websitePolicy(
      (url) => (url.pathname === '/docs/local' ? path.join(root, 'docs', 'local.md') : undefined),
      (url) =>
        url.pathname.includes('unmapped')
          ? undefined
          : path.join(root, 'media', url.host, url.pathname),
    );
    const result = localizeDocument(
      {
        format: 'markdown',
        source: `
# Advanced \`API\`

[Local][local]
[Local again](/docs/local)
[External](https://other.example/docs)
[Email](mailto:team@example.com)
[FTP](ftp://example.com/archive)
[Video](/media/demo.mp4)
![Unmapped](/media/unmapped.png)
![Ignored](mailto:image@example.com)
![Duplicate](/media/demo.png)
![Duplicate again](/media/demo.png)

[local]: /docs/local#part

<a href="/docs/local#html">HTML local</a>
<a href="https://other.example/raw">HTML external</a>
<a href="javascript:alert(1)">Ignored</a>
<img data-lazy-src="/media/lazy.png">
<img srcset="/media/srcset.png 1x, /media/large.png 2x">
<img src="/media/unmapped-raw.png">
<img src="mailto:nobody@example.com">
<video poster="/media/poster.png"><source src="/media/demo.mp4"></video>
<video poster="/media/unmapped-poster.png"></video>
<video poster="mailto:nobody@example.com"></video>
`,
        url: new URL('https://example.com/docs/advanced'),
        file: pageFile,
      },
      policy,
    );
    expect(result.title).toBe('Advanced API');
    expect(result.markdown).toContain('[Local][local]');
    expect(result.markdown).toContain('[local]: ./local.md#part');
    expect(result.markdown).toContain('[Video](../media/example.com/media/demo.mp4)');
    expect(result.markdown).toContain('![Unmapped](/media/unmapped.png)');
    expect(result.markdown).toContain('href="./local.md#html"');
    expect(result.links.filter((url) => url.pathname === '/docs/local')).toHaveLength(3);
    expect(result.media.filter((url) => url.pathname === '/media/demo.png')).toHaveLength(1);
    expect(result.media.map((url) => url.pathname)).toEqual(
      expect.arrayContaining([
        '/media/demo.mp4',
        '/media/unmapped.png',
        '/media/lazy.png',
        '/media/srcset.png',
        '/media/poster.png',
      ]),
    );
  });

  it('returns no title or resources for Markdown without headings or links', () => {
    const result = localizeDocument(
      {
        format: 'markdown',
        source: 'Plain text only.\n',
        url: new URL('https://example.com/docs/plain'),
        file: '/tmp/plain.md',
      },
      websitePolicy(),
    );
    expect(result).toMatchObject({ title: undefined, links: [], media: [] });
  });

  it('does not derive a title from a heading containing only an image', () => {
    const result = localizeDocument(
      {
        format: 'markdown',
        source: '# ![Logo](mailto:logo@example.com)\n',
        url: new URL('https://example.com/docs/plain'),
        file: '/tmp/plain.md',
      },
      websitePolicy(),
    );
    expect(result.title).toBeUndefined();
    expect(result.media).toEqual([]);
  });
});
