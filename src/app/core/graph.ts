import { newUlid, nowIso } from './ids';
import type {
  Camera,
  Edge,
  EdgeType,
  GraphFile,
  GraphNodeMeta,
  SavedView,
  Thread,
  ThreadStepKind,
  ViewFilter,
} from './types';

export interface CreateEdgeInput {
  from: string;
  to: string;
  type: EdgeType;
  label?: string;
  id?: string;
  at?: string;
}

export function createEdge(input: CreateEdgeInput): Edge {
  if (input.from === input.to) {
    throw new Error('An edge cannot point to itself');
  }

  return {
    id: input.id ?? newUlid(),
    from: input.from,
    to: input.to,
    type: input.type,
    ...(input.label ? { label: input.label } : {}),
    createdAt: input.at ?? nowIso(),
  };
}

export function addEdge(graph: GraphFile, edge: Edge): GraphFile {
  return {
    ...graph,
    edges: [...graph.edges, edge],
  };
}

export function removeEdge(graph: GraphFile, edgeId: string): GraphFile {
  return {
    ...graph,
    edges: graph.edges.filter((edge) => edge.id !== edgeId),
  };
}

export function createThread(
  seedNodeId: string,
  title?: string,
  at: string = nowIso(),
  id?: string,
): Thread {
  return {
    id: id ?? newUlid(),
    ...(title ? { title } : {}),
    seedNodeId,
    currentPath: [seedNodeId],
    history: [{ nodeId: seedNodeId, at, kind: 'focus' }],
    createdAt: at,
    updatedAt: at,
  };
}

export function pushThreadStep(
  thread: Thread,
  nodeId: string,
  kind: ThreadStepKind = 'focus',
  at: string = nowIso(),
): Thread {
  if (thread.currentPath.at(-1) === nodeId) {
    return thread;
  }

  return {
    ...thread,
    currentPath: [...thread.currentPath, nodeId],
    history: [...thread.history, { nodeId, at, kind }],
    updatedAt: at,
  };
}

export function setThreadTakeaway(thread: Thread, takeaway: string, at: string = nowIso()): Thread {
  return {
    ...thread,
    takeaway,
    updatedAt: at,
  };
}

export function createView(
  name: string,
  filter: ViewFilter,
  camera?: Camera,
  id?: string,
): SavedView {
  return {
    id: id ?? newUlid(),
    name,
    filter,
    ...(camera ? { camera } : {}),
  };
}

export function upsertView(graph: GraphFile, view: SavedView): GraphFile {
  const index = graph.views.findIndex((candidate) => candidate.id === view.id);
  const views = [...graph.views];

  if (index >= 0) {
    views[index] = view;
  } else {
    views.push(view);
  }

  return { ...graph, views };
}

export function getNodeMeta(graph: GraphFile, nodeId: string): GraphNodeMeta {
  return graph.nodes[nodeId] ?? {};
}

export function setNodeMeta(graph: GraphFile, nodeId: string, patch: GraphNodeMeta): GraphFile {
  return {
    ...graph,
    nodes: {
      ...graph.nodes,
      [nodeId]: {
        ...getNodeMeta(graph, nodeId),
        ...patch,
      },
    },
  };
}
