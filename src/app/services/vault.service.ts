import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { createNode, nodeTitle } from '../core/block-tree';
import { bytesToBase64, base64ToBytes } from '../core/base64';
import { nodeToMarkdown } from '../core/export';
import { fromNodeFile, toNodeFile } from '../core/serialization';
import type { JournalEntry } from '../core/journal';
import type {
  Edge,
  GraphFile,
  LastPlace,
  MaruNode,
  NodeFile,
  NodeKind,
  NodeStatus,
  SavedView,
  Thread,
} from '../core/types';

export interface NodeSummary {
  id: string;
  title: string;
  kind: NodeKind;
  status: NodeStatus;
  updatedAt: string;
  lastTouchedAt: string;
  file: string;
}

/**
 * Mirrors `VaultOp` in src-tauri/src/vault.rs. This is the only shape the
 * backend accepts for writes, so derived data can never leak into files.
 */
export type VaultOp =
  | { op: 'writeNode'; node: NodeFile }
  | { op: 'addEdge'; edge: Edge }
  | { op: 'removeEdge'; id: string }
  | { op: 'setNodeStatus'; id: string; status: NodeStatus }
  | { op: 'setThreads'; threads: Thread[] }
  | { op: 'setLastPlace'; place: LastPlace }
  | { op: 'setViews'; views: SavedView[] }
  | { op: 'setNodePosition'; id: string; position: { x: number; y: number } | null }
  | { op: 'clearNodePositions' }
  | { op: 'deleteNode'; id: string }
  | { op: 'restoreNode'; id: string }
  | { op: 'writeYjs'; name: string; data: string };

export interface ApplyResult {
  txId: string;
  nodes: NodeSummary[];
  removed: string[];
  graph: GraphFile;
}

export interface VaultManifest {
  root: string;
  nodes: NodeSummary[];
  graph: GraphFile;
  journal: JournalEntry[];
  lastPlace?: LastPlace | null;
  recovery?: RecoveryReport | null;
}

export interface RecoveryReport {
  txId?: string;
  label?: string;
  ops: number;
  nodes?: number;
  removed?: number;
  error?: string;
}

export interface VaultChangedEvent {
  kind: string;
  paths: string[];
}

export interface SearchHit {
  nodeId: string;
  title: string;
  blockId: string | null;
  snippet: string;
  titleMatch: boolean;
}

export interface Backlink {
  nodeId: string;
  title: string;
  blockId: string;
}

export interface BlockHit {
  nodeId: string;
  blockId: string;
  title: string;
  snippet: string;
}

export interface SnapshotInfo {
  date: string;
  nodes: number;
}

@Injectable({ providedIn: 'root' })
export class VaultService {
  private readonly destroyRef = inject(DestroyRef);

  readonly manifest = signal<VaultManifest | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly lastEvent = signal<VaultChangedEvent | null>(null);

  readonly root = computed(() => this.manifest()?.root ?? null);
  readonly nodes = computed(() => this.manifest()?.nodes ?? []);
  readonly graph = computed(() => this.manifest()?.graph ?? null);

  readonly isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

  private unlisten: UnlistenFn | null = null;
  private refreshTimer: number | null = null;

  constructor() {
    if (this.isTauri) {
      void this.init().catch((error) => this.error.set(String(error)));
    }

    this.destroyRef.onDestroy(() => {
      this.unlisten?.();
      if (this.refreshTimer !== null) {
        window.clearTimeout(this.refreshTimer);
      }
    });
  }

  async init(): Promise<void> {
    await this.attachListener();
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    const manifest = await this.run(() => invoke<VaultManifest | null>('get_vault'));

    if (manifest !== null) {
      this.manifest.set(manifest);
    }
  }

  async openVault(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    const selected = await open({
      directory: true,
      multiple: false,
      title: '打开 Maru Vault',
    });

    if (!selected || Array.isArray(selected)) {
      return;
    }

    const manifest = await this.run(() => invoke<VaultManifest>('open_vault', { path: selected }));

    if (manifest) {
      this.manifest.set(manifest);
    }
  }

  async createVault(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    const selected = await open({
      directory: true,
      multiple: false,
      title: '选择 Maru Vault 文件夹',
    });

    if (!selected || Array.isArray(selected)) {
      return;
    }

    const manifest = await this.run(() =>
      invoke<VaultManifest>('create_vault', { path: selected }),
    );

    if (manifest) {
      this.manifest.set(manifest);
    }
  }

  async closeVault(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    await this.runVoid(() => invoke<void>('close_vault'));
    this.manifest.set(null);
  }

  async readNode(id: string): Promise<MaruNode | null> {
    if (!this.isTauri) {
      return null;
    }

    const file = await this.run(() => invoke<NodeFile>('read_node', { id }));

    if (!file) {
      return null;
    }

    try {
      return fromNodeFile(file);
    } catch (error) {
      this.error.set(String(error));
      return null;
    }
  }

  /**
   * The single write entry point. Patches the in-memory manifest with what the
   * backend returns; it must never trigger a full `get_vault` rescan.
   */
  async apply(ops: VaultOp[], label = 'apply'): Promise<ApplyResult | null> {
    if (!this.isTauri) {
      return null;
    }

    const result = await this.run(() => invoke<ApplyResult>('apply_ops', { ops, label }));

    if (result) {
      this.patch(result);
    }

    return result;
  }

  async writeNode(node: MaruNode): Promise<NodeSummary | null> {
    const result = await this.apply([{ op: 'writeNode', node: toNodeFile(node) }], 'node.update');

    return result?.nodes.find((summary) => summary.id === node.id) ?? null;
  }

  async createThought(
    title: string,
    kind: NodeKind = 'thought',
    status: NodeStatus = 'active',
  ): Promise<MaruNode | null> {
    const node = createNode({ title, kind, status });
    const result = await this.apply([{ op: 'writeNode', node: toNodeFile(node) }], 'node.create');

    return result ? node : null;
  }

  async exportNode(node: MaruNode): Promise<boolean> {
    if (!this.isTauri) {
      return false;
    }

    const path = await save({
      defaultPath: `${fileStem(nodeTitle(node))}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });

    if (!path) {
      return false;
    }

    return this.runVoid(() =>
      invoke<void>('export_markdown', { path, contents: nodeToMarkdown(node) }),
    );
  }

  async readTextFile(path: string): Promise<string | null> {
    if (!this.isTauri) {
      return null;
    }

    return this.run(() => invoke<string>('read_text_file', { path }));
  }

  async readYjs(name: string): Promise<Uint8Array | null> {
    if (!this.isTauri) {
      return null;
    }

    const encoded = await this.run(() => invoke<string | null>('read_yjs', { name }));
    return encoded ? base64ToBytes(encoded) : null;
  }

  async writeYjs(name: string, data: Uint8Array): Promise<boolean> {
    if (!this.isTauri) {
      return false;
    }

    return this.runVoid(() => invoke<void>('write_yjs', { name, data: bytesToBase64(data) }));
  }

  async listSnapshots(): Promise<SnapshotInfo[]> {
    if (!this.isTauri) {
      return [];
    }

    return (await this.run(() => invoke<SnapshotInfo[]>('list_snapshots'))) ?? [];
  }

  async snapshotNow(): Promise<boolean> {
    if (!this.isTauri) {
      return false;
    }

    return (await this.run(() => invoke<boolean>('snapshot_now'))) ?? false;
  }

  async restoreSnapshot(date: string): Promise<boolean> {
    if (!this.isTauri) {
      return false;
    }

    const ok = await this.runVoid(() => invoke<void>('restore_snapshot', { date }));

    if (ok) {
      await this.refresh();
    }

    return ok;
  }

  async purgeDeleted(olderThanDays = 7): Promise<number | null> {
    if (!this.isTauri) {
      return null;
    }

    const count = await this.run(() => invoke<number>('purge_deleted', { olderThanDays }));

    if (count !== null) {
      await this.refresh();
    }

    return count;
  }

  async readGraph(): Promise<GraphFile | null> {
    if (!this.isTauri) {
      return null;
    }

    return this.run(() => invoke<GraphFile>('read_graph'));
  }

  async search(query: string, limit = 12): Promise<SearchHit[]> {
    if (!this.isTauri) {
      return [];
    }

    const hits = await this.run(() => invoke<SearchHit[]>('search_vault', { query, limit }));

    return hits ?? [];
  }

  async reindex(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    await this.runVoid(() => invoke<void>('reindex_vault'));
  }

  async backlinks(nodeId: string): Promise<Backlink[]> {
    if (!this.isTauri) {
      return [];
    }

    const links = await this.run(() => invoke<Backlink[]>('backlinks', { nodeId }));
    return links ?? [];
  }

  async dismissRecovery(): Promise<void> {
    const current = this.manifest();
    if (!current) {
      return;
    }

    const ok = await this.runVoid(() => invoke<void>('clear_recovery'));

    if (ok) {
      this.manifest.set({ ...current, recovery: null });
    }
  }

  async searchBlocks(query: string, limit = 12): Promise<BlockHit[]> {
    if (!this.isTauri) {
      return [];
    }

    const hits = await this.run(() => invoke<BlockHit[]>('search_blocks', { query, limit }));
    return hits ?? [];
  }

  private patch(result: ApplyResult): void {
    const current = this.manifest();
    if (!current) {
      return;
    }

    const changed = new Map(result.nodes.map((summary) => [summary.id, summary]));
    const removed = new Set(result.removed);
    const nodes = current.nodes
      .filter((summary) => !removed.has(summary.id))
      .map((summary) => changed.get(summary.id) ?? summary);

    for (const summary of result.nodes) {
      if (!removed.has(summary.id) && !nodes.some((node) => node.id === summary.id)) {
        nodes.push(summary);
      }
    }

    nodes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    this.manifest.set({ ...current, nodes, graph: result.graph });
  }

  private async attachListener(): Promise<void> {
    if (this.unlisten) {
      return;
    }

    this.unlisten = await listen<VaultChangedEvent>('vault://changed', (event) => {
      this.lastEvent.set(event.payload);

      if (this.refreshTimer !== null) {
        window.clearTimeout(this.refreshTimer);
      }

      this.refreshTimer = window.setTimeout(() => {
        this.refreshTimer = null;
        void this.refresh();
      }, 350);
    });
  }

  private async run<T>(action: () => Promise<T>): Promise<T | null> {
    this.busy.set(true);
    this.error.set(null);

    try {
      const result = await action();
      this.busy.set(false);
      return result;
    } catch (error) {
      this.error.set(this.errorMessage(error));
      this.busy.set(false);
      return null;
    }
  }

  private async runVoid(action: () => Promise<void>): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);

    try {
      await action();
      this.busy.set(false);
      return true;
    } catch (error) {
      this.error.set(this.errorMessage(error));
      this.busy.set(false);
      return false;
    }
  }

  private errorMessage(error: unknown): string {
    if (typeof error === 'string') {
      return error;
    }

    if (error instanceof Error) {
      return error.message;
    }

    return String(error);
  }
}

function fileStem(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.slice(0, 60) || 'untitled';
}
