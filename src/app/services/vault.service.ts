import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { createNode } from '../core/block-tree';
import { newUlid, nowIso } from '../core/ids';
import { fromNodeFile, toNodeFile } from '../core/serialization';
import type { JournalEntry } from '../core/journal';
import type { GraphFile, MaruNode, NodeFile, NodeKind, NodeStatus } from '../core/types';

export interface NodeSummary {
  id: string;
  title: string;
  kind: NodeKind;
  status: string;
  updatedAt: string;
  lastTouchedAt: string;
  file: string;
}

export interface VaultManifest {
  root: string;
  nodes: NodeSummary[];
  graph: GraphFile;
  journal: JournalEntry[];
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

  async writeNode(node: MaruNode): Promise<NodeSummary | null> {
    if (!this.isTauri) {
      return null;
    }

    const summary = await this.run(() =>
      invoke<NodeSummary>('write_node', { node: toNodeFile(node) }),
    );

    if (summary) {
      await this.refresh();
    }

    return summary;
  }

  async createThought(
    title: string,
    kind: NodeKind = 'thought',
    status: NodeStatus = 'active',
  ): Promise<MaruNode | null> {
    const node = createNode({ title, kind, status });
    const summary = await this.writeNode(node);

    if (!summary) {
      return null;
    }

    await this.appendJournal('node.create', { id: node.id, title, status });
    await this.refresh();
    return node;
  }

  async readGraph(): Promise<GraphFile | null> {
    if (!this.isTauri) {
      return null;
    }

    return this.run(() => invoke<GraphFile>('read_graph'));
  }

  async writeGraph(graph: GraphFile): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    await this.runVoid(() => invoke<void>('write_graph', { graph }));
    await this.refresh();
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

  async appendJournal(type: string, payload: unknown): Promise<JournalEntry | null> {
    if (!this.isTauri) {
      return null;
    }

    const entry: JournalEntry = {
      id: newUlid(),
      type,
      at: nowIso(),
      payload,
    };

    const ok = await this.runVoid(() => invoke<void>('append_journal', { entry }));

    return ok ? entry : null;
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
