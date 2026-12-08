import { childrenOf, rootBlockOf } from '../core/block-tree';
import { newUlid, nowIso } from '../core/ids';
import { orderAfter } from '../core/ordering';
import type { Block, MaruNode } from '../core/types';

export interface TiptapNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: TiptapNode[];
  text?: string;
  marks?: unknown[];
}

export interface TiptapDoc {
  type: 'doc';
  content: TiptapNode[];
}

function clampIndent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.min(6, Math.max(0, Math.floor(value)));
}

function inlineFor(block: Block): TiptapNode[] {
  if (Array.isArray(block.inline) && block.inline.length > 0) {
    return block.inline as TiptapNode[];
  }

  if (block.content) {
    return [{ type: 'text', text: block.content }];
  }

  return [];
}

export function inlineToText(content: TiptapNode[] | undefined): string {
  if (!content?.length) {
    return '';
  }

  let text = '';

  for (const node of content) {
    if (node.type === 'text') {
      text += node.text ?? '';
      continue;
    }

    if (node.type === 'hardBreak') {
      text += '\n';
      continue;
    }

    if (node.type === 'blockRef') {
      text += `((${String(node.attrs?.['id'] ?? '?')}))`;
      continue;
    }

    if (node.type === 'nodeLink') {
      const title = node.attrs?.['title'] ?? node.attrs?.['id'] ?? '?';
      text += `[[${String(title)}]]`;
      continue;
    }

    if (node.content?.length) {
      text += inlineToText(node.content);
    }
  }

  return text;
}

/**
 * Flatten the node's block tree into the editor's depth-first block list.
 * The editor only edits children of the root; the root block is the title.
 */
export function nodeToDoc(node: MaruNode): TiptapDoc {
  const blocks: TiptapNode[] = [];

  const walk = (parentId: string, depth: number): void => {
    for (const block of childrenOf(node, parentId)) {
      blocks.push({
        type: 'block',
        attrs: {
          id: block.id,
          indent: depth,
          collapsed: block.collapsed,
        },
        content: inlineFor(block),
      });
      walk(block.id, depth + 1);
    }
  };

  walk(node.id, 0);

  if (blocks.length === 0) {
    blocks.push({
      type: 'block',
      attrs: { id: null, indent: 0, collapsed: false },
      content: [],
    });
  }

  return { type: 'doc', content: blocks };
}

/**
 * Convert the editor's flat block list (with indent) back into the Node's
 * parentId/order tree. Missing blocks are tombstoned instead of dropped.
 */
export function docToNode(
  node: MaruNode,
  doc: TiptapDoc,
  at: string = nowIso(),
  title?: string,
): MaruNode {
  const previous = new Map(node.blocks.map((block) => [block.id, block]));
  const root = rootBlockOf(node);
  const rootBlock: Block = {
    ...root,
    content: title ?? root.content,
    updatedAt: at,
  };

  const lastAtIndent: (string | null)[] = [];
  const orderByParent = new Map<string, string | null>();
  const seen = new Set<string>();
  const nextBlocks: Block[] = [];

  for (const raw of doc.content ?? []) {
    if (raw.type !== 'block') {
      continue;
    }

    let id = typeof raw.attrs?.['id'] === 'string' && raw.attrs['id'] ? raw.attrs['id'] : newUlid();

    if (seen.has(id)) {
      id = newUlid();
    }

    const indent = clampIndent(Number(raw.attrs?.['indent'] ?? 0));
    const parentId = indent === 0 ? node.id : (lastAtIndent[indent - 1] ?? node.id);

    lastAtIndent[indent] = id;
    lastAtIndent.length = indent + 1;

    const lastOrder = orderByParent.get(parentId) ?? null;
    const order = orderAfter(lastOrder);
    orderByParent.set(parentId, order);

    const before = previous.get(id);
    const inline = Array.isArray(raw.content) ? raw.content : [];

    nextBlocks.push({
      id,
      parentId,
      order,
      content: inlineToText(raw.content),
      inline,
      type: 'text',
      collapsed: Boolean(raw.attrs?.['collapsed']),
      createdAt: before?.createdAt ?? at,
      updatedAt: at,
    });
    seen.add(id);
  }

  for (const block of node.blocks) {
    if (block.id === node.id || block.deletedAt || seen.has(block.id)) {
      continue;
    }

    nextBlocks.push({
      ...block,
      deletedAt: at,
      updatedAt: at,
    });
  }

  return {
    ...node,
    blocks: [rootBlock, ...nextBlocks],
    lastTouchedAt: at,
    updatedAt: at,
  };
}
