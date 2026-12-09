import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { base64ToBytes, bytesToBase64 } from '../core/base64';
import { isUlid } from '../core/ids';

const SYNC_DIR_KEY = 'maru.sync.dir';

export type SyncEntryKind = 'update' | 'seed' | 'checkpoint' | 'snapshot';

export interface SyncIdentity {
  vaultId: string;
  deviceId: string;
}

export interface SyncStatus {
  vaultId: string;
  deviceId: string;
  localSeq: number;
  pushedSeq: number;
  pending: number;
  sharedGeneration: number;
  checkpointAt?: string | null;
  offsets: Record<string, number>;
  lastPushAt?: string | null;
  lastPullAt?: string | null;
  lastError?: string | null;
}

export interface SyncChunk {
  deviceId: string;
  start: number;
  nextOffset: number;
  data: string;
}

export interface SyncJournalEntry {
  seq: number;
  at: string;
  doc: string;
  kind: SyncEntryKind;
  hash: string;
  data: string;
  /** Filled from the log filename when parsing a pulled chunk. */
  sourceDevice?: string;
}

export interface SyncAppendResult {
  seq: number;
  appended: boolean;
  pending: number;
}

export interface SyncCompactResult {
  outboxEntries: number;
  sharedEntries: number;
  generation: number;
  outboxBytes: number;
  sharedBytes: number;
}

function readStoredDir(): string | null {
  if (typeof localStorage === 'undefined') {
    return null;
  }

  return localStorage.getItem(SYNC_DIR_KEY);
}

/**
 * File transport for A1. The outbox lives inside the vault; the shared folder
 * only receives append-only per-device logs (see ADR 0013).
 */
@Injectable({ providedIn: 'root' })
export class SyncTransport {
  private readonly destroyRef = inject(DestroyRef);

  readonly identity = signal<SyncIdentity | null>(null);
  readonly status = signal<SyncStatus | null>(null);
  readonly syncDir = signal<string | null>(readStoredDir());
  readonly lastError = signal<string | null>(null);
  readonly busy = signal(false);

  readonly isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

  private identityPromise: Promise<SyncIdentity | null> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.queue = Promise.resolve();
    });
  }

  resetIdentity(): void {
    this.identity.set(null);
    this.status.set(null);
    this.identityPromise = null;
  }

  async ensureIdentity(): Promise<SyncIdentity | null> {
    if (!this.isTauri) {
      return null;
    }

    const current = this.identity();

    if (current) {
      return current;
    }

    this.identityPromise ??= invoke<SyncIdentity>('sync_identity')
      .then((identity) => {
        this.identity.set(identity);
        return identity;
      })
      .catch((error: unknown) => {
        this.lastError.set(String(error));
        return null;
      })
      .finally(() => {
        this.identityPromise = null;
      });

    return this.identityPromise;
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  /** Appends one Yjs update (or full snapshot) to the local outbox. */
  enqueue(doc: string, kind: SyncEntryKind, data: Uint8Array): Promise<void> {
    if (!this.isTauri) {
      return Promise.resolve();
    }

    this.queue = this.queue.then(async () => {
      const identity = await this.ensureIdentity();

      if (!identity) {
        return;
      }

      try {
        await invoke<SyncAppendResult>('sync_append', {
          doc,
          kind,
          data: bytesToBase64(data),
          deviceId: identity.deviceId,
        });
      } catch (error) {
        this.lastError.set(String(error));
      }
    });

    return this.queue;
  }

  async push(): Promise<number> {
    const dir = this.syncDir();
    const identity = await this.ensureIdentity();

    if (!this.isTauri || !dir || !identity) {
      return 0;
    }

    this.busy.set(true);

    try {
      const result = await invoke<{ pushed: number; pending: number }>('sync_push', {
        syncDir: dir,
        deviceId: identity.deviceId,
      });
      this.lastError.set(null);
      return result.pushed;
    } catch (error) {
      this.lastError.set(String(error));
      return 0;
    } finally {
      this.busy.set(false);
      await this.refreshStatus();
    }
  }

  async pull(): Promise<SyncChunk[]> {
    const dir = this.syncDir();
    const identity = await this.ensureIdentity();

    if (!this.isTauri || !dir || !identity) {
      return [];
    }

    try {
      return await invoke<SyncChunk[]>('sync_pull', {
        syncDir: dir,
        deviceId: identity.deviceId,
      });
    } catch (error) {
      this.lastError.set(String(error));
      return [];
    }
  }

  async ack(chunks: SyncChunk[]): Promise<void> {
    if (!this.isTauri) {
      return;
    }

    try {
      await invoke<void>('sync_ack', {
        acks: chunks.map((chunk) => ({
          deviceId: chunk.deviceId,
          offset: chunk.nextOffset,
        })),
      });
    } catch (error) {
      this.lastError.set(String(error));
    }
  }

  async putBlob(hash: string, data: Uint8Array): Promise<boolean> {
    const dir = this.syncDir();

    if (!this.isTauri || !dir) {
      return false;
    }

    try {
      return await invoke<boolean>('sync_blob_put', {
        syncDir: dir,
        hash,
        data: bytesToBase64(data),
      });
    } catch (error) {
      this.lastError.set(String(error));
      return false;
    }
  }

  async getBlob(hash: string): Promise<Uint8Array | null> {
    const dir = this.syncDir();

    if (!this.isTauri || !dir) {
      return null;
    }

    try {
      const encoded = await invoke<string | null>('sync_blob_get', {
        syncDir: dir,
        hash,
      });
      return encoded ? base64ToBytes(encoded) : null;
    } catch (error) {
      this.lastError.set(String(error));
      return null;
    }
  }

  async joinVault(vaultId: string): Promise<boolean> {
    const dir = this.syncDir();
    const identity = await this.ensureIdentity();

    if (!this.isTauri || !dir || !identity) {
      return false;
    }

    try {
      await invoke<void>('sync_join', {
        syncDir: dir,
        vaultId,
        deviceId: identity.deviceId,
      });
      this.resetIdentity();
      return true;
    } catch (error) {
      this.lastError.set(String(error));
      return false;
    }
  }

  async reset(): Promise<boolean> {
    const identity = await this.ensureIdentity();

    if (!this.isTauri || !identity) {
      return false;
    }

    try {
      await invoke<void>('sync_reset', { deviceId: identity.deviceId });
      await this.refreshStatus();
      return true;
    } catch (error) {
      this.lastError.set(String(error));
      return false;
    }
  }

  async compact(force = false): Promise<SyncCompactResult | null> {
    const identity = await this.ensureIdentity();

    if (!this.isTauri || !identity) {
      return null;
    }

    try {
      const result = await invoke<SyncCompactResult>('sync_compact', {
        syncDir: this.syncDir(),
        deviceId: identity.deviceId,
        force,
      });
      await this.refreshStatus();
      return result;
    } catch (error) {
      this.lastError.set(String(error));
      return null;
    }
  }

  async refreshStatus(): Promise<SyncStatus | null> {
    const identity = await this.ensureIdentity();

    if (!this.isTauri || !identity) {
      return null;
    }

    try {
      const status = await invoke<SyncStatus>('sync_status', {
        deviceId: identity.deviceId,
      });
      this.status.set(status);
      return status;
    } catch (error) {
      this.lastError.set(String(error));
      return null;
    }
  }

  async chooseDir(): Promise<boolean> {
    if (!this.isTauri) {
      return false;
    }

    const selected = await open({
      directory: true,
      multiple: false,
      title: '选择同步文件夹',
    });

    if (!selected || Array.isArray(selected)) {
      return false;
    }

    this.setDir(selected);
    return true;
  }

  setDir(dir: string | null): void {
    this.syncDir.set(dir);

    if (typeof localStorage !== 'undefined') {
      if (dir) {
        localStorage.setItem(SYNC_DIR_KEY, dir);
      } else {
        localStorage.removeItem(SYNC_DIR_KEY);
      }
    }
  }

  decode(entry: SyncJournalEntry): Uint8Array {
    return base64ToBytes(entry.data);
  }

  parseChunk(chunk: SyncChunk): SyncJournalEntry[] {
    const entries: SyncJournalEntry[] = [];
    const sourceDevice = chunk.deviceId.split('-g')[0];

    for (const line of chunk.data.split('\n')) {
      if (!line.trim()) {
        continue;
      }

      try {
        const value = JSON.parse(line) as SyncJournalEntry;

        if (
          typeof value.doc === 'string' &&
          (value.doc === 'meta' || isUlid(value.doc)) &&
          (value.kind === 'update' ||
            value.kind === 'seed' ||
            value.kind === 'checkpoint' ||
            value.kind === 'snapshot') &&
          typeof value.data === 'string'
        ) {
          try {
            base64ToBytes(value.data);
            entries.push({ ...value, sourceDevice });
          } catch {
            // A corrupted line should not wedge the whole log.
          }
        }
      } catch {
        // A partial line can only appear at a chunk boundary; the next read
        // starts after the last newline, so a malformed line is skipped.
      }
    }

    return entries;
  }
}
