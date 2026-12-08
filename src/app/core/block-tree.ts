import { newUlid, nowIso } from './ids';
import { compareOrders, firstOrder, orderAfter, orderBetween } from './ordering';
import type { Block, BlockTreeNode, MaruNode, NodeKind, NodeStatus } from './types';

export interface CreateNodeInput {
  title: string;
  kind?: NodeKind;
  status?: NodeStatus;
  id?: string;
  at?: string;
}

export interface CreateBlockInput {
  parentId: string;
  content: string;
  id?: string;
  at?: string;
}

function touch(node: MaruNode, at: string): MaruNode {
  return { ...node, updatedAt: at };
}

export function findBlock(node: MaruNode, blockId: string): Block | undefined {
  return node.blocks.find((block) => block.id === blockId);
}

function requireBlock(node: MaruNode, blockId: string): Block {
  const block = findBlock(node, blockId);
  if (!block || block.deletedAt) {
    throw new Error(`Unknown block: ${blockId}`);
  }
  return block;
}

export function createNode(input: CreateNodeInput): MaruNode {
  const at = input.at ?? nowIso();
  const id = input.id ?? newUlid();
  const root: Block = {
    id,
    parentId: null,
    order: firstOrder(),
    content: input.title,
    type: 'text',
    collapsed: false,
    createdAt: at,
    updatedAt: at,
  };

  return {
    id,
    kind: input.kind ?? 'thought',
    status: input.status ?? 'active',
    tags: [],
    blocks: [root],
    lastTouchedAt: at,
    createdAt: at,
    updatedAt: at,
  };
}

export function rootBlockOf(node: MaruNode): Block {
  const root = node.blocks.find((block) => block.id === node.id && block.parentId === null);

  if (!root) {
    throw new Error(`Node ${node.id} has no root block`);
  }

  return root;
}

export function nodeTitle(node: MaruNode): string {
  return rootBlockOf(node).content;
}

export function setNodeTitle(node: MaruNode, title: string, at: string = nowIso()): MaruNode {
  return {
    ...node,
    blocks: node.blocks.map((block) =>
      block.id === node.id ? { ...block, content: title, updatedAt: at } : block,
    ),
    updatedAt: at,
  };
}

export function childrenOf(node: MaruNode, parentId: string, includeDeleted = false): Block[] {
  return node.blocks
    .filter((block) => block.parentId === parentId && (includeDeleted || !block.deletedAt))
    .sort((a, b) => compareOrders(a.order, b.order));
}

export function nextOrderForParent(node: MaruNode, parentId: string): string {
  const children = childrenOf(node, parentId);
  return orderAfter(children.at(-1)?.order ?? null);
}

export function createBlock(input: CreateBlockInput): Block {
  const at = input.at ?? nowIso();

  return {
    id: input.id ?? newUlid(),
    parentId: input.parentId,
    order: firstOrder(),
    content: input.content,
    type: 'text',
    collapsed: false,
    createdAt: at,
    updatedAt: at,
  };
}

export function appendBlock(
  node: MaruNode,
  parentId: string,
  content: string,
  at: string = nowIso(),
  id?: string,
): MaruNode {
  requireBlock(node, parentId);

  const block = createBlock({
    parentId,
    content,
    at,
    id,
  });
  block.order = nextOrderForParent(node, parentId);

  return {
    ...node,
    blocks: [...node.blocks, block],
    updatedAt: at,
  };
}

export function updateBlock(
  node: MaruNode,
  blockId: string,
  patch: Partial<Pick<Block, 'content' | 'collapsed'>>,
  at: string = nowIso(),
): MaruNode {
  const block = requireBlock(node, blockId);

  if (block.parentId === null && patch.collapsed !== undefined) {
    throw new Error('The root block cannot be collapsed');
  }

  return {
    ...node,
    blocks: node.blocks.map((current) =>
      current.id === blockId ? { ...current, ...patch, updatedAt: at } : current,
    ),
    updatedAt: at,
  };
}

export function descendantIds(node: MaruNode, blockId: string): string[] {
  const result: string[] = [];
  const queue = [blockId];

  while (queue.length) {
    const current = queue.shift() as string;

    for (const block of node.blocks) {
      if (block.parentId === current) {
        result.push(block.id);
        queue.push(block.id);
      }
    }
  }

  return result;
}

export function isDescendant(node: MaruNode, candidateId: string, ancestorId: string): boolean {
  let current = findBlock(node, candidateId);

  while (current?.parentId) {
    if (current.parentId === ancestorId) {
      return true;
    }
    current = findBlock(node, current.parentId);
  }

  return false;
}

export function moveBlock(
  node: MaruNode,
  blockId: string,
  newParentId: string,
  newOrder?: string,
  at: string = nowIso(),
): MaruNode {
  if (blockId === node.id) {
    throw new Error('The root block cannot be moved');
  }

  requireBlock(node, blockId);
  requireBlock(node, newParentId);

  if (newParentId === blockId || isDescendant(node, newParentId, blockId)) {
    throw new Error('A block cannot be moved inside its own subtree');
  }

  const lastChildOrder = childrenOf(node, newParentId)
    .filter((block) => block.id !== blockId)
    .at(-1)?.order;

  const order = newOrder ?? orderAfter(lastChildOrder ?? null);

  return {
    ...node,
    blocks: node.blocks.map((block) =>
      block.id === blockId ? { ...block, parentId: newParentId, order, updatedAt: at } : block,
    ),
    updatedAt: at,
  };
}

export function deleteBlock(node: MaruNode, blockId: string, at: string = nowIso()): MaruNode {
  if (blockId === node.id) {
    throw new Error('The root block cannot be deleted');
  }

  requireBlock(node, blockId);

  const removed = new Set([blockId, ...descendantIds(node, blockId)]);

  return {
    ...node,
    blocks: node.blocks.map((block) =>
      removed.has(block.id) ? { ...block, deletedAt: block.deletedAt ?? at, updatedAt: at } : block,
    ),
    updatedAt: at,
  };
}

export function indentBlock(node: MaruNode, blockId: string, at: string = nowIso()): MaruNode {
  if (blockId === node.id) {
    return node;
  }

  const block = requireBlock(node, blockId);
  if (!block.parentId) {
    return node;
  }

  const siblings = childrenOf(node, block.parentId);
  const index = siblings.findIndex((candidate) => candidate.id === blockId);
  const previous = index > 0 ? siblings[index - 1] : undefined;

  if (!previous) {
    return node;
  }

  return moveBlock(
    node,
    blockId,
    previous.id,
    orderAfter(childrenOf(node, previous.id).at(-1)?.order ?? null),
    at,
  );
}

export function outdentBlock(node: MaruNode, blockId: string, at: string = nowIso()): MaruNode {
  if (blockId === node.id) {
    return node;
  }

  const block = requireBlock(node, blockId);
  if (!block.parentId) {
    return node;
  }

  const parent = requireBlock(node, block.parentId);
  if (!parent.parentId) {
    return node;
  }

  const parentSiblings = childrenOf(node, parent.parentId);
  const parentIndex = parentSiblings.findIndex((candidate) => candidate.id === parent.id);
  const next = parentSiblings[parentIndex + 1];

  const order = next ? orderBetween(parent.order, next.order) : orderAfter(parent.order);

  return moveBlock(node, blockId, parent.parentId, order, at);
}

export function blockPath(node: MaruNode, blockId: string): Block[] {
  const path: Block[] = [];
  let current: Block | undefined = requireBlock(node, blockId);

  while (current) {
    path.unshift(current);
    current = current.parentId ? findBlock(node, current.parentId) : undefined;
  }

  return path;
}

export function buildBlockTree(node: MaruNode, parentId: string): BlockTreeNode[] {
  return childrenOf(node, parentId).map((block) => ({
    block,
    children: buildBlockTree(node, block.id),
  }));
}

export function flattenBlockTree(tree: BlockTreeNode[]): Block[] {
  const result: Block[] = [];

  for (const branch of tree) {
    result.push(branch.block, ...flattenBlockTree(branch.children));
  }

  return result;
}

export function childIds(node: MaruNode, parentId: string): string[] {
  return childrenOf(node, parentId).map((block) => block.id);
}
