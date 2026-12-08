export interface OutlineBlock {
  indent: number;
  collapsed: boolean;
}

export type DropPosition = 'before' | 'after' | 'inside';

export interface OutlineItem {
  id: string;
  indent: number;
}

const MAX_INDENT = 6;

/**
 * The editor is a flat list with an indent, so "collapsed" means: hide every
 * following block whose indent is deeper than the collapsed one. The first
 * block at the same or shallower indent ends the range.
 */
export function hiddenByCollapse(blocks: OutlineBlock[]): boolean[] {
  const hidden: boolean[] = [];
  let collapsedIndent = -1;

  for (const block of blocks) {
    if (collapsedIndent >= 0 && block.indent > collapsedIndent) {
      hidden.push(true);
      continue;
    }

    hidden.push(false);
    collapsedIndent = block.collapsed ? block.indent : -1;
  }

  return hidden;
}

export interface OutlineMove<T extends OutlineItem> {
  order: T[];
  indents: Map<string, number>;
}

/**
 * Moves a flat-list block together with its subtree (all following blocks with
 * a deeper indent). Returns the new order and adjusted indents, or null when
 * the move is invalid (no target, self, or into its own subtree).
 */
export function moveOutline<T extends OutlineItem>(
  blocks: T[],
  draggedId: string,
  targetId: string,
  position: DropPosition,
): OutlineMove<T> | null {
  const start = blocks.findIndex((block) => block.id === draggedId);
  if (start < 0) {
    return null;
  }

  let end = start + 1;
  while (end < blocks.length && blocks[end].indent > blocks[start].indent) {
    end += 1;
  }

  const targetIndex = blocks.findIndex((block) => block.id === targetId);
  if (targetIndex < 0 || (targetIndex >= start && targetIndex < end)) {
    return null;
  }

  const dragged = blocks[start];
  const subtree = blocks.slice(start, end);
  const rest = [...blocks.slice(0, start), ...blocks.slice(end)];

  const targetAfterRemoval = rest.findIndex((block) => block.id === targetId);
  if (targetAfterRemoval < 0) {
    return null;
  }

  const targetIndent = rest[targetAfterRemoval].indent;
  let insertAt: number;
  let baseIndent: number;

  if (position === 'before') {
    insertAt = targetAfterRemoval;
    baseIndent = targetIndent;
  } else {
    let after = targetAfterRemoval + 1;
    while (after < rest.length && rest[after].indent > targetIndent) {
      after += 1;
    }

    insertAt = after;
    baseIndent = position === 'inside' ? targetIndent + 1 : targetIndent;
  }

  const delta = baseIndent - dragged.indent;
  const indents = new Map<string, number>();
  const moved = subtree.map((block) => {
    const indent = Math.max(0, Math.min(MAX_INDENT, block.indent + delta));
    indents.set(block.id, indent);
    return { ...block, indent };
  });

  return {
    order: [...rest.slice(0, insertAt), ...moved, ...rest.slice(insertAt)],
    indents,
  };
}
