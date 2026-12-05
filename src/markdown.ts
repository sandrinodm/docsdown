import type { CheerioAPI } from 'cheerio';
import type { Root } from 'mdast';

import { load } from 'cheerio';
import { Option, Schema } from 'effect';
import rehypeParse from 'rehype-parse';
import rehypeRemark from 'rehype-remark';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';

import { omitUndefined } from './omit-undefined.ts';
import { isMediaUrl, markdownRelativePath } from './paths.ts';

/**
 * Normalized Markdown plus the resources discovered while parsing it.
 */
export interface MarkdownDocument {
  /**
   * Serialized Markdown with rewritten local links and a final newline.
   */
  readonly markdown: string;

  /**
   * Frontmatter title or first Markdown heading, when the document supplies one.
   */
  readonly title: string | undefined;

  /**
   * Unique HTTP(S) page links resolved against the source page.
   */
  readonly links: ReadonlyArray<URL>;

  /**
   * Unique HTTP(S) image and video resources referenced by the document.
   */
  readonly media: ReadonlyArray<URL>;
}

/**
 * One source document and its archive destination.
 */
export interface LocalDocumentInput {
  /**
   * Syntax supplied by the source provider.
   */
  readonly format: 'html' | 'markdown' | 'mdx';

  /**
   * Unmodified source text.
   */
  readonly source: string;

  /**
   * Canonical source URL used to resolve relative references.
   */
  readonly url: URL;

  /**
   * Absolute destination of the localized Markdown file.
   */
  readonly file: string;
}

/**
 * Provider-owned archive mapping consumed by document localization.
 */
export interface LocalizationPolicy {
  /**
   * Resolves an in-scope page URL to its local destination, or rejects it as out of scope.
   */
  readonly pageFile: (url: URL) => string | undefined;

  /**
   * Resolves a downloadable media URL to its local destination.
   */
  readonly mediaFile: (url: URL) => string | undefined;
}

/**
 * Archive-specific resolvers used while localizing one Markdown document.
 */
interface RewriteContext {
  /**
   * Whether the source uses MDX syntax that must preserve JSX and expressions.
   */
  readonly mdx?: boolean;

  /**
   * Canonical source URL used to resolve relative references.
   */
  readonly pageUrl: URL;

  /**
   * Absolute destination of the page currently being rewritten.
   */
  readonly pageFile: string;

  /**
   * Resolves an in-scope page URL to its local destination, or rejects it as out of scope.
   */
  readonly resolvePageFile: (url: URL) => string | undefined;

  /**
   * Resolves a downloadable media URL to its local destination.
   */
  readonly resolveMediaFile: (url: URL) => string | undefined;

  /**
   * Distinguishes direct media links from crawlable page links.
   */
  readonly isMediaUrl: (url: URL) => boolean;

  /**
   * Produces a portable relative link from one archive file to another.
   */
  readonly relativePath: (from: string, to: string) => string;
}

/**
 * Serialization style shared by every pipeline so archived Markdown is formatted consistently.
 */
const stringifyOptions = {
  /**
   * Uses `-` for every unordered list item.
   */
  bullet: '-',

  /**
   * Always writes code blocks as fenced blocks rather than indented ones.
   */
  fences: true,

  /**
   * Indents list item content by one space after the marker.
   */
  listItemIndent: 'one',
} as const;

/**
 * GFM-aware parser and serializer shared by native Markdown inputs.
 */
const markdownProcessor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter)
  .use(remarkGfm)
  .use(remarkStringify, stringifyOptions);

/**
 * MDX-aware parser and serializer used only for `.mdx` repository sources.
 */
const mdxProcessor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter)
  .use(remarkMdx)
  .use(remarkGfm)
  .use(remarkStringify, stringifyOptions);

/**
 * HTML-to-Markdown pipeline used after the relevant documentation fragment has been extracted.
 */
const htmlProcessor = unified()
  .use(rehypeParse, { fragment: true })
  .use(rehypeRemark, { document: false })
  .use(remarkGfm)
  .use(remarkStringify, stringifyOptions);

/**
 * Resolves one reference against an already selected base URL and applies shared documentation URL
 * normalization.
 */
const resolveHttpReferenceAgainst = (value: string | undefined, base: URL): URL | undefined => {
  const destination = value?.startsWith('`') && value.endsWith('`') ? value.slice(1, -1) : value;
  if (!destination || /^(?:data|mailto|tel|javascript):/i.test(destination)) {
    return undefined;
  }

  try {
    const url = new URL(destination, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }

    // Some generators link a section index as `section/.md`; the page itself is `section/`.
    if (url.pathname.endsWith('/.md')) {
      url.pathname = url.pathname.slice(0, -'.md'.length);
    }

    // A lone `?id=heading` is an in-page anchor written as a query; treat it as `#heading`.
    if (url.searchParams.size === 1 && url.searchParams.has('id')) {
      const section = url.searchParams.get('id')?.trim();
      if (section) {
        url.search = '';
        url.hash = section;
      }
    }

    return url;
  } catch {
    return undefined;
  }
};

/**
 * Resolves a reference using standard URL document-relative semantics.
 *
 * This is the correct behavior for site indexes such as `/docs/llms.txt`, where `./guide` means
 * `/docs/guide`.
 */
export const resolveStandardHttpReference = (value: string, base: URL): URL | undefined =>
  resolveHttpReferenceAgainst(value, new URL(base));

/**
 * Resolves a reference to HTTP(S), including compatibility for documentation hosts that expose
 * per-page `llms.txt`.
 *
 * Returns `undefined` for a missing or empty reference, a non-HTTP(S) scheme or an invalid URL.
 */
export const resolveHttpReference = (value: string | undefined, base: URL): URL | undefined => {
  // Links inside a per-page `guide/llms.txt` are relative to the page `guide`, not to the index file.
  const referenceBase = new URL(base);
  if (referenceBase.pathname.endsWith('/llms.txt')) {
    referenceBase.pathname = referenceBase.pathname.slice(0, -'/llms.txt'.length) || '/';
  }

  return resolveHttpReferenceAgainst(value, referenceBase);
};

/**
 * Deduplicates URLs by absolute href while preserving discovery order.
 */
const uniqueUrls = (urls: Iterable<URL>): Array<URL> => {
  const seen = new Set<string>();
  const result: Array<URL> = [];
  for (const url of urls) {
    if (seen.has(url.href)) {
      continue;
    }

    seen.add(url.href);
    result.push(url);
  }

  return result;
};

/**
 * Removes documentation-generator annotations from a human-readable page title.
 */
const normalizeTitle = (value: string): string | undefined => {
  const title = value
    .replace(/\s*\{(?:#[^}]+|\/\*[^}]*\*\/|\/\/)\}\s*$/u, '')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  return title || undefined;
};

/**
 * Decodes a double-quoted YAML scalar, whose escapes match JSON's, into its string value.
 */
const decodeJsonString = Schema.decodeOption(Schema.fromJsonString(Schema.String));

/**
 * Reads a scalar `title` from leading YAML frontmatter without interpreting unrelated metadata.
 */
const frontmatterTitle = (source: string): string | undefined => {
  const frontmatter = source.match(/^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)?.[1];
  const rawTitle = frontmatter?.match(/^title:[ \t]*(.*?)[ \t]*$/mu)?.[1];
  // Block scalars (`title: |`) span several lines and are not worth a YAML parser here.
  if (!rawTitle || rawTitle === '|' || rawTitle === '>') {
    return undefined;
  }

  let title = rawTitle;
  if (rawTitle.startsWith('"') && rawTitle.endsWith('"')) {
    title = Option.getOrElse(decodeJsonString(rawTitle), () => rawTitle.slice(1, -1));
  } else if (rawTitle.startsWith("'") && rawTitle.endsWith("'")) {
    title = rawTitle.slice(1, -1).replaceAll("''", "'");
  }

  return normalizeTitle(title);
};

/**
 * Serializes the children of `selection`: what Cheerio's `.html()` returns for a non-empty
 * selection, typed as the string it always is for one.
 */
const innerHtml = ($: CheerioAPI, selection: ReturnType<CheerioAPI>): string =>
  $.html(selection.contents());

/**
 * Selects the first candidate from an HTML `srcset` attribute.
 *
 * Asset selection deliberately ignores density and width hints because every candidate represents
 * the same content.
 */
const firstSrcsetUrl = (value: string | undefined): string | undefined =>
  value?.split(',')[0]?.trim().split(/\s+/)[0];

/**
 * Reads an image's source, including the lazy-loading attributes many documentation themes use
 * instead of `src`.
 */
const imageSource = (element: {
  readonly attr: (name: string) => string | undefined;
}): string | undefined =>
  element.attr('src') ||
  element.attr('data-src') ||
  element.attr('data-lazy-src') ||
  firstSrcsetUrl(element.attr('srcset'));

/**
 * Localizes links inside raw HTML nodes that remain embedded in Markdown.
 *
 * Discovered page and media URLs are appended to the supplied collections for crawl scheduling.
 */
const rewriteHtmlAttributes = (
  html: string,
  context: RewriteContext,
  links: Array<URL>,
  media: Array<URL>,
): string => {
  const $ = load(html, null, false);
  $('a[href]').each((_, element) => {
    const url = resolveHttpReference($(element).attr('href'), context.pageUrl);
    if (!url) {
      return;
    }

    links.push(url);
    const local = context.resolvePageFile(url);
    if (local) {
      $(element).attr('href', `${context.relativePath(context.pageFile, local)}${url.hash}`);
    }
  });

  $('img, video, source').each((_, element) => {
    const url = resolveHttpReference(imageSource($(element)), context.pageUrl);
    if (!url) {
      return;
    }

    media.push(url);
    const local = context.resolveMediaFile(url);
    if (local) {
      $(element).attr('src', context.relativePath(context.pageFile, local));
    }
  });

  $('video[poster]').each((_, element) => {
    const url = resolveHttpReference($(element).attr('poster'), context.pageUrl);
    if (!url) {
      return;
    }

    media.push(url);
    const local = context.resolveMediaFile(url);
    if (local) {
      $(element).attr('poster', context.relativePath(context.pageFile, local));
    }
  });

  return innerHtml($, $.root());
};

/**
 * Reads the plain text of the document's first heading, ignoring formatting such as links or
 * emphasis.
 */
const firstHeadingText = (tree: Root): string | undefined => {
  const heading = tree.children.find((node) => node.type === 'heading');
  if (heading?.type !== 'heading') {
    return undefined;
  }

  const text = heading.children
    .filter((node) => node.type === 'text' || node.type === 'inlineCode')
    .map((node) => node.value)
    .join('');
  return normalizeTitle(text);
};

/**
 * Chooses a document title, preferring frontmatter over the first heading.
 *
 * Some generators emit the placeholder frontmatter title `index`; the heading is more useful in
 * that case.
 */
const documentTitle = (source: string, tree: Root): string | undefined => {
  const metadataTitle = frontmatterTitle(source);
  const headingTitle = firstHeadingText(tree);
  if (metadataTitle?.toLowerCase() === 'index') {
    return headingTitle ?? metadataTitle;
  }

  return metadataTitle ?? headingTitle;
};

/**
 * Parses Markdown, discovers resources, and rewrites resolvable links to local archive paths.
 *
 * Fenced code is untouched because rewriting operates on semantic MDAST link, image, definition,
 * and HTML nodes.
 */
const rewriteMarkdown = (source: string, context: RewriteContext): MarkdownDocument => {
  const processor = context.mdx ? mdxProcessor : markdownProcessor;
  const tree = processor.parse(source);
  const links: Array<URL> = [];
  const media: Array<URL> = [];

  /**
   * Rewrites one link-like MDAST node and classifies its target for crawling or media download.
   */
  const rewriteLink = (node: { url: string }): void => {
    const url = resolveHttpReference(node.url, context.pageUrl);
    if (!url) {
      return;
    }

    // A plain link to an image or video is downloaded like an embedded one.
    const mediaFile = context.isMediaUrl(url) ? context.resolveMediaFile(url) : undefined;
    if (mediaFile) {
      media.push(url);
      node.url = context.relativePath(context.pageFile, mediaFile);
      return;
    }

    links.push(url);
    const pageFile = context.resolvePageFile(url);
    if (pageFile) {
      node.url = `${context.relativePath(context.pageFile, pageFile)}${url.hash}`;
    }
  };

  visit(tree, 'link', (node) => rewriteLink(node));
  visit(tree, 'definition', (node) => rewriteLink(node));

  visit(tree, 'image', (node: { url: string }) => {
    const url = resolveHttpReference(node.url, context.pageUrl);
    if (!url) {
      return;
    }

    media.push(url);
    const mediaFile = context.resolveMediaFile(url);
    if (mediaFile) {
      node.url = context.relativePath(context.pageFile, mediaFile);
    }
  });

  visit(tree, 'html', (node: { value: string }) => {
    node.value = rewriteHtmlAttributes(node.value, context, links, media);
  });

  return {
    markdown: processor.stringify(tree).trimEnd() + '\n',
    title: documentTitle(source, tree),
    links: uniqueUrls(links),
    media: uniqueUrls(media),
  };
};

/**
 * Elements that hold the main content in common documentation themes, most generic first.
 *
 * The list covers semantic HTML plus Docusaurus, VitePress, and GitHub-style Markdown containers.
 */
const contentSelectors = [
  'main',
  'article',
  "[role='main']",
  '.theme-doc-markdown',
  '.vp-doc',
  '.docs-content',
  '.markdown-body',
];

/**
 * Extracts the most likely documentation body and title from a complete HTML response.
 *
 * Navigation, scripts, forms, and other non-content elements are removed before selector ranking.
 */
const preferredContent = (html: string) => {
  const $ = load(html);
  const title =
    $('main h1, article h1, h1').first().text().trim() ||
    $('title').first().text().trim() ||
    undefined;

  $('script, style, noscript, template, nav, footer, form, button, svg').remove();
  $('i:empty, em:empty, strong:empty, b:empty').remove();

  for (const selector of contentSelectors) {
    const candidate = $(selector).first();
    if (candidate.length > 0 && candidate.text().trim().length > 0) {
      return omitUndefined({ content: innerHtml($, candidate), title });
    }
  }

  return omitUndefined({ content: innerHtml($, $('body')), title });
};

/**
 * Converts an HTML response to GFM Markdown after resolving page and media references to absolute
 * URLs.
 *
 * Video elements become poster images and ordinary links so their assets survive Markdown
 * serialization.
 */
const htmlToMarkdown = (html: string, pageUrl: URL) => {
  const { content, title } = preferredContent(html);
  const $ = load(content, null, false);
  $('a[href]').each((_, element) => {
    const url = resolveHttpReference($(element).attr('href'), pageUrl);
    if (url) {
      $(element).attr('href', url.href);
    }
  });

  $('img').each((_, element) => {
    const source = imageSource($(element));
    const url = source ? resolveHttpReference(source, pageUrl) : undefined;
    if (url) {
      $(element).attr('src', url.href);
    }
  });

  $('video, video source').each((_, element) => {
    const source = $(element).attr('src') || firstSrcsetUrl($(element).attr('srcset'));
    const url = resolveHttpReference(source, pageUrl);
    if (url) {
      $(element).attr('src', url.href);
    }
  });

  $('video[poster]').each((_, element) => {
    const url = resolveHttpReference($(element).attr('poster'), pageUrl);
    if (url) {
      $(element).attr('poster', url.href);
    }
  });

  // Markdown has no video syntax, so each video becomes its poster image plus links to its sources.
  $('video').each((_, element) => {
    const video = $(element);
    const poster = video.attr('poster');
    const sources = [
      video.attr('src'),
      ...video
        .find('source[src]')
        .map((__, source) => $(source).attr('src'))
        .get(),
    ].filter((value): value is string => Boolean(value));

    const replacement = $('<div></div>');
    if (poster) {
      replacement.append($('<img>').attr('src', poster).attr('alt', 'Video poster'));
    }

    for (const source of sources) {
      replacement.append($('<a>Video</a>').attr('href', source));
    }

    video.replaceWith(replacement);
  });

  return omitUndefined({
    markdown: String(htmlProcessor.processSync(innerHtml($, $.root()))).trimEnd(),
    title,
  });
};

/**
 * Converts, parses, discovers, and rewrites one source document through a provider localization
 * policy.
 *
 * HTML title extraction takes precedence over a converted Markdown heading, matching website
 * archive behavior.
 */
export const localizeDocument = (
  document: LocalDocumentInput,
  policy: LocalizationPolicy,
): MarkdownDocument => {
  const converted =
    document.format === 'html'
      ? htmlToMarkdown(document.source, document.url)
      : { markdown: document.source, title: undefined };
  const localized = rewriteMarkdown(converted.markdown, {
    mdx: document.format === 'mdx',
    pageUrl: document.url,
    pageFile: document.file,
    resolvePageFile: policy.pageFile,
    resolveMediaFile: policy.mediaFile,
    isMediaUrl,
    relativePath: markdownRelativePath,
  });
  return converted.title ? { ...localized, title: converted.title } : localized;
};
