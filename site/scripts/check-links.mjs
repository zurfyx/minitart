// Fails the build when the site breaks a link or an anchor, or a page lacks what every page has.
// Run after `astro build` (`pnpm build`):
// - every published page is built (src/repo-docs.ts: the README's Documentation section, and
//   every docs/*.md published or kept back), at its address, with its Markdown copy;
// - every page loads the analytics beacon once (D34), and names its own address as canonical;
// - every heading of the repository's Markdown keeps the id GitHub gives it, so a link copied
//   from GitHub works on the site and the other way round;
// - every same-site link in a page points at a page or file that exists, and at a heading on it
//   when it has a #;
// - every site link in llms.txt, llms-full.txt and the Markdown copies does the same.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import GithubSlugger from 'github-slugger';
import {
  SITE,
  docsNav,
  markdownLines,
  plain,
  publishedFiles,
  read,
  sitePath,
} from '../src/repo-docs.ts';

const out = fileURLToPath(new URL('../dist/', import.meta.url));
const problems = [];

// The files built, not their folders: a folder with no index.html is answered with the 404 page.
const built = new Set(
  readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(out, join(entry.parentPath, entry.name)).split(sep).join('/')),
);
// A malformed %-escape is a broken link to report, not a reason to stop.
const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const html = new Map(
  [...built]
    .filter((file) => file.endsWith('.html'))
    .map((file) => {
      const text = readFileSync(join(out, file), 'utf8');
      return [
        file,
        { text, ids: new Set([...text.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1])) },
      ];
    }),
);
// Pages are folders linked without a trailing slash: /docs/usage is docs/usage/index.html.
const pageAt = (path) => {
  const at = decode(path).replace(/^\/|\/$/g, '');
  return html.get(at) ?? html.get(at === '' ? 'index.html' : `${at}/index.html`);
};
const fileAt = (path) => built.has(decode(path).replace(/^\//, ''));

/** A URL, or null when it cannot be read: reported, not thrown. */
function parse(where, raw, base) {
  try {
    return new URL(raw, base);
  } catch {
    problems.push(`${where}: ${raw} is not a URL`);
    return null;
  }
}

/** Whether a same-site URL leads somewhere: a page (and its heading), or a built file. */
function check(where, url) {
  if (url.pathname.startsWith('/_astro/')) return;
  const page = pageAt(url.pathname);
  if (page) {
    const id = decode(url.hash.slice(1));
    if (id && !page.ids.has(id))
      problems.push(`${where}: links to ${url.pathname}${url.hash}, which has no such heading`);
    return;
  }
  if (fileAt(url.pathname)) {
    // A page's Markdown copy: its heading is checked on the page it copies.
    const copy = /^(.*)\.md$/.exec(url.pathname);
    if (copy && url.hash) check(where, new URL(`${copy[1]}${url.hash}`, SITE));
    return;
  }
  problems.push(`${where}: links to ${url.pathname}, which is not on the site`);
}

// 1. Every docs page and its Markdown copy is built, and the sidebar lists every page.
let nav = [];
let files = [];
try {
  nav = docsNav();
  files = publishedFiles();
} catch (error) {
  problems.push(error.message);
}
for (const file of files) {
  const path = sitePath(file);
  if (!pageAt(path)) problems.push(`${file}: no page at ${path}`);
  if (!fileAt(`${path}.md`)) problems.push(`${file}: no Markdown copy at ${path}.md`);
}

// 2. GitHub's ids: each heading's text through github-slugger, as GitHub computes them.
let headings = 0;
for (const file of files) {
  const page = pageAt(sitePath(file));
  if (!page) continue;
  const slugger = new GithubSlugger();
  for (const { line, code } of markdownLines(read(file))) {
    if (code) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (!heading) continue;
    const id = slugger.slug(plain(heading[2]));
    if (heading[1].length === 1) continue;
    headings += 1;
    if (!page.ids.has(id))
      problems.push(`${file}: no #${id} on ${sitePath(file)} (GitHub's id for "${heading[2]}")`);
  }
}

// 2b. Every page loads the beacon once, and names its own address as canonical (the 404 has none).
const BEACON = 'https://static.cloudflareinsights.com/beacon.min.js';
for (const [file, { text }] of html) {
  const beacons = text.split(`src="${BEACON}"`).length - 1;
  if (beacons !== 1)
    problems.push(`${file}: loads the analytics beacon ${beacons} times, not once`);
  const canonical = /<link rel="canonical" href="([^"]+)"/.exec(text)?.[1];
  const own = new URL(`/${file.replace(/(^|\/)index\.html$/, '')}`, SITE).href.replace(/\/$/, '');
  if (file === '404.html') {
    if (canonical) problems.push(`${file}: a page that is not one names a canonical address`);
  } else if (canonical?.replace(/\/$/, '') !== own) {
    problems.push(`${file}: its canonical link is ${canonical}, not ${own}`);
  }
}

// 3. Same-site links in every page.
let links = 0;
for (const [file, { text }] of html) {
  const base = new URL(`/${file.replace(/(^|\/)index\.html$/, '')}`, SITE);
  for (const [, raw] of text.matchAll(/<a\s[^>]*href="([^"]+)"/g)) {
    const url = parse(file, raw.replaceAll('&amp;', '&'), base);
    if (!url || url.origin !== new URL(SITE).origin) continue;
    links += 1;
    check(file, url);
  }
}

// 3b. Every image a page shows is a file the site serves: a picture from the repository is
// under site/public/, never a page of GitHub.
let images = 0;
for (const [file, { text }] of html) {
  const base = new URL(`/${file.replace(/(^|\/)index\.html$/, '')}`, SITE);
  const sources = [
    ...[...text.matchAll(/<img\s[^>]*?(?<![\w-])src=(["'])(.+?)\1/g)].map((match) => match[2]),
    ...[...text.matchAll(/(?<![\w-])srcset=(["'])(.+?)\1/g)].flatMap((match) =>
      match[2].split(',').map((candidate) => candidate.trim().split(/\s+/)[0]),
    ),
  ];
  for (const raw of sources) {
    const url = parse(file, raw.replaceAll('&amp;', '&'), base);
    if (!url) continue;
    images += 1;
    if (url.origin !== new URL(SITE).origin) {
      problems.push(`${file}: shows ${raw}, which is not on the site: put it under site/public/`);
    } else if (!fileAt(url.pathname)) {
      problems.push(`${file}: shows ${url.pathname}, which is not on the site`);
    }
  }
}

// 4. Site links in what assistants read: every address of the site outside code, in any form.
const sitePattern = new RegExp(`${SITE.replace(/[.]/g, '\\.')}[^\\s)>"'\\]]*`, 'g');
for (const file of [...built].filter((name) => /\.(md|txt)$/.test(name))) {
  const text = markdownLines(readFileSync(join(out, file), 'utf8'))
    .filter(({ code }) => !code)
    .map(({ line }) => line.replace(/(`+)[^]*?[^`]\1(?!`)/g, ''))
    .join('\n');
  for (const [raw] of text.matchAll(sitePattern)) {
    const url = parse(file, raw.replace(/[.,;:!?*_]+$/, ''));
    if (!url) continue;
    links += 1;
    check(file, url);
  }
}

// 5. No link in what assistants read is left relative to the repository: read away from it, a
// Markdown copy's links are addresses (publishedMarkdown).
for (const file of [...built].filter((name) => /\.(md|txt)$/.test(name))) {
  const text = markdownLines(readFileSync(join(out, file), 'utf8'))
    .filter(({ code }) => !code)
    .map(({ line }) => line.replace(/(`+)[^]*?[^`]\1(?!`)/g, ''))
    .join('\n');
  const targets = [
    ...[...text.matchAll(/\]\(\s*<?([^\s)>]+)/g)].map((match) => match[1]),
    ...[...text.matchAll(/^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm)].map((match) => match[1]),
    ...[...text.matchAll(/(?<![\w-])(?:src|href)=(["'])(.+?)\1/g)].map((match) => match[2]),
  ];
  for (const target of targets) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue;
    links += 1;
    problems.push(`${file}: ${target} is relative to the repository, and leads nowhere from here`);
  }
}

// The commit the build is made from, which .github/workflows/live-site.yml reads (D35).
let version = '';
try {
  version = readFileSync(join(out, 'version.txt'), 'utf8');
} catch {
  // No file: the check below reports it.
}
if (!/^([0-9a-f]{40}(-dirty)?|unknown)\n$/.test(version)) {
  problems.push('version.txt: the build names no commit (scripts/write-version.mjs)');
}

if (problems.length > 0) {
  console.error(
    `The site has ${problems.length} broken link${problems.length > 1 ? 's' : ''} or page${problems.length > 1 ? 's' : ''}:`,
  );
  console.error(problems.map((problem) => `- ${problem}`).join('\n'));
  process.exit(1);
}
const pages = nav.flatMap((group) => group.pages).length;
console.log(
  `Links: ${links} checked, ${images} images shown, ${headings} headings keep GitHub's ids, ${pages} docs pages in the sidebar.`,
);
