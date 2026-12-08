import { createBlock, descendantIds, findBlock } from './block-tree';
import { nowIso } from './ids';
import { firstOrder } from './ordering';
import type { Block, MaruNode, NodeKind } from './types';

export interface Promotion {
  source: MaruNode;
  promoted: MaruNode;
  /** The new block that holds `((blockId))` where the promoted block used to be. */
  linkBlockId: string;
}

/**
 * Promotes a block (and its subtree) into a node of its own.
 *
 * The promoted block becomes the new node's root, keeping its id, so existing
 * `((id))` references keep resolving. The source node gets a fresh link block
 * in the same slot; the subtree is removed, not tombstoned, because its ids
 * continue to exist in the new node.
 */
export function promoteBlock(
  node: MaruNode,
  blockId: string,
  at: string = nowIso(),
  kind: NodeKind = 'thought',
): Promotion {
  const block = findBlock(node, blockId);

  if (!block || block.deletedAt) {
    throw new Error(`Unknown block: ${blockId}`);
  }

  if (block.id === node.id || block.parentId === null) {
    throw new Error('The root block cannot be promoted');
  }

  const movingIds = new Set([blockId, ...descendantIds(node, blockId)]);
  const moved = node.blocks.filter((candidate) => movingIds.has(candidate.id));

  const promoted: MaruNode = {
    id: block.id,
    kind,
    status: 'active',
    tags: [],
    blocks: [
      {
        ...block,
        parentId: null,
        order: firstOrder(),
        updatedAt: at,
      },
      ...moved.filter((candidate) => candidate.id !== blockId),
    ],
    lastTouchedAt: at,
    createdAt: block.createdAt,
    updatedAt: at,
  };

  const link: Block = {
    ...createBlock({ parentId: block.parentId, content: `((${blockId}))`, at }),
    order: block.order,
    inline: [{ type: 'blockRef', attrs: { id: blockId } }],
  };

  const source: MaruNode = {
    ...node,
    blocks: [...node.blocks.filter((candidate) => !movingIds.has(candidate.id)), link],
    lastTouchedAt: at,
    updatedAt: at,
  };

  return { source, promoted, linkBlockId: link.id };
}
