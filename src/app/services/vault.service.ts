import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import * as Y from 'yjs';
import { createNode, nodeTitle, rootBlockOf, setNodeTitle } from '../core/block-tree';
import { bytesToBase64, base64ToBytes } from '../core/base64';
import { nodeToMarkdown } from '../core/export';
import { nowIso } from '../core/ids';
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
import { docToNode } from '../editor/node-doc';
import { yDocFromNode, yDocToDoc } from '../editor/yjs-node';
import {
  META_DOC,
  META_REMOTE_ORIGIN,
  META_SEED_ORIGIN,
  createMetaDoc,
  diffMeta,
  isMetaDocEmpty,
  latestMetaAt,
  nodeFields,
  readMeta,
  seedMetaDoc,
  writeEdge,
  writeNodeFields,
  writePosition,
  type MetaDiff,
  type MetaNode,
  type MetaSnapshot,
  type NodeFields,
} from '../sync/meta-doc';
import {
  SyncTransport,
  type SyncEntryKind,
  type SyncJournalEntry,
} from '../sync/sync-transport.service';
import { MetaClock } from '../sync/meta-clock';
import {
  isNewerStamp,
  loadSnapshotStamps,
  saveSnapshotStamps,
  type SnapshotStamp,
} from '../sync/snapshot-stamp';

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

export interface RemoteDocUpdate {
  name: string;
  kind: SyncEntryKind;
  update: Uint8Array;
}

const EMPTY_GRAPH: GraphFile = {
  version: 1,
  nodes: {},
  edges: [],
  views: [],
  threads: [],
};

@Injectable({ providedIn: 'root' })
export class VaultService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly transport = inject(SyncTransport);

  readonly manifest = signal<VaultManifest | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly lastEvent = signal<VaultChangedEvent | null>(null);
  readonly remoteDocUpdate = signal<RemoteDocUpdate | null>(null);
  readonly metaChanged = signal(0);

  readonly root = computed(() => this.manifest()?.root ?? null);
  readonly nodes = computed(() => this.manifest()?.nodes ?? []);
  readonly graph = computed(() => this.manifest()?.graph ?? null);

  readonly isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

  private unlisten: UnlistenFn | null = null;
  private refreshTimer: number | null = null;
  private metaDoc: Y.Doc | null = null;
  private metaLoad: Promise<Y.Doc | null> | null = null;
  private metaPersistTimer: number | null = null;
  private metaDirty = false;
  private nodeDocs = new Set<string>();
  private nodeLocks = new Map<string, Promise<void>>();
  private readonly snapshotStamps = loadSnapshotStamps();
  private readonly metaClock = new MetaClock();

  constructor() {
    if (this.isTauri) {
      void this.init().catch((error) => this.error.set(String(error)));
    }

    this.destroyRef.onDestroy(() => {
      this.unlisten?.();
      if (this.refreshTimer !== null) {
        window.clearTimeout(this.refreshTimer);
      }
      if (this.metaPersistTimer !== null) {
        window.clearTimeout(this.metaPersistTimer);
      }
      this.resetMetaDoc();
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
      if (this.manifest()?.root !== manifest.root) {
        this.resetMetaDoc();
      }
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
      this.resetMetaDoc();
      this.manifest.set(manifest);
    }
  }

  async createVault(title = '选择 Maru Vault 文件夹'): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    const selected = await open({
      directory: true,
      multiple: false,
      title,
    });

    if (!selected || Array.isArray(selected)) {
      return;
    }

    const manifest = await this.run(() =>
      invoke<VaultManifest>('create_vault', { path: selected }),
    );

    if (manifest) {
      this.resetMetaDoc();
      this.manifest.set(manifest);
    }
  }

  async closeVault(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    await this.runVoid(() => invoke<void>('close_vault'));
    this.resetMetaDoc();
    this.manifest.set(null);
  }

  async listNodeIds(): Promise<string[]> {
    if (!this.isTauri) {
      return this.nodes().map((node) => node.id);
    }

    const ids = await this.run(() => invoke<string[]>('list_node_ids'));
    return ids ?? this.nodes().map((node) => node.id);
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
   * The single write entry point. Metadata ops are also folded into the meta
   * Y.Doc first; Rust still performs the JSON projection through `apply_ops`
   * so search, backlinks and the WAL keep working unchanged.
   */
  async apply(ops: VaultOp[], label = 'apply'): Promise<ApplyResult | null> {
    if (!this.isTauri) {
      return null;
    }

    const meta = await this.ensureMetaDoc();
    const at = this.metaClock.next();
    const deviceId = this.transport.identity()?.deviceId ?? 'local-device';
    const prepared: VaultOp[] = [];
    const snapshots: { name: string; data: string }[] = [];
    let metaChanged = false;

    for (const op of ops) {
      switch (op.op) {
        case 'writeNode': {
          let node = op.node as MaruNode;

          if (meta) {
            const previous = readMeta(meta).nodes.get(node.id);
            const fields = nodeFields(node);
            const changed: NodeFields = {};

            if (!previous) {
              Object.assign(changed, fields);
            } else if (previous.title !== fields.title) {
              // Status/tags/kind/tombstone are owned by their dedicated ops.
              // A stale editor projection must not write them back after a
              // remote change; only the title is edited through writeNode.
              changed.title = fields.title;
            }

            if (Object.keys(changed).length > 0) {
              writeNodeFields(meta, deviceId, node.id, changed, at);
              metaChanged = true;
            }

            node = mergeMetaIntoNode(node, readMeta(meta).nodes.get(node.id));
          }

          await this.ensureNodeDoc(node);
          prepared.push({ op: 'writeNode', node: toNodeFile(node) });
          break;
        }
        case 'addEdge':
          if (meta) {
            writeEdge(meta, deviceId, op.edge, true, at);
            metaChanged = true;
          }
          prepared.push(op);
          break;
        case 'removeEdge': {
          if (meta) {
            const edge = readMeta(meta).edges.get(op.id) ?? this.edgeFromGraph(op.id);

            if (edge) {
              writeEdge(meta, deviceId, edge, false, at);
              metaChanged = true;
            }
          }
          prepared.push(op);
          break;
        }
        case 'setNodeStatus':
          if (meta) {
            writeNodeFields(meta, deviceId, op.id, { status: op.status }, at);
            metaChanged = true;
          }
          prepared.push(op);
          break;
        case 'setNodePosition':
          if (meta) {
            writePosition(meta, deviceId, op.id, op.position, at);
            metaChanged = true;
          }
          prepared.push(op);
          break;
        case 'clearNodePositions':
          if (meta) {
            for (const id of readMeta(meta).positions.keys()) {
              writePosition(meta, deviceId, id, null, at);
            }
            metaChanged = true;
          }
          prepared.push(op);
          break;
        case 'deleteNode':
          if (meta) {
            writeNodeFields(meta, deviceId, op.id, { deletedAt: at }, at);
            metaChanged = true;
          }
          prepared.push(op);
          break;
        case 'restoreNode':
          if (meta) {
            writeNodeFields(meta, deviceId, op.id, { deletedAt: null }, at);
            metaChanged = true;
          }
          prepared.push(op);
          break;
        case 'writeYjs':
          prepared.push(op);

          if (op.name !== META_DOC) {
            snapshots.push({ name: op.name, data: op.data });
          }
          break;
        default:
          prepared.push(op);
          break;
      }
    }

    if (metaChanged) {
      this.metaDirty = true;
      await this.persistMetaNow();
    }

    const result = await this.applyRaw(prepared, label);

    if (result) {
      for (const snapshot of snapshots) {
        await this.publishYjsSnapshot(snapshot.name, base64ToBytes(snapshot.data));
      }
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

    const ok = await this.runVoid(() =>
      invoke<void>('write_yjs', { name, data: bytesToBase64(data) }),
    );

    if (ok && name !== META_DOC) {
      this.nodeDocs.add(name);
    }

    return ok;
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
      this.resetMetaDoc();
      await this.refresh();
      await this.transport.flush();
      await this.transport.reset();
      await this.publishVaultSnapshots();
    }

    return ok;
  }

  async purgeDeleted(olderThanDays = 7): Promise<number | null> {
    if (!this.isTauri) {
      return null;
    }

    const count = await this.run(() => invoke<number>('purge_deleted', { olderThanDays }));

    if (count !== null) {
      // The meta doc is truth; drop it so it re-seeds from the purged
      // projection instead of resurrecting removed tombstones.
      await this.writeYjs(META_DOC, new Uint8Array());
      this.resetMetaDoc();
      await this.refresh();
      await this.transport.flush();
      await this.transport.reset();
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

  /** Re-reads the vault after `vaultId` changed during a sync join. */
  async reloadAfterJoin(): Promise<void> {
    this.resetMetaDoc();
    await this.refresh();
    await this.prepareSync();
  }

  /** Makes `.bin` files current before the transport checkpoints them. */
  async flushForSync(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    const meta = await this.ensureMetaDoc();

    if (!meta) {
      return;
    }

    if (this.metaDirty || this.metaPersistTimer !== null) {
      await this.persistMetaNow();
    }

    for (const summary of this.nodes()) {
      await this.ensureNodeDocById(summary.id);
    }
  }

  /**
   * Called once after a vault becomes visible: load or seed the meta doc,
   * reconcile its projection, and make sure every node has a `.bin` and an
   * outbox entry so a second device can bootstrap.
   */
  async prepareSync(): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    const meta = await this.ensureMetaDoc();

    if (!meta) {
      return;
    }

    await this.projectMetaAll();

    const initial = (await this.transport.refreshStatus())?.localSeq === 0;

    if (initial) {
      await this.publishYjsSnapshot(META_DOC, Y.encodeStateAsUpdate(meta));
    }

    for (const summary of this.nodes()) {
      const bytes = await this.readYjs(summary.id);

      if (bytes && bytes.length) {
        this.nodeDocs.add(summary.id);

        if (initial) {
          await this.publishYjsSeed(summary.id, bytes);
        }

        continue;
      }

      const node = await this.readNode(summary.id);

      if (!node) {
        continue;
      }

      const doc = yDocFromNode(node);
      const state = Y.encodeStateAsUpdate(doc);
      doc.destroy();

      await this.writeYjs(summary.id, state);
      await this.publishYjsSeed(summary.id, state);
    }
  }

  async publishYjsUpdate(name: string, update: Uint8Array): Promise<void> {
    if (!name) {
      return;
    }

    await this.transport.enqueue(name, 'update', update);
  }

  /** A base seed is merge-safe; applying it twice does not duplicate blocks. */
  async publishYjsSeed(name: string, bytes: Uint8Array): Promise<void> {
    if (!name || bytes.length === 0) {
      return;
    }

    await this.transport.enqueue(name, 'seed', bytes);
  }

  /** Re-publishes the restored projection as replacement snapshots. */
  private async publishVaultSnapshots(): Promise<void> {
    const meta = await this.ensureMetaDoc();

    if (meta) {
      await this.persistMetaNow();
      await this.publishYjsSnapshot(META_DOC, Y.encodeStateAsUpdate(meta));
    }

    for (const id of await this.listNodeIds()) {
      let bytes = await this.readYjs(id);

      if (!bytes || bytes.length === 0) {
        const node = await this.readNode(id);

        if (!node) {
          continue;
        }

        const doc = yDocFromNode(node);
        bytes = Y.encodeStateAsUpdate(doc);
        doc.destroy();
        await this.writeYjs(id, bytes);
      }

      await this.publishYjsSnapshot(id, bytes);
    }
  }

  async publishYjsSnapshot(name: string, bytes: Uint8Array): Promise<void> {
    if (!name || bytes.length === 0) {
      return;
    }

    if (name !== META_DOC) {
      this.recordSnapshotStamp(name, {
        at: this.metaClock.next(),
        device: this.transport.identity()?.deviceId ?? 'local-device',
      });
    }

    await this.transport.enqueue(name, 'snapshot', bytes);
  }

  private recordSnapshotStamp(name: string, stamp: SnapshotStamp): void {
    this.snapshotStamps.set(name, stamp);
    saveSnapshotStamps(this.snapshotStamps);
  }

  /** Applies one line from another device's log. */
  async applyRemoteEntry(entry: SyncJournalEntry): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    const data = this.transport.decode(entry);

    if (entry.doc === META_DOC) {
      await this.applyRemoteMeta(data);
      return;
    }

    const previous = this.nodeLocks.get(entry.doc) ?? Promise.resolve();
    const stamp: SnapshotStamp = {
      at: entry.at,
      device: entry.sourceDevice ?? '',
    };
    const next = previous
      .catch(() => undefined)
      .then(() => this.applyRemoteNode(entry.doc, data, entry.kind, stamp));

    this.nodeLocks.set(entry.doc, next);
    const release = (): void => {
      if (this.nodeLocks.get(entry.doc) === next) {
        this.nodeLocks.delete(entry.doc);
      }
    };
    void next.then(release, release);

    await next;
  }

  private resetMetaDoc(): void {
    if (this.metaPersistTimer !== null) {
      window.clearTimeout(this.metaPersistTimer);
      this.metaPersistTimer = null;
    }

    this.metaDoc?.destroy();
    this.metaDoc = null;
    this.metaLoad = null;
    this.metaDirty = false;
    this.nodeDocs.clear();
    this.nodeLocks.clear();
  }

  private async ensureMetaDoc(): Promise<Y.Doc | null> {
    if (!this.isTauri) {
      return null;
    }

    if (this.metaDoc) {
      return this.metaDoc;
    }

    if (this.metaLoad) {
      return this.metaLoad;
    }

    const loading = this.loadMetaDoc();
    this.metaLoad = loading;

    try {
      return await loading;
    } finally {
      if (this.metaLoad === loading) {
        this.metaLoad = null;
      }
    }
  }

  private async loadMetaDoc(): Promise<Y.Doc | null> {
    const identity = await this.transport.ensureIdentity();
    const deviceId = identity?.deviceId ?? 'local-device';
    let doc = createMetaDoc();
    const bytes = await this.readYjs(META_DOC);

    if (bytes && bytes.length) {
      try {
        Y.applyUpdate(doc, bytes);
      } catch {
        // A corrupt meta file must not brick the vault; reseed from JSON.
        doc.destroy();
        doc = createMetaDoc();
      }
    }

    let seeded = false;

    if (isMetaDocEmpty(doc)) {
      const graph = (await this.readGraph()) ?? this.manifest()?.graph ?? EMPTY_GRAPH;
      const nodes = await this.readAllNodes();
      seeded = seedMetaDoc(doc, graph, nodes, deviceId);
      await this.writeYjs(META_DOC, Y.encodeStateAsUpdate(doc));
    }

    this.metaDoc = doc;
    this.metaClock.observe(latestMetaAt(doc));
    doc.on('update', (update, origin) => {
      if (origin === META_REMOTE_ORIGIN || origin === META_SEED_ORIGIN) {
        return;
      }

      this.metaDirty = true;
      this.scheduleMetaPersist();
      void this.transport.enqueue(META_DOC, 'update', update);
    });

    if (seeded) {
      await this.transport.enqueue(META_DOC, 'snapshot', Y.encodeStateAsUpdate(doc));
    }

    return doc;
  }

  private scheduleMetaPersist(): void {
    if (this.metaPersistTimer !== null) {
      window.clearTimeout(this.metaPersistTimer);
    }

    this.metaPersistTimer = window.setTimeout(() => {
      this.metaPersistTimer = null;
      void this.persistMetaNow();
    }, 150);
  }

  private async persistMetaNow(): Promise<void> {
    if (this.metaPersistTimer !== null) {
      window.clearTimeout(this.metaPersistTimer);
      this.metaPersistTimer = null;
    }

    if (!this.metaDoc) {
      return;
    }

    const saved = await this.writeYjs(META_DOC, Y.encodeStateAsUpdate(this.metaDoc));

    if (saved) {
      this.metaDirty = false;
    }
  }

  private async readAllNodes(): Promise<MaruNode[]> {
    const ids = await this.listNodeIds();
    const nodes = await Promise.all(ids.map((id) => this.readNode(id)));

    return nodes.filter((node): node is MaruNode => node !== null);
  }

  private async ensureNodeDocById(id: string): Promise<void> {
    if (this.nodeDocs.has(id)) {
      return;
    }

    const bytes = await this.readYjs(id);

    if (bytes && bytes.length) {
      this.nodeDocs.add(id);
      return;
    }

    const node = await this.readNode(id);

    if (node) {
      await this.ensureNodeDoc(node);
    }
  }

  private async ensureNodeDoc(node: MaruNode): Promise<void> {
    if (this.nodeDocs.has(node.id)) {
      return;
    }

    const bytes = await this.readYjs(node.id);

    if (bytes && bytes.length) {
      this.nodeDocs.add(node.id);
      return;
    }

    const doc = yDocFromNode(node);
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();

    await this.writeYjs(node.id, state);
    this.nodeDocs.add(node.id);
    await this.publishYjsSeed(node.id, state);
  }

  private async applyRaw(ops: VaultOp[], label: string): Promise<ApplyResult | null> {
    if (ops.length === 0) {
      return null;
    }

    const result = await this.run(() => invoke<ApplyResult>('apply_ops', { ops, label }));

    if (result) {
      this.patch(result);
    }

    return result;
  }

  private edgeFromGraph(id: string): Edge | undefined {
    return this.graph()?.edges.find((edge) => edge.id === id && !edge.derived);
  }

  private async applyRemoteMeta(update: Uint8Array): Promise<void> {
    const doc = await this.ensureMetaDoc();

    if (!doc) {
      return;
    }

    const before = readMeta(doc);
    Y.applyUpdate(doc, update, META_REMOTE_ORIGIN);
    const after = readMeta(doc);
    this.metaClock.observe(latestMetaAt(doc));
    const diff = diffMeta(before, after);

    await this.persistMetaNow();
    await this.projectMeta(before, after, diff);
    this.metaChanged.update((version) => version + 1);
  }

  private async applyRemoteNode(
    id: string,
    update: Uint8Array,
    kind: SyncEntryKind,
    source: SnapshotStamp,
  ): Promise<void> {
    const meta = await this.ensureMetaDoc();
    const metaNode = meta ? readMeta(meta).nodes.get(id) : undefined;
    let node = await this.readNode(id);
    const doc = new Y.Doc();

    if (kind === 'snapshot') {
      if (!isNewerStamp(source, this.snapshotStamps.get(id))) {
        doc.destroy();
        return;
      }

      this.metaClock.observe(source.at);
      await this.writeYjs(id, update);
      Y.applyUpdate(doc, update);
      this.nodeDocs.add(id);
      this.recordSnapshotStamp(id, source);
    } else {
      const bytes = await this.readYjs(id);

      if (bytes && bytes.length) {
        Y.applyUpdate(doc, bytes);
      }

      Y.applyUpdate(doc, update);
      await this.writeYjs(id, Y.encodeStateAsUpdate(doc));
      this.nodeDocs.add(id);
    }

    if (!node) {
      node = createNode({
        id,
        title: metaNode?.title ?? '',
        kind: metaNode?.kind ?? 'thought',
        status: metaNode?.status ?? 'active',
        at: metaNode?.createdAt || nowIso(),
      });
    }

    const projected = mergeMetaIntoNode(
      docToNode(node, yDocToDoc(doc), nowIso(), metaNode?.title ?? nodeTitle(node)),
      metaNode,
    );
    const ops: VaultOp[] = [{ op: 'writeNode', node: toNodeFile(projected) }];

    if (projected.deletedAt) {
      ops.push({ op: 'deleteNode', id: projected.id });
    }

    await this.applyRaw(ops, 'sync.node');
    this.remoteDocUpdate.set({ name: id, kind, update });
    doc.destroy();
  }

  private async projectMetaAll(): Promise<void> {
    const doc = await this.ensureMetaDoc();

    if (!doc) {
      return;
    }

    const before = readMeta(doc);
    const nodes = await this.readAllNodes();
    let added = false;

    doc.transact(() => {
      for (const node of nodes) {
        if (before.nodes.has(node.id)) {
          continue;
        }

        writeNodeFields(
          doc,
          this.transport.identity()?.deviceId ?? 'local-device',
          node.id,
          nodeFields(node),
          this.metaClock.next(),
        );
        added = true;
      }
    }, 'meta-local');

    const after = readMeta(doc);

    if (added) {
      await this.persistMetaNow();
    }

    // Startup is the one moment worth reconciling every projection: a file can
    // be missing or stale while the meta doc still knows about it.
    await this.projectMeta(before, after, {
      nodeIds: new Set(after.nodes.keys()),
      edgesChanged: true,
      positionsChanged: true,
    });
  }

  private async projectMeta(
    before: MetaSnapshot,
    after: MetaSnapshot,
    diff: MetaDiff,
  ): Promise<void> {
    const ops: VaultOp[] = [];
    const graph =
      diff.edgesChanged || diff.positionsChanged ? ((await this.readGraph()) ?? EMPTY_GRAPH) : null;

    if (graph && diff.edgesChanged) {
      const current = new Map(
        graph.edges
          .filter((edge) => !edge.derived && edge.type !== 'references')
          .map((edge) => [edge.id, edge]),
      );

      for (const [id, edge] of after.edges) {
        if (JSON.stringify(current.get(id)) !== JSON.stringify(edge)) {
          ops.push({ op: 'addEdge', edge });
        }
      }

      for (const id of current.keys()) {
        if (!after.edges.has(id)) {
          ops.push({ op: 'removeEdge', id });
        }
      }
    }

    if (graph && diff.positionsChanged) {
      const ids = new Set([
        ...Object.keys(graph.nodes),
        ...before.positions.keys(),
        ...after.positions.keys(),
      ]);

      for (const id of ids) {
        const position = after.positions.get(id) ?? null;

        if (JSON.stringify(graph.nodes[id]?.position) !== JSON.stringify(position)) {
          ops.push({ op: 'setNodePosition', id, position });
        }
      }
    }

    for (const id of diff.nodeIds) {
      const metaNode = after.nodes.get(id);

      if (!metaNode) {
        continue;
      }

      const node = await this.readNode(id);

      if (!node) {
        let skeleton = createNode({
          id,
          title: metaNode.title,
          kind: metaNode.kind,
          status: metaNode.status,
          at: metaNode.createdAt || nowIso(),
        });
        skeleton = {
          ...skeleton,
          tags: [...metaNode.tags],
          ...(metaNode.deletedAt ? { deletedAt: metaNode.deletedAt } : {}),
        };
        ops.push({ op: 'writeNode', node: toNodeFile(skeleton) });

        if (skeleton.deletedAt) {
          ops.push({ op: 'deleteNode', id });
        }

        continue;
      }

      const merged = mergeMetaIntoNode(node, metaNode);

      if (JSON.stringify(merged) !== JSON.stringify(node)) {
        ops.push({ op: 'writeNode', node: toNodeFile(merged) });

        if (merged.deletedAt) {
          ops.push({ op: 'deleteNode', id });
        }
      }
    }

    await this.applyRaw(ops, 'meta.project');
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

/** Projects the shared fields from the meta doc onto a node JSON value. */
function mergeMetaIntoNode(node: MaruNode, meta: MetaNode | undefined): MaruNode {
  if (!meta) {
    return node;
  }

  let next = node;
  const root = rootBlockOf(node);

  if (meta.title !== root.content) {
    next = setNodeTitle(next, meta.title);
  }

  if (next.kind !== meta.kind) {
    next = { ...next, kind: meta.kind };
  }

  if (next.status !== meta.status) {
    next = { ...next, status: meta.status };
  }

  if (JSON.stringify(next.tags) !== JSON.stringify(meta.tags)) {
    next = { ...next, tags: [...meta.tags] };
  }

  if (meta.deletedAt) {
    if (next.deletedAt !== meta.deletedAt) {
      next = { ...next, deletedAt: meta.deletedAt };
    }
  } else if (next.deletedAt) {
    const copy = { ...next };
    delete copy.deletedAt;
    next = copy;
  }

  return next;
}

function fileStem(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.slice(0, 60) || 'untitled';
}
