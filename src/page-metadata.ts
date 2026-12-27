import type { DocumentStrategy } from './website-fetch.ts';

import { safeDecode } from './paths.ts';

/**
 * A page file extension at the end of a URL segment, dropped from derived titles.
 */
const PAGE_EXTENSION_PATTERN = /\.(?:html?|md|markdown)$/i;

/**
 * Runs of dashes and underscores, which become spaces in derived titles.
 */
const WORD_SEPARATOR_PATTERN = /[-_]+/g;

/**
 * Serializes frontmatter scalar values using JSON's YAML-compatible string escaping.
 */
const yamlString = (value: string): string => JSON.stringify(value);

/**
 * Prepends source provenance to normalized Markdown without changing its leading content.
 */
export const withFrontmatter = (
  markdown: string,
  options: {
    readonly source: URL;
    readonly title: string;
    readonly contentType: string;
    readonly strategy: DocumentStrategy;
  },
): string => {
  const fields = [
    '---',
    `source: ${yamlString(options.source.href)}`,
    `title: ${yamlString(options.title)}`,
    `downloaded_at: ${yamlString(new Date().toISOString())}`,
    `content_type: ${yamlString(options.contentType || 'unknown')}`,
    `download_strategy: ${yamlString(options.strategy)}`,
    '---',
    '',
  ];
  return `${fields.join('\n')}${markdown.trimStart()}`;
};

/**
 * Derives a readable title from the final URL segment when source content provides none.
 */
export const fallbackTitle = (url: URL): string => {
  const lastSegment = url.pathname.split('/').findLast(Boolean);
  const value = lastSegment ? safeDecode(lastSegment) : url.hostname;
  return (
    value.replace(PAGE_EXTENSION_PATTERN, '').replaceAll(WORD_SEPARATOR_PATTERN, ' ').trim() ||
    url.href
  );
};
