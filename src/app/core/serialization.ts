import type { Block, GraphFile, MaruNode, NodeFile } from './types';

export const NODE_FILE_VERSION = 1;
export const GRAPH_FILE_VERSION = 1;

export function toNodeFile(node: MaruNode): NodeFile {
  return {
    version: NODE_FILE_VERSION,
    ...node,
  };
}

export function validateNode(node: MaruNode): void {
  if (!node.id) {
    throw new Error('Node id is required');
  }

  if (!Array.isArray(node.blocks) || node.blocks.length === 0) {
    throw new Error(`Node ${node.id} has no blocks`);
  }

  const roots = node.blocks.filter((block) => block.parentId === null);
  if (roots.length !== 1) {
    throw new Error(`Node ${node.id} must have exactly one root block`);
  }

  const root = roots[0];
  if (root.id !== node.id) {
    throw new Error(`Node ${node.id} root block must share the node id`);
  }

  if (root.deletedAt) {
    throw new Error('The root block cannot be deleted');
  }

  const ids = new Set<string>();
  const byId = new Map<string, Block>();

  for (const block of node.blocks) {
    if (!block.id) {
      throw new Error('Every block needs an id');
    }

    if (ids.has(block.id)) {
      throw new Error(`Duplicate block id: ${block.id}`);
    }

    ids.add(block.id);
    byId.set(block.id, block);
  }

  for (const block of node.blocks) {
    if (block.parentId !== null && !byId.has(block.parentId)) {
      throw new Error(`Block ${block.id} has a missing parent`);
    }

    if (block.parentId !== null && !block.deletedAt) {
      const parent = byId.get(block.parentId);
      if (parent?.deletedAt) {
        throw new Error(`Block ${block.id} is active under a deleted parent`);
      }
    }
  }

  for (const block of node.blocks) {
    const seen = new Set<string>();
    let current: Block | undefined = block;

    while (current?.parentId) {
      if (seen.has(current.id)) {
        throw new Error(`Block cycle detected at ${current.id}`);
      }
      seen.add(current.id);
      current = byId.get(current.parentId);
    }
  }
}

export function fromNodeFile(file: NodeFile): MaruNode {
  if (file.version !== NODE_FILE_VERSION) {
    throw new Error(`Unsupported node file version: ${String(file.version)}`);
  }

  const { version: _version, ...node } = file;
  validateNode(node);
  return node;
}

export function serializeNode(node: MaruNode): string {
  return JSON.stringify(toNodeFile(node), null, 2);
}

export function parseNode(text: string): MaruNode {
  return fromNodeFile(JSON.parse(text) as NodeFile);
}

export function emptyGraph(): GraphFile {
  return {
    version: GRAPH_FILE_VERSION,
    nodes: {},
    edges: [],
    views: [],
    threads: [],
  };
}

export function validateGraph(graph: GraphFile): void {
  if (graph.version !== GRAPH_FILE_VERSION) {
    throw new Error(`Unsupported graph file version: ${String(graph.version)}`);
  }

  if (!graph.nodes || typeof graph.nodes !== 'object') {
    throw new Error('Graph nodes must be a record');
  }

  if (!Array.isArray(graph.edges)) {
    throw new Error('Graph edges must be an array');
  }

  for (const edge of graph.edges) {
    if (!edge.id || !edge.from || !edge.to) {
      throw new Error('Every edge needs id, from and to');
    }
  }

  if (!Array.isArray(graph.views)) {
    throw new Error('Graph views must be an array');
  }

  if (!Array.isArray(graph.threads)) {
    throw new Error('Graph threads must be an array');
  }
}

export function serializeGraph(graph: GraphFile): string {
  return JSON.stringify(graph, null, 2);
}

export function parseGraph(text: string): GraphFile {
  const graph = JSON.parse(text) as GraphFile;
  validateGraph(graph);
  return graph;
}
