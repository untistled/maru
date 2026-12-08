import { describe, expect, it } from 'vitest';
import {
  Journal,
  UndoStack,
  addEdge,
  appendBlock,
  blockPath,
  buildBlockTree,
  createEdge,
  createNode,
  createThread,
  deleteBlock,
  emptyGraph,
  findBlock,
  firstOrder,
  flattenBlockTree,
  childrenOf,
  indentBlock,
  isUlid,
  nodeTitle,
  orderAfter,
  orderBetween,
  outdentBlock,
  parseGraph,
  parseNode,
  pushThreadStep,
  removeEdge,
  serializeGraph,
  serializeNode,
  setNodeTitle,
  setNodeMeta,
  setThreadTakeaway,
  ulidTime,
  updateBlock,
  moveBlock,
  newUlid,
  validateNode,
} from './index';

const AT = '2026-01-01T00:00:00.000Z';

function nodeWithBlocks() {
  let node = createNode({ title: 'Question', at: AT });
  node = appendBlock(node, node.id, 'A', AT);
  node = appendBlock(node, node.id, 'B', AT);
  node = appendBlock(node, node.id, 'C', AT);
  return node;
}

describe('ids', () => {
  it('creates sortable ULIDs with a decodable timestamp', () => {
    const timestamp = 1767225600000;
    const id = newUlid(timestamp);

    expect(id).toHaveLength(26);
    expect(isUlid(id)).toBe(true);
    expect(ulidTime(id)).toBe(timestamp);
  });

  it('creates unique ids', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newUlid()));
    expect(ids.size).toBe(1000);
  });
});

describe('ordering', () => {
  it('generates keys in the expected order', () => {
    const first = firstOrder();
    const last = orderAfter(first);
    const middle = orderBetween(first, last);

    expect(first < middle).toBe(true);
    expect(middle < last).toBe(true);
  });
});

describe('block tree', () => {
  it('creates a root block with the node id', () => {
    const node = createNode({ title: 'Question', at: AT });

    expect(nodeTitle(node)).toBe('Question');
    expect(findBlock(node, node.id)?.parentId).toBeNull();
    expect(node.createdAt).toBe(AT);
  });

  it('appends blocks in fractional order', () => {
    const node = nodeWithBlocks();
    const children = childrenOf(node, node.id);

    expect(children.map((block) => block.content)).toEqual(['A', 'B', 'C']);
    expect(children[0].order < children[1].order).toBe(true);
    expect(children[1].order < children[2].order).toBe(true);
  });

  it('indents a block under its previous sibling and outdents it again', () => {
    let node = nodeWithBlocks();
    const b = childrenOf(node, node.id)[1];
    const a = childrenOf(node, node.id)[0];

    node = indentBlock(node, b.id, AT);
    expect(findBlock(node, b.id)?.parentId).toBe(a.id);
    expect(blockPath(node, b.id).map((block) => block.content)).toEqual(['Question', 'A', 'B']);

    node = outdentBlock(node, b.id, AT);
    expect(findBlock(node, b.id)?.parentId).toBe(node.id);
    expect(blockPath(node, b.id).map((block) => block.content)).toEqual(['Question', 'B']);
  });

  it('rejects moving a block into its own subtree', () => {
    let node = createNode({ title: 'Root', at: AT });
    node = appendBlock(node, node.id, 'A', AT);
    const a = childrenOf(node, node.id)[0];
    node = appendBlock(node, a.id, 'B', AT);
    const b = childrenOf(node, a.id)[0];

    expect(() => moveBlock(node, a.id, b.id, undefined, AT)).toThrow(/own subtree/);
  });

  it('moves a block under a new parent', () => {
    let node = nodeWithBlocks();
    const [a, b] = childrenOf(node, node.id);

    node = moveBlock(node, b.id, a.id, undefined, AT);

    expect(findBlock(node, b.id)?.parentId).toBe(a.id);
    expect(childrenOf(node, a.id).map((block) => block.content)).toEqual(['B']);
  });

  it('tombstones a block and its descendants', () => {
    let node = createNode({ title: 'Root', at: AT });
    node = appendBlock(node, node.id, 'A', AT);
    const a = childrenOf(node, node.id)[0];
    node = appendBlock(node, a.id, 'B', AT);
    const b = childrenOf(node, a.id)[0];

    node = deleteBlock(node, a.id, AT);

    expect(findBlock(node, a.id)?.deletedAt).toBe(AT);
    expect(findBlock(node, b.id)?.deletedAt).toBe(AT);
    expect(childrenOf(node, node.id)).toEqual([]);
    expect(() => deleteBlock(node, node.id, AT)).toThrow(/root block/);
  });

  it('updates content and title', () => {
    let node = createNode({ title: 'Old', at: AT });
    node = setNodeTitle(node, 'New', AT);
    node = appendBlock(node, node.id, 'Body', AT);
    const body = childrenOf(node, node.id)[0];
    node = updateBlock(node, body.id, { content: 'Updated' }, AT);

    expect(nodeTitle(node)).toBe('New');
    expect(findBlock(node, body.id)?.content).toBe('Updated');
    expect(() => updateBlock(node, node.id, { collapsed: true }, AT)).toThrow(/root block/);
  });

  it('builds and flattens a block tree', () => {
    let node = createNode({ title: 'Root', at: AT });
    node = appendBlock(node, node.id, 'A', AT);
    const a = childrenOf(node, node.id)[0];
    node = appendBlock(node, a.id, 'B', AT);

    const tree = buildBlockTree(node, node.id);
    expect(tree.map((branch) => branch.block.content)).toEqual(['A']);
    expect(tree[0].children.map((branch) => branch.block.content)).toEqual(['B']);
    expect(flattenBlockTree(tree).map((block) => block.content)).toEqual(['A', 'B']);
  });
});

describe('undo stack', () => {
  it('undoes and redoes snapshots', () => {
    const stack = new UndoStack({ value: 0 });

    stack.commit({ value: 1 }, 'one');
    stack.commit({ value: 2 }, 'two');

    expect(stack.canUndo).toBe(true);
    expect(stack.undoLabel).toBe('two');
    expect(stack.undo()).toEqual({ value: 1 });
    expect(stack.undo()).toEqual({ value: 0 });
    expect(stack.canUndo).toBe(false);
    expect(stack.redo()).toEqual({ value: 1 });
    expect(stack.redo()).toEqual({ value: 2 });
  });

  it('clears redo when committing after undo', () => {
    const stack = new UndoStack({ value: 0 });
    stack.commit({ value: 1 });
    stack.undo();
    stack.commit({ value: 2 });

    expect(stack.canRedo).toBe(false);
  });

  it('respects the history limit', () => {
    const stack = new UndoStack({ value: 0 }, 3);
    for (let index = 1; index <= 5; index += 1) {
      stack.commit({ value: index });
    }

    expect(stack.undo()).toEqual({ value: 4 });
    expect(stack.undo()).toEqual({ value: 3 });
    expect(stack.undo()).toEqual({ value: 2 });
    expect(stack.canUndo).toBe(false);
  });
});

describe('journal', () => {
  it('appends and serializes entries', () => {
    const journal = new Journal();
    journal.append('node.create', { id: 'n1' }, AT);
    journal.append('block.update', { id: 'b1' }, AT);

    expect(journal.size).toBe(2);
    expect(journal.all[0].type).toBe('node.create');

    const parsed = Journal.fromJSONL(journal.toJSONL());
    expect(parsed.size).toBe(2);
    expect(parsed.all[1].payload).toEqual({ id: 'b1' });
  });

  it('trims old entries to the limit', () => {
    const journal = new Journal(2);
    journal.append('a', {}, AT);
    journal.append('b', {}, AT);
    journal.append('c', {}, AT);

    expect(journal.all.map((entry) => entry.type)).toEqual(['b', 'c']);
  });

  it('rejects malformed entries', () => {
    expect(() => Journal.fromJSONL('{"type":"x"}')).toThrow(/Invalid/);
  });
});

describe('serialization', () => {
  it('round-trips a node document', () => {
    const node = nodeWithBlocks();
    const parsed = parseNode(serializeNode(node));

    expect(parsed).toEqual(node);
  });

  it('validates the root block', () => {
    const node = nodeWithBlocks();
    node.blocks = node.blocks.map((block) =>
      block.id === node.id ? { ...block, id: 'other' } : block,
    );

    expect(() => validateNode(node)).toThrow(/root block/);
  });

  it('rejects duplicate block ids', () => {
    const node = nodeWithBlocks();
    node.blocks[1] = { ...node.blocks[1], id: node.id };

    expect(() => validateNode(node)).toThrow(/Duplicate/);
  });

  it('rejects missing parents', () => {
    const node = nodeWithBlocks();
    node.blocks[1] = { ...node.blocks[1], parentId: 'missing' };

    expect(() => validateNode(node)).toThrow(/missing parent/);
  });

  it('round-trips graph metadata', () => {
    const graph = setNodeMeta(emptyGraph(), 'n1', { pinned: true });
    const parsed = parseGraph(serializeGraph(graph));

    expect(parsed.nodes['n1'].pinned).toBe(true);
  });
});

describe('graph helpers', () => {
  it('creates and removes edges', () => {
    const edge = createEdge({
      from: 'a',
      to: 'b',
      type: 'relates',
      at: AT,
    });
    const graph = addEdge(emptyGraph(), edge);

    expect(graph.edges).toHaveLength(1);
    expect(removeEdge(graph, edge.id).edges).toHaveLength(0);
    expect(() => createEdge({ from: 'a', to: 'a', type: 'relates' })).toThrow(/itself/);
  });

  it('builds thread paths without duplicate steps', () => {
    let thread = createThread('a', 'Thread', AT);
    thread = pushThreadStep(thread, 'a', 'focus', AT);
    thread = pushThreadStep(thread, 'b', 'focus', AT);

    expect(thread.currentPath).toEqual(['a', 'b']);
    expect(thread.history).toHaveLength(2);

    thread = setThreadTakeaway(thread, 'done', AT);
    expect(thread.takeaway).toBe('done');
  });
});
