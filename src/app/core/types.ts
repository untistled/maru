export type NodeKind = 'thought' | 'question' | 'source';
export type NodeStatus = 'active' | 'parked' | 'archived';
export type BlockType = 'text';
export type EdgeType = 'expands' | 'relates' | 'opposes' | 'answers' | 'cites' | 'references';
export type ThreadStepKind = 'focus' | 'create' | 'link' | 'park';

export interface Block {
  id: string;
  parentId: string | null;
  order: string;
  content: string;
  /** TipTap/ProseMirror inline JSON, when rich formatting exists. */
  inline?: unknown[];
  type: BlockType;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

/**
 * A Node is a root block plus its descendants. `node.id` equals the root
 * block's id, so promoting a block to a node can preserve existing refs.
 */
export interface MaruNode {
  id: string;
  kind: NodeKind;
  status: NodeStatus;
  tags: string[];
  blocks: Block[];
  lastTouchedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface NodeFile extends MaruNode {
  version: 1;
}

export interface Edge {
  id: string;
  from: string;
  to: string;
  type: EdgeType;
  label?: string;
  createdAt: string;
}

export interface ThreadStep {
  nodeId: string;
  at: string;
  kind: ThreadStepKind;
}

export interface Thread {
  id: string;
  title?: string;
  seedNodeId: string;
  currentPath: string[];
  history: ThreadStep[];
  takeaway?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ViewFilter {
  kinds?: NodeKind[];
  statuses?: NodeStatus[];
  openQuestions?: boolean;
  orphans?: boolean;
  recentDays?: number;
}

export interface Camera {
  x: number;
  y: number;
  scale: number;
}

export interface SavedView {
  id: string;
  name: string;
  filter: ViewFilter;
  camera?: Camera;
}

export interface GraphNodeMeta {
  position?: { x: number; y: number };
  pinned?: boolean;
}

/**
 * Content lives in per-node files; graph.json only keeps low-stakes structure.
 */
export interface GraphFile {
  version: 1;
  nodes: Record<string, GraphNodeMeta>;
  edges: Edge[];
  views: SavedView[];
  threads: Thread[];
}

export interface BlockTreeNode {
  block: Block;
  children: BlockTreeNode[];
}
