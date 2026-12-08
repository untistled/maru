import { appendBlock, createNode } from './block-tree';
import { promoteBlock } from './promote';
import { validateNode } from './serialization';

const AT = '2026-01-01T00:00:00.000Z';

function sample() {
  let node = createNode({ title: 'A', id: 'n1', at: AT });
  node = appendBlock(node, 'n1', 'B', AT, 'b1');
  node = appendBlock(node, 'b1', 'C', AT, 'c1');
  node = appendBlock(node, 'n1', 'D', AT, 'd1');
  return node;
}

describe('promoteBlock', () => {
  it('turns a block into a node and leaves a link in the source', () => {
    const node = sample();
    const { source, promoted, linkBlockId } = promoteBlock(node, 'b1', '2026-01-02T00:00:00.000Z');

    expect(promoted.id).toBe('b1');
    expect(promoted.blocks[0].parentId).toBeNull();
    expect(promoted.blocks[0].order).toBe('a0');
    expect(promoted.blocks.map((block) => block.id)).toEqual(['b1', 'c1']);
    expect(promoted.blocks[1].parentId).toBe('b1');
    expect(promoted.createdAt).toBe(AT);

    const link = source.blocks.find((block) => block.id === linkBlockId);
    expect(link?.parentId).toBe('n1');
    expect(link?.order).toBe('a0');
    expect(link?.content).toBe('((b1))');
    expect(link?.inline).toEqual([{ type: 'blockRef', attrs: { id: 'b1' } }]);

    expect(source.blocks.some((block) => block.id === 'b1')).toBe(false);
    expect(source.blocks.some((block) => block.id === 'c1')).toBe(false);
    expect(source.blocks.some((block) => block.id === 'd1')).toBe(true);

    expect(() => validateNode(source)).not.toThrow();
    expect(() => validateNode(promoted)).not.toThrow();
  });

  it('rejects the root block', () => {
    expect(() => promoteBlock(sample(), 'n1')).toThrow(/root block/);
  });

  it('rejects unknown and deleted blocks', () => {
    const node = sample();
    expect(() => promoteBlock(node, 'missing')).toThrow(/Unknown block/);

    const deleted = {
      ...node,
      blocks: node.blocks.map((block) => (block.id === 'b1' ? { ...block, deletedAt: AT } : block)),
    };
    expect(() => promoteBlock(deleted, 'b1')).toThrow(/Unknown block/);
  });
});
