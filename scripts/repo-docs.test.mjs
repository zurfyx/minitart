// The site's reading of the repository's Markdown (site/src/repo-docs.ts, D35): which pages are
// published, where a link leads once a page is, and the text titles and descriptions are made
// of. The build's link check covers the pages as they are; this covers the cases they do not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INTERNAL,
  REPOSITORY_URL,
  SITE,
  docsFiles,
  docsNav,
  markdownCopy,
  markdownLines,
  plain,
  publishedFiles,
  publishedMarkdown,
  resolveLink,
  resolveSrcset,
  rewriteHtmlAttributes,
  titleOf,
} from '../site/src/repo-docs.ts';

const readme = (rows) =>
  [
    '# x',
    '',
    'Intro.',
    '',
    '## Documentation',
    '',
    '### Using it',
    '',
    ...rows,
    '',
    '## Next',
  ].join('\n');
const row = (label, file) => `| [${label}](${file}) | What it is |`;

test('the sidebar is the README table, led by the README itself', () => {
  const groups = docsNav(readme([row('Setup', 'docs/setup.md')]), ['docs/setup.md', ...INTERNAL]);
  assert.deepEqual(
    groups.map((group) => [group.label, group.pages.map((page) => page.link)]),
    [
      ['Overview', ['/docs']],
      ['Using it', ['/docs/setup']],
    ],
  );
});

test('a page of docs/ is published or kept back, never neither and never both', () => {
  assert.throws(
    () => docsNav(readme([]), ['docs/new.md', ...INTERNAL]),
    /docs\/new\.md: neither published nor kept back/,
  );
  assert.throws(
    () => docsNav(readme([row('Design', 'docs/design.md')]), INTERNAL),
    /kept back in INTERNAL/,
  );
  assert.throws(
    () =>
      docsNav(readme([row('A', 'docs/a.md'), row('A', 'docs/a.md')]), ['docs/a.md', ...INTERNAL]),
    /listed twice/,
  );
  assert.throws(
    () => docsNav(readme([row('Gone', 'docs/gone.md')]), INTERNAL),
    /not a page directly in docs\//,
  );
  assert.throws(() => docsNav('# x\n\nNo section.\n', INTERNAL), /no "## Documentation" section/);
});

test('every page in docs/ today is published or kept back', () => {
  const published = publishedFiles();
  for (const file of docsFiles()) {
    assert.ok(published.includes(file) || INTERNAL.includes(file), file);
  }
  assert.ok(published.includes('README.md'));
});

test('a link leads to the page on the site, to a served file, or to GitHub', () => {
  assert.equal(
    resolveLink('security.md#the-dashboard', 'docs/setup.md'),
    '/docs/security#the-dashboard',
  );
  assert.equal(resolveLink('docs/setup.md', 'README.md'), '/docs/setup');
  assert.equal(resolveLink('../README.md', 'docs/setup.md'), '/docs');
  assert.equal(resolveLink('site/public/a.png', 'README.md'), '/a.png');
  // An internal page, and any other file, is on GitHub.
  assert.equal(
    resolveLink('architecture.md#parts', 'docs/setup.md'),
    `${REPOSITORY_URL}/blob/main/docs/architecture.md#parts`,
  );
  assert.equal(resolveLink('../LICENSE', 'docs/setup.md'), `${REPOSITORY_URL}/blob/main/LICENSE`);
  // From a Markdown copy, a page is its copy, at the site's address.
  assert.equal(
    resolveLink('security.md', 'docs/setup.md', { markdown: true }),
    `${SITE}/docs/security.md`,
  );
  for (const kept of ['https://tart.run', '#here', 'mailto:a@b.c']) {
    assert.equal(resolveLink(kept, 'README.md'), kept);
  }
});

test('a srcset has each of its candidates resolved', () => {
  assert.equal(
    resolveSrcset('site/public/a.png 1x, site/public/a@2x.png 2x', (target) =>
      resolveLink(target, 'README.md'),
    ),
    '/a.png 1x, /a@2x.png 2x',
  );
});

test('a Markdown copy has its links made to work away from the repository, its code kept', () => {
  const text = [
    'See [security](security.md) and `[not](a.md)`.',
    '<img src="../site/public/a.png" srcset="../site/public/a.png 1x, ../site/public/b.png 2x">',
    '[ref]: architecture.md',
    '```',
    '[code](a.md)',
    '```',
  ].join('\n');
  assert.equal(
    publishedMarkdown('docs/setup.md', text),
    [
      `See [security](${SITE}/docs/security.md) and \`[not](a.md)\`.`,
      `<img src="${SITE}/a.png" srcset="${SITE}/a.png 1x, ${SITE}/b.png 2x">`,
      `[ref]: ${REPOSITORY_URL}/blob/main/docs/architecture.md`,
      '```',
      '[code](a.md)',
      '```',
    ].join('\n'),
  );
});

test('plain text is what GitHub reads: no markup, words kept whole', () => {
  assert.equal(
    plain('**Bold** and [a link](x.md), `RUNNER_LINUX`'),
    'Bold and a link, RUNNER_LINUX',
  );
  assert.equal(plain('`minitart image build <kind>`'), 'minitart image build <kind>');
  assert.equal(plain('a <b>tag</b> here'), 'a tag here');
  assert.equal(titleOf('```\n# not a title\n```\n# Setup\n'), 'Setup');
});

test('a fence closes on its own character, as long, with nothing after it', () => {
  const lines = markdownLines(['````', '```bash', '````', 'prose'].join('\n'));
  assert.deepEqual(
    lines.map(({ code }) => code),
    [true, true, true, false],
  );
});

test('a Markdown copy names its page in its own anchors, and makes a linked image whole', () => {
  assert.equal(
    publishedMarkdown(
      'docs/setup.md',
      'See [below](#later) and [![i](../site/public/a%20b.png)](security.md).',
    ),
    `See [below](${SITE}/docs/setup.md#later) and [![i](${SITE}/a%20b.png)](${SITE}/docs/security.md).`,
  );
  // On the page itself, an anchor stays the page's.
  assert.equal(resolveLink('#later', 'docs/setup.md'), '#later');
});

test('four spaces before a fence make indented code, not a fence', () => {
  assert.deepEqual(
    markdownLines(['    ```', 'prose'].join('\n')).map(({ code }) => code),
    [false, false],
  );
});

test('HTML in the Markdown has its src, href and each srcset candidate resolved', () => {
  assert.equal(
    rewriteHtmlAttributes(
      '<img src="a.png" srcset="a.png 1x, b.png 2x"><a href="c">',
      (t) => `/${t}`,
    ),
    '<img src="/a.png" srcset="/a.png 1x, /b.png 2x"><a href="/c">',
  );
});

test('only an address attribute is resolved, in either quote', () => {
  assert.equal(
    rewriteHtmlAttributes(`<img src='a.png' data-src="b.png"><div data-href="c">`, (t) => `/${t}`),
    `<img src='/a.png' data-src="b.png"><div data-href="c">`,
  );
  assert.equal(resolveLink('site/public/a%20b.png', 'README.md'), '/a%20b.png');
});

test('a line of three backticks and more backticks is inline code, not a fence', () => {
  assert.deepEqual(
    markdownLines(['```npx foo```', 'prose'].join('\n')).map(({ code }) => code),
    [false, false],
  );
});

test('a Markdown copy ends with where the other pages are', () => {
  const copy = markdownCopy('docs/setup.md');
  assert.ok(copy.startsWith('# Setup\n'));
  assert.ok(copy.endsWith(`\nEvery page of these docs: ${SITE}/llms.txt\n`));
});
