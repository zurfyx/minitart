// The docs pages are the repository's own Markdown, rendered in place: README.md at /docs and
// each published docs/<page>.md at /docs/<page>. GitHub shows the same files, so neither copy
// repeats the other (D35).
//
// The README's "Documentation" section is the one list of published pages: each `###` heading
// is a group of the sidebar, and the table under it lists the group's pages, in order, with
// their labels. Every other docs/*.md is for whoever changes minitart, and is named in INTERNAL:
// a page in docs/ that is in neither fails the build, so a new page is published or kept back on
// purpose. A link to an internal page goes to it on GitHub.
//
// Plain TypeScript with erasable types only, so scripts/check-links.mjs can import it in Node.
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SITE } from '../../src/site.ts';

export { SITE };

/**
 * The repository's root, one level above the site. Inside the build, where this file is bundled
 * elsewhere, astro.config.mjs passes it in (REPO_ROOT); run directly, it is found from this file.
 */
const given = (import.meta as { env?: Record<string, string | undefined> }).env?.REPO_ROOT;
export const root: URL = given ? pathToFileURL(given) : new URL('../../', import.meta.url);

/** A file of the repository, with Windows line endings made plain. */
export const read = (file: string): string =>
  readFileSync(new URL(file, root), 'utf8').replaceAll('\r\n', '\n');

/** The repository on GitHub, from package.json (git+https://github.com/owner/name.git). */
export const REPOSITORY_URL: string = (
  JSON.parse(read('package.json')) as { repository: { url: string } }
).repository.url
  .replace(/^git\+/, '')
  .replace(/\.git$/, '');

/**
 * The pages of docs/ that are not published: how minitart is built and run, for whoever changes
 * it. GitHub shows them, and the docs link to them there. docs/decisions/ is kept back whole.
 */
export const INTERNAL = [
  'docs/architecture.md',
  'docs/design.md',
  'docs/learning-loop.md',
  'docs/product.md',
  'docs/release.md',
  'docs/testing.md',
];

export interface NavPage {
  label: string;
  /** The source file, from the repository's root. */
  file: string;
  /** Its address on the site. */
  link: string;
  /** What to read it for: the table's second column. */
  about: string;
}
export interface NavGroup {
  label: string;
  pages: NavPage[];
}

/** Every Markdown page directly in docs/, from the repository's root. */
export function docsFiles(): string[] {
  return readdirSync(new URL('docs/', root))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => `docs/${name}`);
}

/** Where a page of docs/ is, or would be, on the site. */
function pageAddress(file: string): string | undefined {
  if (file === 'README.md') return '/docs';
  const page = /^docs\/([^/]+)\.md$/.exec(file);
  return page ? `/docs/${page[1]}` : undefined;
}

/** A published page's address on the site; undefined for any other file. */
export function sitePath(file: string): string | undefined {
  if (file === 'README.md') return '/docs';
  return publishedFiles().includes(file) ? pageAddress(file) : undefined;
}

/**
 * The published pages: README.md and the pages the Documentation section lists, as the README
 * says now (docsNav parses it again only when it changes, so `astro dev` follows an edit).
 */
export function publishedFiles(): string[] {
  return docsNav().flatMap((group) => group.pages.map((page) => page.file));
}

/**
 * HTML written in the Markdown, with the addresses of its `src`, `href` and `srcset` resolved:
 * the one reading of them, for the pages (rewrite-links.ts) and their Markdown copies.
 */
export function rewriteHtmlAttributes(html: string, resolve: (target: string) => string): string {
  // An attribute of its own (not `data-src`), its value in either quote.
  return html
    .replace(
      /(?<![\w-])(src|href)=(["'])(.+?)\2/g,
      (_, name: string, quote: string, target: string) =>
        `${name}=${quote}${resolve(target)}${quote}`,
    )
    .replace(
      /(?<![\w-])srcset=(["'])(.+?)\1/g,
      (_, quote: string, set: string) => `srcset=${quote}${resolveSrcset(set, resolve)}${quote}`,
    );
}

/**
 * A `srcset` with each candidate's address resolved: a list of `address [descriptor]`, comma
 * separated.
 */
export function resolveSrcset(srcset: string, resolve: (target: string) => string): string {
  return srcset
    .split(',')
    .map((candidate) => candidate.trim().replace(/^\S+/, (target) => resolve(target)))
    .join(', ');
}

/**
 * Inline Markdown as the text GitHub reads in it: links reduced to their words, code and
 * emphasis to their content. An underscore inside a word (`RUNNER_LINUX`) is kept.
 */
export function plain(markdown: string): string {
  return outsideCode(markdown, (text) =>
    text
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(^|[^\w*])(\*\*|__|\*|_)(?=\S)([^]*?\S)\2(?![\w*])/g, '$1$3')
      // HTML in the prose is markup, not words; in code it is what the code says.
      .replace(/<\/?[a-z][^>]*>/g, ''),
  )
    .replace(/(`+)\s?([^]*?[^`])\s?\1(?!`)/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Applies `change` to the text outside inline code spans (`a`, ``a ` b``), keeping the spans. */
export function outsideCode(text: string, change: (text: string) => string): string {
  const spans: string[] = [];
  const held = text.replace(
    /(`+)[^]*?[^`]\1(?!`)/g,
    (span) => `\u0000${spans.push(span) - 1}\u0000`,
  );
  // The NUL marks a held span: a character Markdown never holds.
  // eslint-disable-next-line no-control-regex
  return change(held).replace(/\u0000(\d+)\u0000/g, (_, index) => spans[Number(index)]!);
}

/**
 * Each line of a Markdown file, and whether it is fenced code (its fences included). A fence
 * closes on a line of its own character, at least as long, with nothing after it.
 */
export function markdownLines(markdown: string): { line: string; code: boolean }[] {
  let fence: string | null = null;
  return markdown.split('\n').map((line) => {
    // Up to three spaces before a fence: four make an indented code block, as GitHub reads it.
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    // A backtick in a backtick fence's info string makes the line inline code, not a fence.
    if (marker && fence === null && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      fence = marker[1]!;
      return { line, code: true };
    }
    if (fence !== null) {
      if (
        marker &&
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        marker[2]!.trim() === ''
      ) {
        fence = null;
      }
      return { line, code: true };
    }
    return { line, code: false };
  });
}

/** The text with its fenced code blocks blanked: what is prose, for titles and descriptions. */
function prose(markdown: string): string {
  return markdownLines(markdown)
    .map(({ line, code }) => (code ? '' : line))
    .join('\n');
}

let navCache: { readme: string; files: string; groups: NavGroup[] } | undefined;

/**
 * The sidebar, read from the README's Documentation section as GitHub shows it. Throws, naming
 * the fix, when the section is missing, a row does not link a page directly in docs/, a page is
 * listed twice or also kept back, or a page of docs/ is in neither list.
 */
export function docsNav(readme = read('README.md'), files = docsFiles()): NavGroup[] {
  const key = files.join('\n');
  if (navCache?.readme === readme && navCache.files === key) return navCache.groups;
  const lines = readme.split('\n').map((line) => line.trimEnd());
  const start = lines.findIndex((line) => line === '## Documentation');
  if (start === -1) {
    throw new Error('README.md has no "## Documentation" section: the sidebar is read from it');
  }
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  const section = lines.slice(start + 1, end === -1 ? undefined : end);
  const groups: NavGroup[] = [
    {
      label: 'Overview',
      pages: [{ label: 'Introduction', file: 'README.md', link: '/docs', about: intro(readme) }],
    },
  ];
  for (const line of section) {
    const heading = /^### (.+)$/.exec(line);
    if (heading) {
      groups.push({ label: heading[1]!.trim(), pages: [] });
      continue;
    }
    const row = /^\|\s*\[([^\]]+)\]\(([^)\s]+)\)\s*\|\s*(.*?)\s*\|$/.exec(line);
    if (!row) continue;
    const [, label, file, about] = row as unknown as [string, string, string, string];
    const link = pageAddress(file);
    if (!link || file === 'README.md' || !files.includes(file)) {
      throw new Error(
        `README.md, Documentation: "${label}" links ${file}, which is not a page directly in docs/`,
      );
    }
    if (groups.length === 1) {
      throw new Error(`README.md, Documentation: "${label}" comes before any ### group`);
    }
    groups.at(-1)!.pages.push({ label, file, link, about: plain(about) });
  }
  const listed = groups.flatMap((group) => group.pages.map((page) => page.file));
  const twice = listed.filter((file, index) => listed.indexOf(file) !== index);
  if (twice.length > 0) {
    throw new Error(`README.md, Documentation: ${twice.join(', ')} listed twice`);
  }
  const both = listed.filter((file) => INTERNAL.includes(file));
  if (both.length > 0) {
    throw new Error(
      `${both.join(', ')}: listed in README.md's Documentation and kept back in INTERNAL ` +
        '(site/src/repo-docs.ts): publish it or keep it back, not both',
    );
  }
  const neither = files.filter((file) => !listed.includes(file) && !INTERNAL.includes(file));
  if (neither.length > 0) {
    throw new Error(
      `${neither.join(', ')}: neither published nor kept back. Add a row for it to README.md's ` +
        'Documentation section, or name it in INTERNAL (site/src/repo-docs.ts)',
    );
  }
  navCache = { readme, files: key, groups: groups.filter((group) => group.pages.length > 0) };
  return navCache.groups;
}

/** The README's opening paragraph, in plain text: the Introduction's description. */
function intro(readme: string): string {
  const paragraph = prose(readme)
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .find((block) => block !== '' && !/^(#|\||[-*+] |\d+\. |>|<|!?\[!\[)/.test(block));
  return plain(paragraph ?? '');
}

/** A page's title: its first `# ` heading outside code. */
export function titleOf(markdown: string): string {
  const heading = /^# (.+)$/m.exec(prose(markdown));
  return heading ? plain(heading[1]!) : 'minitart';
}

/** A page's description: its first paragraph of prose. */
export function descriptionOf(markdown: string): string {
  return intro(markdown);
}

/**
 * Where a link in a page of the repository leads once the page is published: another published
 * page goes to its site address (or its Markdown copy, with `markdown`), a file under
 * site/public/ to where the site serves it, and any other file of the repository to it on
 * GitHub. A link with a scheme, or a same-page anchor, is left as it is.
 */
export function resolveLink(target: string, file: string, { markdown = false } = {}): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return target;
  // A heading of the same page: in a Markdown copy, read away from the page (llms-full.txt
  // joins them all), it names its page.
  if (target.startsWith('#')) {
    const page = markdown ? sitePath(file) : undefined;
    return page ? `${SITE}${page}.md${target}` : target;
  }
  const at = target.indexOf('#');
  const path = at === -1 ? target : target.slice(0, at);
  const hash = at === -1 ? undefined : target.slice(at + 1);
  // As GitHub reads it: relative to the file, or, from "/", to the repository's root.
  const url = new URL(path, new URL(file, 'https://repo.invalid/'));
  const resolved = url.pathname.slice(1);
  let decoded = resolved;
  try {
    decoded = decodeURI(resolved);
  } catch {
    // A malformed escape is left as written, for the link check to report.
  }
  const anchor = hash ? `#${hash}` : '';
  const served = /^site\/public\/(.+)$/.exec(decoded);
  if (served) return `${markdown ? SITE : ''}/${encodeURI(served[1]!)}`;
  const page = sitePath(decoded);
  if (page) return markdown ? `${SITE}${page}.md${anchor}` : `${page}${anchor}`;
  return `${REPOSITORY_URL}/blob/main/${resolved}${url.search}${anchor}`;
}

/** A page's own Markdown copy: the page, and where the others are, for an assistant that began here. */
export const markdownCopy = (file: string): string =>
  `${publishedMarkdown(file).trim()}\n\n---\n\nEvery page of these docs: ${SITE}/llms.txt\n`;

/**
 * A page's Markdown as published at its address plus .md: its links made to work from there,
 * inline (`[a](b "title")`, `<b>`), as definitions (`[a]: b`) and as HTML (`src="b"`). Code,
 * fenced or inline, is shown as it is in the file.
 */
export function publishedMarkdown(file: string, text = read(file)): string {
  const link = (target: string) => resolveLink(target, file, { markdown: true });
  return markdownLines(text)
    .map(({ line, code }) => {
      if (code) return line;
      const definition =
        /^(\s{0,3}\[(?!\^)[^\]]+\]:\s*)(?:<([^>]+)>|(\S+))(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/.exec(
          line,
        );
      if (definition) {
        const [, open, bracketed, bare, title = ''] = definition;
        return bracketed !== undefined
          ? `${open}<${link(bracketed)}>${title}`
          : `${open}${link(bare!)}${title}`;
      }
      return outsideCode(line, (part) =>
        part
          // Each link and image, then a link whose text is an image (`[![alt](a.png)](b.md)`):
          // an address already made is left as it is.
          .replace(
            /(!?\[[^\]]*\]\(\s*<?)([^\s)>]+)(>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\))/g,
            (_, open, target, close) => `${open}${link(target)}${close}`,
          )
          .replace(
            /(!?\[(?:[^[\]]|\[[^\]]*\](?:\([^)]*\))?)*\]\(\s*<?)([^\s)>]+)(>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\))/g,
            (_, open, target, close) => `${open}${link(target)}${close}`,
          )
          .replace(/<[a-z][^>]*>/gi, (tag) => rewriteHtmlAttributes(tag, link)),
      );
    })
    .join('\n');
}
