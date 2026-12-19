// Every docs page as Markdown, at its address plus .md (/docs/setup.md; the README's is docs.md.ts): the file as it
// is in the repository, its links made to work from there (publishedMarkdown). For assistants,
// 'View as Markdown' and llms.txt.
import type { APIRoute, GetStaticPaths } from 'astro';
import { publishedFiles, publishedMarkdown } from '../../repo-docs.ts';

export const getStaticPaths = (() =>
  publishedFiles()
    .filter((file) => file !== 'README.md')
    .map((file) => ({
      params: { slug: file.replace(/^docs\/|\.md$/g, '') },
      props: { file },
    }))) satisfies GetStaticPaths;

export const GET: APIRoute = ({ props }) =>
  new Response(publishedMarkdown((props as { file: string }).file), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
