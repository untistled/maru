import { Injectable, computed, inject, signal } from '@angular/core';
import { nowIso } from '../core/ids';
import { VaultService, type NodeSummary } from '../services/vault.service';

export type WorkbenchMode = 'flow' | 'atlas';
export type FocusMode = 'push' | 'replace' | 'sibling';

export interface HistoryEntry {
  id: string;
  path: string[];
  at: string;
}

function readModeFromUrl(): WorkbenchMode {
  if (typeof window === 'undefined') {
    return 'flow';
  }

  const params = new URLSearchParams(window.location.search);
  return params.get('mode') === 'atlas' || params.get('screen') === 'atlas' ? 'atlas' : 'flow';
}

/**
 * The single owner of "where am I right now": mode, focus, thread path and
 * history. Both Flow and Atlas read from it, so switching views never reloads
 * the window or drops the current thread.
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchStore {
  private readonly vault = inject(VaultService);

  readonly mode = signal<WorkbenchMode>(readModeFromUrl());
  readonly focusId = signal<string | null>(null);
  readonly path = signal<string[]>([]);
  readonly docOpen = signal(false);
  readonly history = signal<HistoryEntry[]>([]);
  readonly historyIndex = signal(-1);

  readonly nodeMap = computed(() => new Map(this.vault.nodes().map((node) => [node.id, node])));

  readonly focusSummary = computed(() => {
    const id = this.focusId();
    return id ? (this.nodeMap().get(id) ?? null) : null;
  });

  /** Degree over every edge, once — Atlas used to rescan the edge list per node. */
  readonly degreeMap = computed(() => {
    const degrees = new Map<string, number>();
    const graph = this.vault.graph();
    if (!graph) {
      return degrees;
    }

    for (const edge of graph.edges) {
      degrees.set(edge.from, (degrees.get(edge.from) ?? 0) + 1);
      degrees.set(edge.to, (degrees.get(edge.to) ?? 0) + 1);
    }

    return degrees;
  });

  readonly answeredIds = computed(
    () =>
      new Set(
        (this.vault.graph()?.edges ?? [])
          .filter((edge) => edge.type === 'answers')
          .map((edge) => edge.from),
      ),
  );

  setMode(mode: WorkbenchMode): void {
    if (this.mode() === mode) {
      return;
    }

    this.mode.set(mode);
    this.syncUrl();
  }

  /** Atlas jumps rebuild the path from `expands` instead of appending to it. */
  openInFlow(id: string): void {
    const path = this.ancestorPath(id);

    this.mode.set('flow');
    this.focusId.set(id);
    this.path.set(path);
    this.docOpen.set(false);
    this.recordHistory(id, path);
    this.syncUrl();
  }

  focus(id: string, mode: FocusMode = 'push'): void {
    if (id === this.focusId() && mode === 'push') {
      return;
    }

    const path = this.path();
    const existing = path.indexOf(id);
    let next: string[];

    if (mode === 'sibling') {
      next = [...path];
      if (next.length) {
        next[next.length - 1] = id;
      } else {
        next.push(id);
      }
    } else if (existing >= 0) {
      next = path.slice(0, existing + 1);
    } else if (mode === 'replace' || path.length === 0) {
      next = [id];
    } else {
      next = [...path, id];
    }

    this.focusId.set(id);
    this.path.set(next);
    this.docOpen.set(false);
    this.recordHistory(id, next);
    this.syncUrl();
  }

  back(): void {
    const index = this.historyIndex();
    if (index > 0) {
      this.applyHistory(this.history()[index - 1], index - 1);
    }
  }

  forward(): void {
    const index = this.historyIndex();
    const entries = this.history();
    if (index >= 0 && index < entries.length - 1) {
      this.applyHistory(entries[index + 1], index + 1);
    }
  }

  historyClick(index: number): void {
    const entry = this.history()[index];
    if (entry) {
      this.applyHistory(entry, index);
    }
  }

  /** Restores focus and path from `?focus=`; rebuilds the thread via `expands`. */
  applyFocusParam(): void {
    if (typeof window === 'undefined') {
      return;
    }

    const id = new URLSearchParams(window.location.search).get('focus');
    if (!id || !this.summaryOf(id)) {
      return;
    }

    this.focusId.set(id);
    this.path.set(this.ancestorPath(id));
    this.recordHistory(id, this.path());
  }

  ensureFocus(): void {
    const nodes = this.vault.nodes();
    if (nodes.length === 0) {
      this.focusId.set(null);
      this.path.set([]);
      return;
    }

    const current = this.focusId();
    if (current && nodes.some((node) => node.id === current)) {
      if (!this.path().includes(current)) {
        this.path.set([...this.path(), current]);
      }
      return;
    }

    this.focus(nodes[0].id, 'replace');
  }

  afterVaultChange(): void {
    this.focusId.set(null);
    this.path.set([]);
    this.docOpen.set(false);
    this.history.set([]);
    this.historyIndex.set(-1);
    this.ensureFocus();
  }

  private applyHistory(entry: HistoryEntry, index: number): void {
    this.focusId.set(entry.id);
    this.path.set([...entry.path]);
    this.docOpen.set(false);
    this.historyIndex.set(index);
    this.syncUrl();
  }

  private recordHistory(id: string, path: string[]): void {
    const entries = this.history();
    const index = this.historyIndex();
    const trimmed = index >= 0 ? entries.slice(0, index + 1) : [];
    const last = trimmed.at(-1);

    if (last?.id === id) {
      if (JSON.stringify(last.path) !== JSON.stringify(path)) {
        trimmed[trimmed.length - 1] = { ...last, path: [...path], at: nowIso() };
        this.history.set(trimmed);
        this.historyIndex.set(trimmed.length - 1);
      }
      return;
    }

    const next = [...trimmed, { id, path: [...path], at: nowIso() }].slice(-80);
    this.history.set(next);
    this.historyIndex.set(next.length - 1);
  }

  private ancestorPath(id: string): string[] {
    const graph = this.vault.graph();
    if (!graph) {
      return [id];
    }

    const parentOf = new Map<string, string>();
    for (const edge of graph.edges) {
      if (edge.type === 'expands') {
        parentOf.set(edge.to, edge.from);
      }
    }

    const path = [id];
    let current = id;

    while (parentOf.has(current)) {
      const parent = parentOf.get(current);
      if (!parent || path.includes(parent)) {
        break;
      }
      path.unshift(parent);
      current = parent;
    }

    return path;
  }

  private summaryOf(id: string): NodeSummary | undefined {
    return this.vault.nodes().find((node) => node.id === id);
  }

  /**
   * Keeps a deep-linkable URL without navigating. The Tauri webview reloads on
   * a real navigation, which would throw away the thread.
   */
  private syncUrl(): void {
    if (typeof window === 'undefined') {
      return;
    }

    // Keep unrelated params (`demo`, `spike`, …) so a reload in the browser or
    // a deep-link opened from outside still means the same thing.
    const params = new URLSearchParams(window.location.search);
    params.delete('mode');
    params.delete('screen');
    params.delete('focus');

    if (this.mode() === 'atlas') {
      params.set('screen', 'atlas');
    }

    const focus = this.focusId();
    if (focus) {
      params.set('focus', focus);
    }

    const query = params.toString();
    window.history.replaceState(null, '', query ? `/?${query}` : '/');
  }
}
