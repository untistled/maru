import { fromNodeFile } from './serialization';
import { newUlid, nowIso } from './ids';
import { firstOrder, orderAfter } from './ordering';
import type { Block, MaruNode, NodeFile, NodeKind, NodeStatus } from './types';

const MAX_INDENT = 6;
const REF_PATTERN = /\(\(([0-9A-HJKMNP-TV-Z]{26})\)\)/g;

export interface ParsedMarkdown {
  title: string;
  blocks: { indent: number; content: string }[];
  kind: NodeKind;
  status: NodeStatus;
  tags: string[];
}

function parseTags(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function inlineFor(content: string): unknown[] | undefined {
  const matches = [...content.matchAll(REF_PATTERN)];

  if (!matches.length) {
    return undefined;
  }

  const nodes: unknown[] = [];
  let cursor = 0;

  for (const match of matches) {
    const index = match.index ?? 0;

    if (index > cursor) {
      nodes.push({ type: 'text', text: content.slice(cursor, index) });
    }

    nodes.push({ type: 'blockRef', attrs: { id: match[1] } });
    cursor = index + match[0].length;
  }

  if (cursor < content.length) {
    nodes.push({ type: 'text', text: content.slice(cursor) });
  }

  return nodes;
}

/**
 * Reads the subset of Markdown that Maru exports (and most outliners produce):
 * optional frontmatter, one `#` title, nested `-` lists, and plain paragraphs.
 */
export function parseMarkdown(text: string): ParsedMarkdown {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let index = 0;
  const meta: Record<string, string> = {};

  if (lines[0]?.trim() === '---') {
    index = 1;

    while (index < lines.length && lines[index].trim() !== '---') {
      const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[index]);

      if (match) {
        meta[match[1]] = match[2].trim();
      }

      index += 1;
    }

    index += 1;
  }

  let title = '';
  const blocks: ParsedMarkdown['blocks'] = [];

  for (; index < lines.length; index += 1) {
    const line = lines[index];

    if (!line.trim()) {
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);

    if (heading) {
      if (!title && heading[1].length === 1) {
        title = heading[2].trim();
      } else {
        blocks.push({ indent: 0, content: heading[2].trim() });
      }
      continue;
    }

    const item = /^(\s*)[-*+]\s+(.*)$/.exec(line);

    if (item) {
      const spaces = item[1].replace(/\t/g, '  ').length;
      blocks.push({
        indent: Math.min(MAX_INDENT, Math.floor(spaces / 2)),
        content: item[2].trim(),
      });
      continue;
    }

    blocks.push({ indent: 0, content: line.trim() });
  }

  if (!title) {
    title = blocks.shift()?.content ?? '导入的想法';
  }

  const kind = meta['kind'];
  const status = meta['status'];

  return {
    title,
    blocks,
    kind: kind === 'question' || kind === 'source' ? kind : 'thought',
    status: status === 'parked' || status === 'archived' ? status : 'active',
    tags: parseTags(meta['tags']),
  };
}

export function markdownToNode(text: string, at: string = nowIso()): MaruNode {
  const parsed = parseMarkdown(text);
  const id = newUlid();

  const root: Block = {
    id,
    parentId: null,
    order: firstOrder(),
    content: parsed.title,
    type: 'text',
    collapsed: false,
    createdAt: at,
    updatedAt: at,
  };

  const blocks: Block[] = [root];
  const lastOrder = new Map<string, string | null>();
  const stack: { id: string; indent: number }[] = [{ id, indent: -1 }];

  for (const item of parsed.blocks) {
    while (stack.length > 1 && stack[stack.length - 1].indent >= item.indent) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    const order = orderAfter(lastOrder.get(parent.id) ?? null);
    lastOrder.set(parent.id, order);

    const inline = inlineFor(item.content);
    const block: Block = {
      id: newUlid(),
      parentId: parent.id,
      order,
      content: item.content,
      ...(inline ? { inline } : {}),
      type: 'text',
      collapsed: false,
      createdAt: at,
      updatedAt: at,
    };

    blocks.push(block);
    stack.push({ id: block.id, indent: item.indent });
  }

  return {
    id,
    kind: parsed.kind,
    status: parsed.status,
    tags: parsed.tags,
    blocks,
    lastTouchedAt: at,
    createdAt: at,
    updatedAt: at,
  };
}

/** Accepts a NodeFile/MaruNode JSON document. Throws on invalid input. */
export function jsonToNode(text: string, at: string = nowIso()): MaruNode {
  const data = JSON.parse(text) as Record<string, unknown>;

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Not a Maru node');
  }

  const node = fromNodeFile({ version: 1, ...data } as unknown as NodeFile);

  return {
    ...node,
    deletedAt: undefined,
    lastTouchedAt: at,
    updatedAt: at,
  };
}

/** Imports must not overwrite an existing node; only the root id is remapped. */
export function ensureUniqueNodeId(node: MaruNode, existing: Set<string>): MaruNode {
  if (!existing.has(node.id)) {
    return node;
  }

  const id = newUlid();

  return {
    ...node,
    id,
    blocks: node.blocks.map((block) => (block.id === node.id ? { ...block, id } : block)),
  };
}
