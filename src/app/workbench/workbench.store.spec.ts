import { TestBed } from '@angular/core/testing';
import { createEdge } from '../core/graph';
import { emptyGraph } from '../core/serialization';
import type { Edge, GraphFile, NodeStatus, Thread } from '../core/types';
import { VaultService, type NodeSummary, type VaultManifest } from '../services/vault.service';
import { WorkbenchStore } from './workbench.store';

function summary(id: string, status: NodeStatus = 'active'): NodeSummary {
  return {
    id,
    title: id,
    kind: 'thought',
    status,
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastTouchedAt: '2026-01-01T00:00:00.000Z',
    file: `nodes/${id}.json`,
  };
}

function manifest(nodes: NodeSummary[], edges: Edge[] = [], threads: Thread[] = []): VaultManifest {
  const graph: GraphFile = { ...emptyGraph(), edges, threads };

  return { root: '/vault', nodes, graph, journal: [] };
}

function expands(from: string, to: string): Edge {
  return createEdge({ from, to, type: 'expands' });
}

describe('WorkbenchStore', () => {
  let store: WorkbenchStore;
  let vault: VaultService;

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    TestBed.configureTestingModule({});
    store = TestBed.inject(WorkbenchStore);
    vault = TestBed.inject(VaultService);
  });

  function load(nodes: NodeSummary[], edges: Edge[] = []): void {
    vault.manifest.set(manifest(nodes, edges));
  }

  it('appends focus to the thread path', () => {
    load([summary('a'), summary('b')]);

    store.focus('a', 'replace');
    store.focus('b');

    expect(store.focusId()).toBe('b');
    expect(store.path()).toEqual(['a', 'b']);
  });

  it('truncates the path when focusing an ancestor again', () => {
    load([summary('a'), summary('b'), summary('c')]);

    store.focus('a', 'replace');
    store.focus('b');
    store.focus('c');
    store.focus('b');

    expect(store.focusId()).toBe('b');
    expect(store.path()).toEqual(['a', 'b']);
  });

  it('walks history backwards and forwards', () => {
    load([summary('a'), summary('b'), summary('c')]);

    store.focus('a', 'replace');
    store.focus('b');
    store.focus('c');

    store.back();
    expect(store.focusId()).toBe('b');
    expect(store.path()).toEqual(['a', 'b']);

    store.forward();
    expect(store.focusId()).toBe('c');
    expect(store.path()).toEqual(['a', 'b', 'c']);
  });

  it('rebuilds the path from expands edges when Atlas jumps in', () => {
    load([summary('a'), summary('b'), summary('c')], [expands('a', 'b'), expands('b', 'c')]);

    store.setMode('atlas');
    store.openInFlow('c');

    expect(store.mode()).toBe('flow');
    expect(store.focusId()).toBe('c');
    expect(store.path()).toEqual(['a', 'b', 'c']);
  });

  it('picks the first node when there is no focus yet', () => {
    load([summary('a'), summary('b')]);

    store.ensureFocus();

    expect(store.focusId()).toBe('a');
    expect(store.path()).toEqual(['a']);
  });

  it('keeps the thread when switching views', () => {
    load([summary('a'), summary('b')]);

    store.focus('a', 'replace');
    store.focus('b');

    store.setMode('atlas');
    expect(store.mode()).toBe('atlas');
    expect(store.focusId()).toBe('b');
    expect(store.path()).toEqual(['a', 'b']);

    store.setMode('flow');
    expect(store.mode()).toBe('flow');
    expect(store.focusId()).toBe('b');
  });

  it('restores the last place and thread history on boot', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const thread: Thread = {
      id: 't1',
      seedNodeId: 'a',
      currentPath: ['a', 'b'],
      history: [
        { nodeId: 'a', at, kind: 'focus', path: ['a'] },
        { nodeId: 'b', at, kind: 'focus', path: ['a', 'b'] },
      ],
      createdAt: at,
      updatedAt: at,
    };

    vault.manifest.set({
      ...manifest([summary('a'), summary('b')], [expands('a', 'b')], [thread]),
      lastPlace: { focusId: 'b', path: ['a', 'b'], at },
    });

    store.hydrate();

    expect(store.focusId()).toBe('b');
    expect(store.path()).toEqual(['a', 'b']);
    expect(store.history().map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(store.historyIndex()).toBe(1);
  });
});
