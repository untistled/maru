import { appendBlock, childrenOf, createNode } from './block-tree';
import { ensureUniqueNodeId, jsonToNode, markdownToNode, parseMarkdown } from './import';
import { nodeToMarkdown } from './export';
import { toNodeFile } from './serialization';

const AT = '2026-01-01T00:00:00.000Z';

describe('markdown import', () => {
  it('reads frontmatter, title and nested lists', () => {
    const parsed = parseMarkdown(`---
kind: question
status: parked
tags: [a, b]
---

# 标题

- 一
  - 一·一
- 二
`);

    expect(parsed.title).toBe('标题');
    expect(parsed.kind).toBe('question');
    expect(parsed.status).toBe('parked');
    expect(parsed.tags).toEqual(['a', 'b']);
    expect(parsed.blocks).toEqual([
      { indent: 0, content: '一' },
      { indent: 1, content: '一·一' },
      { indent: 0, content: '二' },
    ]);
  });

  it('builds a node whose blocks keep the list nesting', () => {
    const node = markdownToNode('# 根\n\n- 一\n  - 一·一\n- 二\n', AT);
    const top = childrenOf(node, node.id);

    expect(node.blocks[0].content).toBe('根');
    expect(top.map((block) => block.content)).toEqual(['一', '二']);
    expect(childrenOf(node, top[0].id).map((block) => block.content)).toEqual(['一·一']);
  });

  it('round-trips an exported node', () => {
    let original = createNode({ title: '根', id: 'n1', at: AT });
    original = appendBlock(original, 'n1', '一', AT, 'b1');
    original = appendBlock(original, 'b1', '一·一', AT, 'b2');
    original = appendBlock(original, 'n1', '二', AT, 'b3');

    const imported = markdownToNode(nodeToMarkdown(original), AT);
    const top = childrenOf(imported, imported.id);

    expect(imported.blocks[0].content).toBe('根');
    expect(top.map((block) => block.content)).toEqual(['一', '二']);
    expect(childrenOf(imported, top[0].id).map((block) => block.content)).toEqual(['一·一']);
  });

  it('turns ((id)) into a blockRef atom', () => {
    const ref = `01J${'0'.repeat(23)}`;
    const node = markdownToNode(`# T\n\n- 见 ((${ref})) 后\n`, AT);
    const block = childrenOf(node, node.id)[0];

    expect(block.content).toBe(`见 ((${ref})) 后`);
    expect(block.inline).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'blockRef', attrs: { id: ref } },
      { type: 'text', text: ' 后' },
    ]);
  });
});

describe('json import', () => {
  it('accepts a node file and clears its tombstone', () => {
    const node = createNode({ title: 'J', id: 'j1', at: AT });
    const parsed = jsonToNode(JSON.stringify({ ...toNodeFile(node), deletedAt: AT }), AT);

    expect(parsed.id).toBe('j1');
    expect(parsed.blocks[0].content).toBe('J');
    expect(parsed.deletedAt).toBeUndefined();
  });

  it('remaps the root id when it already exists', () => {
    const node = createNode({ title: 'J', id: 'j1', at: AT });
    const remapped = ensureUniqueNodeId(node, new Set(['j1']));

    expect(remapped.id).not.toBe('j1');
    expect(remapped.blocks[0].id).toBe(remapped.id);
    expect(remapped.blocks[0].content).toBe('J');
  });
});
