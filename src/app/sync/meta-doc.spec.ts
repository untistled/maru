import * as Y from 'yjs';
import { appendBlock, createNode } from '../core/block-tree';
import type { Edge, GraphFile } from '../core/types';
import {
  createMetaDoc,
  diffMeta,
  isMetaDocEmpty,
  readMeta,
  seedMetaDoc,
  writeEdge,
  writeNodeFields,
  writePosition,
} from './meta-doc';

const AT = '2026-01-01T00:00:00.000Z';

function edge(id: string, from: string, to: string): Edge {
  return { id, from, to, type: 'expands', createdAt: AT };
}

function graph(): GraphFile {
  return {
    version: 1,
    nodes: { n1: { position: { x: 10, y: 20 } } },
    edges: [edge('e1', 'n1', 'n2')],
    views: [],
    threads: [],
  };
}

function sampleNode() {
  let node = createNode({ title: 'Title', id: 'n1', at: AT });
  node = appendBlock(node, 'n1', 'child', AT, 'b1');
  return node;
}

function sync(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from));
}

describe('meta doc', () => {
  it('seeds graph metadata and projects it back', () => {
    const doc = createMetaDoc();

    expect(isMetaDocEmpty(doc)).toBe(true);
    expect(seedMetaDoc(doc, graph(), [sampleNode()], 'dev-a')).toBe(true);
    expect(seedMetaDoc(doc, graph(), [sampleNode()], 'dev-a')).toBe(false);

    const snapshot = readMeta(doc);

    expect(snapshot.nodes.get('n1')).toMatchObject({
      id: 'n1',
      title: 'Title',
      kind: 'thought',
      status: 'active',
      tags: [],
      createdAt: AT,
    });
    expect(snapshot.edges.get('e1')).toMatchObject({ from: 'n1', to: 'n2' });
    expect(snapshot.positions.get('n1')).toEqual({ x: 10, y: 20 });

    doc.destroy();
  });

  it('keeps the newest status across concurrent devices', () => {
    const a = createMetaDoc();
    const b = createMetaDoc();
    seedMetaDoc(a, graph(), [sampleNode()], 'dev-a', AT);
    sync(a, b);

    writeNodeFields(a, 'dev-a', 'n1', { status: 'parked' }, '2026-01-02T00:00:00.000Z');
    writeNodeFields(b, 'dev-b', 'n1', { status: 'archived' }, '2026-01-03T00:00:00.000Z');

    sync(a, b);
    sync(b, a);

    expect(readMeta(a).nodes.get('n1')?.status).toBe('archived');
    expect(readMeta(b).nodes.get('n1')?.status).toBe('archived');

    a.destroy();
    b.destroy();
  });

  it('merges different fields written concurrently on two devices', () => {
    const a = createMetaDoc();
    const b = createMetaDoc();
    seedMetaDoc(a, graph(), [sampleNode()], 'dev-a', AT);
    sync(a, b);

    writeNodeFields(a, 'dev-a', 'n1', { title: 'New title' }, '2026-01-02T00:00:00.000Z');
    writeNodeFields(b, 'dev-b', 'n1', { status: 'parked' }, '2026-01-02T00:00:01.000Z');

    sync(a, b);
    sync(b, a);

    const node = readMeta(a).nodes.get('n1');
    expect(node?.title).toBe('New title');
    expect(node?.status).toBe('parked');

    a.destroy();
    b.destroy();
  });

  it('converges edge removal and keeps independent edges', () => {
    const a = createMetaDoc();
    const b = createMetaDoc();
    seedMetaDoc(a, graph(), [sampleNode()], 'dev-a', AT);
    sync(a, b);

    writeEdge(b, 'dev-b', edge('e1', 'n1', 'n2'), false, '2026-01-03T00:00:00.000Z');
    writeEdge(a, 'dev-a', edge('e2', 'n1', 'n3'), true, '2026-01-02T00:00:00.000Z');

    sync(a, b);
    sync(b, a);

    expect(readMeta(a).edges.has('e1')).toBe(false);
    expect(readMeta(a).edges.has('e2')).toBe(true);

    a.destroy();
    b.destroy();
  });

  it('clears positions with the newest write', () => {
    const a = createMetaDoc();
    const b = createMetaDoc();
    seedMetaDoc(a, graph(), [sampleNode()], 'dev-a', AT);
    sync(a, b);

    writePosition(b, 'dev-b', 'n1', null, '2026-01-04T00:00:00.000Z');
    writePosition(a, 'dev-a', 'n1', { x: 1, y: 2 }, '2026-01-03T00:00:00.000Z');

    sync(a, b);
    sync(b, a);

    expect(readMeta(a).positions.has('n1')).toBe(false);

    a.destroy();
    b.destroy();
  });

  it('converges a tombstone and a later restore', () => {
    const a = createMetaDoc();
    const b = createMetaDoc();
    seedMetaDoc(a, graph(), [sampleNode()], 'dev-a', AT);
    sync(a, b);

    writeNodeFields(a, 'dev-a', 'n1', { deletedAt: AT }, '2026-01-02T00:00:00.000Z');
    writeNodeFields(b, 'dev-b', 'n1', { deletedAt: null }, '2026-01-01T12:00:00.000Z');

    sync(a, b);
    sync(b, a);

    expect(readMeta(a).nodes.get('n1')?.deletedAt).toBe(AT);

    writeNodeFields(b, 'dev-b', 'n1', { deletedAt: null }, '2026-01-03T00:00:00.000Z');
    sync(b, a);

    expect(readMeta(a).nodes.get('n1')?.deletedAt).toBeUndefined();

    a.destroy();
    b.destroy();
  });

  it('reports only the fields a remote update touched', () => {
    const doc = createMetaDoc();
    seedMetaDoc(doc, graph(), [sampleNode()], 'dev-a', AT);

    const before = readMeta(doc);
    writeNodeFields(doc, 'dev-a', 'n1', { title: 'Changed' }, '2026-01-02T00:00:00.000Z');
    writeEdge(doc, 'dev-a', edge('e2', 'n1', 'n3'), true, '2026-01-02T00:00:00.000Z');
    const after = readMeta(doc);
    const diff = diffMeta(before, after);

    expect([...diff.nodeIds]).toEqual(['n1']);
    expect(diff.edgesChanged).toBe(true);
    expect(diff.positionsChanged).toBe(false);

    doc.destroy();
  });
});
