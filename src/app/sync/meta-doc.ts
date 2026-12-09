import * as Y from 'yjs';
import type { Edge, GraphFile, MaruNode, NodeKind, NodeStatus } from '../core/types';
import { nowIso } from '../core/ids';

/**
 * Shared metadata lives in one Y.Doc named `meta`. Content stays in the
 * per-node docs; this document only holds the low-stakes graph structure that
 * used to live in `graph.json` and in each node's JSON header.
 *
 * Concurrent writes are stored per device and resolved at read time, so two
 * devices can change different fields of the same node without one overwriting
 * the other (see ADR 0013).
 */
export const META_DOC = 'meta';
export const META_SEED_ORIGIN = 'meta-seed';
export const META_REMOTE_ORIGIN = 'meta-remote';

const FIELDS = 'fields';
const EDGES = 'edges';
const POSITIONS = 'positions';
const SEP = '\u001f';

export type MetaField = 'title' | 'kind' | 'status' | 'tags' | 'createdAt' | 'deletedAt';

export interface MetaNode {
  id: string;
  title: string;
  kind: NodeKind;
  status: NodeStatus;
  tags: string[];
  createdAt: string;
  deletedAt?: string;
}

export interface MetaPosition {
  x: number;
  y: number;
}

export interface MetaSnapshot {
  nodes: Map<string, MetaNode>;
  edges: Map<string, Edge>;
  positions: Map<string, MetaPosition>;
}

export interface MetaDiff {
  nodeIds: Set<string>;
  edgesChanged: boolean;
  positionsChanged: boolean;
}

interface Register<T> {
  value: T;
  at: string;
}

interface EdgeRegister {
  present: boolean;
  edge: Edge;
  at: string;
}

interface PositionRegister {
  position: MetaPosition | null;
  at: string;
}

export type NodeFields = Partial<{
  title: string;
  kind: NodeKind;
  status: NodeStatus;
  tags: string[];
  createdAt: string;
  deletedAt: string | null;
}>;

export function createMetaDoc(): Y.Doc {
  return new Y.Doc();
}

export function isMetaDocEmpty(doc: Y.Doc): boolean {
  return (
    doc.getMap(FIELDS).size === 0 &&
    doc.getMap(EDGES).size === 0 &&
    doc.getMap(POSITIONS).size === 0
  );
}

/** Rust writes `+00:00`, the frontend writes `Z`; LWW needs one form. */
function timestamp(value: string): string {
  const time = Date.parse(value);

  return Number.isFinite(time) ? new Date(time).toISOString() : nowIso();
}

function fieldKey(nodeId: string, field: MetaField, deviceId: string): string {
  return `${nodeId}${SEP}${field}${SEP}${deviceId}`;
}

function edgeKey(edgeId: string, deviceId: string): string {
  return `${edgeId}${SEP}${deviceId}`;
}

function positionKey(nodeId: string, deviceId: string): string {
  return `${nodeId}${SEP}${deviceId}`;
}

function newer(
  candidate: { at: string; device?: string },
  current?: { at: string; device?: string },
) {
  if (!current) {
    return true;
  }

  if (candidate.at !== current.at) {
    return candidate.at > current.at;
  }

  return (candidate.device ?? '') > (current.device ?? '');
}

function writeField(
  doc: Y.Doc,
  deviceId: string,
  nodeId: string,
  field: MetaField,
  value: unknown,
  at: string,
): void {
  (doc.getMap(FIELDS) as Y.Map<Register<unknown>>).set(fieldKey(nodeId, field, deviceId), {
    value,
    at: timestamp(at),
  });
}

export function writeNodeFields(
  doc: Y.Doc,
  deviceId: string,
  nodeId: string,
  fields: NodeFields,
  at: string = nowIso(),
): void {
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }

    writeField(doc, deviceId, nodeId, field as MetaField, value, at);
  }
}

export function writeEdge(
  doc: Y.Doc,
  deviceId: string,
  edge: Edge,
  present: boolean,
  at: string = nowIso(),
): void {
  (doc.getMap(EDGES) as Y.Map<EdgeRegister>).set(edgeKey(edge.id, deviceId), {
    edge,
    present,
    at: timestamp(at),
  });
}

export function writePosition(
  doc: Y.Doc,
  deviceId: string,
  nodeId: string,
  position: MetaPosition | null,
  at: string = nowIso(),
): void {
  (doc.getMap(POSITIONS) as Y.Map<PositionRegister>).set(positionKey(nodeId, deviceId), {
    position,
    at: timestamp(at),
  });
}

/**
 * Seeds an empty meta document from the current JSON projection. Existing
 * projections can be reconstructed from this; after this point the Y.Doc is
 * the truth for every field it contains.
 */
export function seedMetaDoc(
  doc: Y.Doc,
  graph: GraphFile,
  nodes: MaruNode[],
  deviceId: string,
  at: string = nowIso(),
): boolean {
  if (!isMetaDocEmpty(doc)) {
    return false;
  }

  doc.transact(() => {
    for (const node of nodes) {
      writeNodeFields(
        doc,
        deviceId,
        node.id,
        {
          title: node.blocks.find((block) => block.id === node.id)?.content ?? '',
          kind: node.kind,
          status: node.status,
          tags: [...node.tags],
          createdAt: node.createdAt,
          deletedAt: node.deletedAt ?? null,
        },
        node.updatedAt || at,
      );
    }

    for (const edge of graph.edges) {
      if (edge.derived || edge.type === 'references') {
        continue;
      }

      writeEdge(doc, deviceId, edge, true, edge.createdAt || at);
    }

    for (const [nodeId, meta] of Object.entries(graph.nodes)) {
      if (meta.position) {
        writePosition(doc, deviceId, nodeId, meta.position, at);
      }
    }
  }, META_SEED_ORIGIN);

  return true;
}

function fieldDefaults(nodeId: string): MetaNode {
  return {
    id: nodeId,
    title: '',
    kind: 'thought',
    status: 'active',
    tags: [],
    createdAt: '',
  };
}

/** Newest timestamp in any register, used to advance the hybrid clock. */
export function latestMetaAt(doc: Y.Doc): string {
  let latest = '';

  for (const mapName of [FIELDS, EDGES, POSITIONS]) {
    for (const raw of doc.getMap<{ at?: unknown }>(mapName).values()) {
      const at = raw && typeof raw === 'object' && typeof raw.at === 'string' ? raw.at : '';

      if (at > latest) {
        latest = at;
      }
    }
  }

  return latest;
}

export function readMeta(doc: Y.Doc): MetaSnapshot {
  const nodes = new Map<string, MetaNode>();
  const edges = new Map<string, Edge>();
  const positions = new Map<string, MetaPosition>();

  const chosenFields = new Map<
    string,
    { field: MetaField; value: unknown; at: string; device: string }
  >();

  for (const [key, raw] of doc.getMap<Register<unknown>>(FIELDS)) {
    const [nodeId, field, device] = key.split(SEP);

    if (!nodeId || !field || !device || !raw || typeof raw !== 'object') {
      continue;
    }

    const register = raw as Register<unknown>;
    const current = chosenFields.get(`${nodeId}${SEP}${field}`);
    const candidate = { at: register.at, device };
    const currentStamp = current ? { at: current.at, device: current.device } : undefined;

    if (newer(candidate, currentStamp)) {
      chosenFields.set(`${nodeId}${SEP}${field}`, {
        field: field as MetaField,
        value: register.value,
        at: register.at,
        device,
      });
    }
  }

  for (const [key, chosen] of chosenFields) {
    const [nodeId] = key.split(SEP);
    const node = nodes.get(nodeId) ?? fieldDefaults(nodeId);

    switch (chosen.field) {
      case 'title':
        node.title = String(chosen.value ?? '');
        break;
      case 'kind':
        node.kind = chosen.value as NodeKind;
        break;
      case 'status':
        node.status = chosen.value as NodeStatus;
        break;
      case 'tags':
        node.tags = Array.isArray(chosen.value) ? [...(chosen.value as string[])] : [];
        break;
      case 'createdAt':
        node.createdAt = String(chosen.value ?? '');
        break;
      case 'deletedAt': {
        const deletedAt = chosen.value == null ? '' : String(chosen.value);

        if (deletedAt) {
          node.deletedAt = deletedAt;
        } else {
          delete node.deletedAt;
        }
        break;
      }
    }

    nodes.set(nodeId, node);
  }

  const chosenEdges = new Map<string, { register: EdgeRegister; device: string }>();

  for (const [key, raw] of doc.getMap<EdgeRegister>(EDGES)) {
    const [edgeId, device] = key.split(SEP);

    if (!edgeId || !device || !raw || typeof raw !== 'object') {
      continue;
    }

    const current = chosenEdges.get(edgeId);

    if (
      newer(
        { at: raw.at, device },
        current ? { at: current.register.at, device: current.device } : undefined,
      )
    ) {
      chosenEdges.set(edgeId, { register: raw, device });
    }
  }

  for (const [edgeId, chosen] of chosenEdges) {
    if (chosen.register.present && chosen.register.edge) {
      edges.set(edgeId, chosen.register.edge);
    }
  }

  const chosenPositions = new Map<string, { register: PositionRegister; device: string }>();

  for (const [key, raw] of doc.getMap<PositionRegister>(POSITIONS)) {
    const [nodeId, device] = key.split(SEP);

    if (!nodeId || !device || !raw || typeof raw !== 'object') {
      continue;
    }

    const current = chosenPositions.get(nodeId);

    if (
      newer(
        { at: raw.at, device },
        current ? { at: current.register.at, device: current.device } : undefined,
      )
    ) {
      chosenPositions.set(nodeId, { register: raw, device });
    }
  }

  for (const [nodeId, chosen] of chosenPositions) {
    if (chosen.register.position) {
      positions.set(nodeId, { ...chosen.register.position });
    }
  }

  return { nodes, edges, positions };
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Reports what a meta update touched so projection can stay incremental. */
export function diffMeta(before: MetaSnapshot, after: MetaSnapshot): MetaDiff {
  const nodeIds = new Set<string>();

  for (const id of new Set([...before.nodes.keys(), ...after.nodes.keys()])) {
    if (!sameValue(before.nodes.get(id), after.nodes.get(id))) {
      nodeIds.add(id);
    }
  }

  let edgesChanged = false;

  if (before.edges.size !== after.edges.size) {
    edgesChanged = true;
  } else {
    for (const [id, edge] of after.edges) {
      if (!sameValue(before.edges.get(id), edge)) {
        edgesChanged = true;
        break;
      }
    }
  }

  let positionsChanged = false;

  if (before.positions.size !== after.positions.size) {
    positionsChanged = true;
  } else {
    for (const [id, position] of after.positions) {
      if (!sameValue(before.positions.get(id), position)) {
        positionsChanged = true;
        break;
      }
    }
  }

  return { nodeIds, edgesChanged, positionsChanged };
}

/** Title is still a node header field, so writes pull it from the root block. */
export function nodeFields(node: MaruNode): Required<
  Pick<NodeFields, 'title' | 'kind' | 'status' | 'tags' | 'createdAt'>
> & {
  deletedAt: string | null;
} {
  return {
    title: node.blocks.find((block) => block.id === node.id)?.content ?? '',
    kind: node.kind,
    status: node.status,
    tags: [...node.tags],
    createdAt: node.createdAt,
    deletedAt: node.deletedAt ?? null,
  };
}

export function metaNodeFrom(node: MaruNode): MetaNode {
  const fields = nodeFields(node);

  return {
    id: node.id,
    title: fields.title,
    kind: fields.kind,
    status: fields.status,
    tags: fields.tags,
    createdAt: fields.createdAt,
    ...(node.deletedAt ? { deletedAt: node.deletedAt } : {}),
  };
}
