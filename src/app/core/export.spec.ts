import { appendBlock, createNode } from './block-tree';
import { nodeToMarkdown } from './export';

describe('nodeToMarkdown', () => {
  it('renders a node as nested lists under the root title', () => {
    let node = createNode({
      title: '为什么我总是在开始前就放弃？',
      id: 'n1',
      at: '2026-01-01T00:00:00.000Z',
    });
    node = appendBlock(node, node.id, '害怕做得不够好', '2026-01-01T00:00:00.000Z', 'b1');
    node = appendBlock(node, 'b1', '完美主义', '2026-01-01T00:00:00.000Z', 'b2');
    node = appendBlock(node, node.id, '大学评价体系', '2026-01-01T00:00:00.000Z', 'b3');

    const markdown = nodeToMarkdown(node);

    expect(markdown).toContain('id: n1');
    expect(markdown).toContain('kind: thought');
    expect(markdown).toContain('# 为什么我总是在开始前就放弃？');
    expect(markdown).toContain('- 害怕做得不够好\n  - 完美主义');
    expect(markdown).toContain('- 大学评价体系');
  });

  it('keeps block references and collapses newlines inside a list item', () => {
    let node = createNode({ title: '引用', id: 'n1', at: '2026-01-01T00:00:00.000Z' });
    node = appendBlock(
      node,
      node.id,
      '这让我想起 ((01J0000000000000000000000))\n下一行',
      '2026-01-01T00:00:00.000Z',
      'b1',
    );

    const markdown = nodeToMarkdown(node);

    expect(markdown).toContain('- 这让我想起 ((01J0000000000000000000000)) 下一行');
  });
});
