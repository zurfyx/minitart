// The docs collection: README.md and every page the README's Documentation section publishes,
// read where they are in the repository (src/repo-docs.ts). An entry's id is its path from the
// repository's root, without ".md".
import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { publishedFiles } from './repo-docs.ts';

export const collections = {
  docs: defineCollection({
    loader: glob({
      base: '..',
      pattern: ['README.md', ...publishedFiles().filter((file) => file !== 'README.md')],
      generateId: ({ entry }) => entry.replace(/\.md$/, ''),
    }),
  }),
};
