// minitart.dev (D35): the landing page and the docs, which are the repository's own Markdown
// rendered in place (src/repo-docs.ts). Built into dist/, which cloudflare/site.jsonc serves.
import { fileURLToPath } from 'node:url';
import { unified } from '@astrojs/markdown-remark';
import { defineConfig } from 'astro/config';
import { SITE } from './src/repo-docs.ts';
import { rewriteRepoLinks } from './src/rewrite-links.ts';

export default defineConfig({
  // The site's one address (src/site.ts): canonical links, the sitemap and llms.txt name it.
  site: SITE,
  trailingSlash: 'never',
  // /docs/setup is docs/setup/index.html, linked without a trailing slash and served without it
  // (cloudflare/site.jsonc's html_handling).
  build: { format: 'directory' },
  // The landing page links its own stylesheets, as it always has: nothing to inline.
  devToolbar: { enabled: false },
  markdown: {
    // Code in GitHub's colours, light or dark with the page (docs.css switches them).
    shikiConfig: { themes: { light: 'github-light', dark: 'github-dark' }, defaultColor: 'light' },
    // The repository's Markdown, rendered as GitHub renders it: tables, no curled quotes, and
    // links between pages made into site addresses (src/rewrite-links.ts).
    processor: unified({ gfm: true, smartypants: false, rehypePlugins: [rewriteRepoLinks] }),
  },
  // The repository's root, for src/repo-docs.ts once it is bundled elsewhere.
  vite: {
    define: {
      'import.meta.env.REPO_ROOT': JSON.stringify(fileURLToPath(new URL('../', import.meta.url))),
    },
  },
});
