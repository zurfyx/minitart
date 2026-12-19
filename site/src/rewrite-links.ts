// Links between the repository's Markdown files (docs/security.md#x, ../LICENSE) become site
// addresses, links to other files go to GitHub, and images under site/public/ come from the site
// (resolveLink), so one source reads right on GitHub and on the site.
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLink, root } from './repo-docs.ts';

interface Node {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
}

const rootPath = fileURLToPath(root);
const ATTRIBUTES = ['href', 'src', 'srcSet'];

function visit(node: Node, file: string): void {
  if (node.type === 'element' && node.properties) {
    for (const name of ATTRIBUTES) {
      const value = node.properties[name];
      if (typeof value === 'string') node.properties[name] = resolveLink(value, file);
    }
  }
  // HTML written in the Markdown (<picture>, <img>) reaches here as text.
  if (node.type === 'raw' && typeof node.value === 'string') {
    node.value = node.value.replace(
      /\b(src|srcset|href)="([^"]+)"/g,
      (_, name: string, target: string) => `${name}="${resolveLink(target, file)}"`,
    );
  }
  for (const child of node.children ?? []) visit(child, file);
}

export function rewriteRepoLinks() {
  return (tree: Node, file: { path?: string }) => {
    if (!file.path) return;
    const from = relative(rootPath, file.path).split('\\').join('/');
    if (from.startsWith('..')) return;
    visit(tree, from);
  };
}
