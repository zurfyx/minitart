// The site's address has one home, `homepage` in package.json (D15); the code's copy is `SITE`
// in src/site.ts. Every link in the repository to a minitart address is checked against it
// here, so a change of address that misses a copy fails, whichever address it moves from.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SITE } from '../src/site.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cache = new Map();
/** A file of the repository, read once. */
const read = (file) => {
  if (!cache.has(file)) cache.set(file, readFileSync(join(root, file), 'utf8'));
  return cache.get(file);
};

const { homepage } = JSON.parse(read('package.json'));
const home = new URL(homepage);
const demo = `https://demo.${home.host}`;

/**
 * The repository's own files, committed or new, as git lists them: what .gitignore leaves
 * out (builds, node_modules, AGENTS.local.md) is not the repository's. Binary files are left
 * out too.
 */
function files() {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((file) => file && existsSync(join(root, file)) && statSync(join(root, file)).isFile())
    .filter(isText);
}

/** Whether a file is text: no NUL byte in its first 8 KB, as git judges it. */
function isText(file) {
  const fd = openSync(join(root, file), 'r');
  try {
    const head = Buffer.alloc(8192);
    return !head.subarray(0, readSync(fd, head)).includes(0);
  } finally {
    closeSync(fd);
  }
}

test('package.json names the site at the root of an https address, as the code does', () => {
  assert.equal(home.protocol, 'https:');
  assert.equal(homepage, home.origin);
  assert.equal(SITE, homepage);
});

test("every link to a minitart address is the site's or the demo's", () => {
  // The addresses that only redirect are named in D15, as host names, never as links. A Mac's
  // name on a tailnet (minitart.<tailnet>.ts.net, D20) is the dashboard, not the site.
  const wrong = [];
  for (const file of files()) {
    const text = read(file);
    for (const match of text.matchAll(/https?:\/\/[\w.-]*minitart[\w.-]*/gi)) {
      // A sentence's full stop is not part of the link, and a host name is any case.
      const url = new URL(match[0].replace(/\.+$/, '')).origin;
      // minitart.<tailnet>: a placeholder for a Mac's name, where the match stops at '<'.
      const placeholder = match[0].endsWith('.') && text[match.index + match[0].length] === '<';
      if (/\.ts\.net$/.test(url) || placeholder) continue;
      if (url !== homepage && url !== demo) wrong.push(`${file}: ${url}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('the canonical link, the preview, the formula and the cask name the site', () => {
  const copies = [
    ['Formula/minitart.rb', `homepage "${homepage}"`],
    // Homebrew's casks spell a homepage with its slash.
    ['Casks/minitart-app.rb', `homepage "${homepage}/"`],
    // The site's pages take the address from src/site.ts, through site/src/repo-docs.ts.
    ['site/src/repo-docs.ts', "import { SITE } from '../../src/site.ts';"],
    ['site/src/pages/index.astro', '<link rel="canonical" href={SITE} />'],
    ['site/src/pages/index.astro', '<meta property="og:url" content={SITE} />'],
    ['site/astro.config.mjs', 'site: SITE,'],
  ];
  for (const [file, copy] of copies) assert.ok(read(file).includes(copy), `${file}: ${copy}`);
});

test("the link preview's image is on the site, and in site/public/", () => {
  const image = /<meta property="og:image" content=\{`\$\{SITE\}(\/[^`]+)`\} \/>/.exec(
    read('site/src/pages/index.astro'),
  )?.[1];
  assert.ok(image, 'site/src/pages/index.astro: no og:image on the site');
  assert.ok(existsSync(join(root, 'site/public', image)), `site/public${image}`);
});

test("the site's footer names the author, and links the author's site", () => {
  assert.match(
    read('site/src/components/Footer.astro'),
    /© \{new Date\(\)\.getFullYear\(\)\}\{' '\}\s+<a href="https:\/\/rovira\.sh">Gerard Rovira<\/a> · MIT License/,
  );
});
