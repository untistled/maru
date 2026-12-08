import { describe, expect, it } from 'vitest';
import { appendBlock, childrenOf, createNode, findBlock } from '../core/block-tree';
import { isUlid } from '../core/ids';
import type { MaruNode } from '../core/types';
import { docToNode, inlineToText, nodeToDoc } from './node-doc';

const AT = '2026-01-01T00:00:00.000Z';
const AT2 = '2026-01-02T00:00:00.000Z';
const AT3 = '2026-01-03T00:00:00.000Z';

function sampleNode(): MaruNode {
  let node = createNode({ title: 'Question', at: AT });
  node = appendBlock(node, node.id, 'A', AT);
  const a = childrenOf(node, node.id)[0];
  node = appendBlock(node, a.id, 'A1', AT);
  node = appendBlock(node, node.id, 'B', AT);
  return node;
}

describe('nodeToDoc', () => {
  it('flattens the block tree depth-first with indent attrs', () => {
    const node = sampleNode();
    const doc = nodeToDoc(node);

    expect(doc.type).toBe('doc');
    expect(doc.content.map((block) => block.attrs?.['indent'])).toEqual([0, 1, 0]);
    expect(doc.content.map((block) => block.content?.[0]?.text ?? '')).toEqual(['A', 'A1', 'B']);
    expect(doc.content.every((block) => isUlid(String(block.attrs?.['id'])))).toBe(true);
  });

  it('adds an empty placeholder block for an empty node', () => {
    const node = createNode({ title: 'Empty', at: AT });
    const doc = nodeToDoc(node);

    expect(doc.content).toHaveLength(1);
    expect(doc.content[0].attrs?.['id']).toBeNull();
  });
});

describe('docToNode', () => {
  it('rebuilds parent/order from indent and preserves ids', () => {
    const node = sampleNode();
    const doc = nodeToDoc(node);
    const rebuilt = docToNode(node, doc, AT2);

    const roots = childrenOf(rebuilt, rebuilt.id);
    expect(roots.map((block) => block.content)).toEqual(['A', 'B']);
    expect(childrenOf(rebuilt, roots[0].id).map((block) => block.content)).toEqual(['A1']);
    expect(findBlock(rebuilt, roots[0].id)?.parentId).toBe(rebuilt.id);
    expect(rebuilt.updatedAt).toBe(AT2);
  });

  it('updates the title when provided', () => {
    const node = sampleNode();
    const rebuilt = docToNode(node, nodeToDoc(node), AT2, 'Renamed');

    expect(rebuilt.blocks[0].content).toBe('Renamed');
    expect(findBlock(rebuilt, rebuilt.id)?.content).toBe('Renamed');
  });

  it('tombstones blocks removed from the editor', () => {
    const node = sampleNode();
    const doc = nodeToDoc(node);
    const b = childrenOf(node, node.id).find((block) => block.content === 'B')!;
    const withoutB = {
      ...doc,
      content: doc.content.filter((block) => block.attrs?.['id'] !== b.id),
    };

    const rebuilt = docToNode(node, withoutB, AT3);

    expect(findBlock(rebuilt, b.id)?.deletedAt).toBe(AT3);
    expect(childrenOf(rebuilt, rebuilt.id).map((block) => block.content)).toEqual(['A']);
  });

  it('assigns ids to new blocks', () => {
    const node = createNode({ title: 'Root', at: AT });
    const doc = {
      type: 'doc' as const,
      content: [
        {
          type: 'block',
          attrs: { id: null, indent: 0, collapsed: false },
          content: [{ type: 'text', text: 'New' }],
        },
      ],
    };

    const rebuilt = docToNode(node, doc, AT2);
    const added = childrenOf(rebuilt, rebuilt.id)[0];

    expect(added.content).toBe('New');
    expect(isUlid(added.id)).toBe(true);
  });

  it('preserves inline JSON and derives searchable text', () => {
    let node = createNode({ title: 'Root', at: AT });
    node = appendBlock(node, node.id, 'Placeholder', AT);
    const block = childrenOf(node, node.id)[0];
    const inline = [
      { type: 'text', text: 'Hello ', marks: [{ type: 'bold' }] },
      { type: 'blockRef', attrs: { id: 'ref-1' } },
    ];

    node = {
      ...node,
      blocks: node.blocks.map((candidate) =>
        candidate.id === block.id
          ? { ...candidate, content: 'Hello ((ref-1))', inline }
          : candidate,
      ),
    };

    const doc = nodeToDoc(node);
    const rebuilt = docToNode(node, doc, AT2);
    const rebuiltBlock = childrenOf(rebuilt, rebuilt.id)[0];

    expect(doc.content[0].content).toEqual(inline);
    expect(rebuiltBlock.inline).toEqual(inline);
    expect(rebuiltBlock.content).toBe('Hello ((ref-1))');
  });
});

describe('inlineToText', () => {
  it('renders atoms and hard breaks', () => {
    expect(
      inlineToText([
        { type: 'text', text: 'A' },
        { type: 'hardBreak' },
        { type: 'nodeLink', attrs: { id: 'n1', title: 'Node' } },
      ]),
    ).toBe('A\n[[Node]]');
  });
});
