import { buildBlockTree, nodeTitle } from './block-tree';
import type { BlockTreeNode, MaruNode } from './types';

function inline(text: string): string {
  return text.replace(/\r?\n/g, ' ').trim();
}

/**
 * Markdown is Maru's migration exit: nested lists restore the block tree,
 * frontmatter keeps the metadata, and `((block-id))` refs survive verbatim.
 */
export function nodeToMarkdown(node: MaruNode): string {
  const lines: string[] = [
    '---',
    `id: ${node.id}`,
    `kind: ${node.kind}`,
    `status: ${node.status}`,
    ...(node.tags.length ? [`tags: [${node.tags.join(', ')}]`] : []),
    `createdAt: ${node.createdAt}`,
    `updatedAt: ${node.updatedAt}`,
    '---',
    '',
    `# ${inline(nodeTitle(node)) || 'Untitled'}`,
    '',
  ];

  const walk = (branches: BlockTreeNode[], depth: number): void => {
    for (const branch of branches) {
      lines.push(`${'  '.repeat(depth)}- ${inline(branch.block.content)}`);
      walk(branch.children, depth + 1);
    }
  };

  walk(buildBlockTree(node, node.id), 0);

  return `${lines.join('\n')}\n`;
}
