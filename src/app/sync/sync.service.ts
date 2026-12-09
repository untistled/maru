import { DestroyRef, Injectable, computed, effect, inject } from '@angular/core';
import { VaultService } from '../services/vault.service';
import { syncAvailable } from './sync.feature';
import { SyncTransport, type SyncCompactResult } from './sync-transport.service';

const POLL_MS = 5000;
const MAINTENANCE_MS = 5 * 60 * 1000;

/**
 * Drives the A1 sync loop: push the local outbox, pull complete lines from
 * other devices, apply them, then acknowledge the byte offsets (see ADR 0013).
 */
@Injectable({ providedIn: 'root' })
export class SyncService {
  private readonly vault = inject(VaultService);
  private readonly transport = inject(SyncTransport);
  private readonly destroyRef = inject(DestroyRef);

  readonly identity = this.transport.identity;
  readonly status = this.transport.status;
  readonly syncDir = this.transport.syncDir;
  readonly lastError = this.transport.lastError;
  readonly busy = this.transport.busy;
  readonly paused = computed(() => !this.syncDir());

  private startedRoot: string | null = null;
  private startedDir: string | null = null;
  private ready: Promise<void> | null = null;
  private timer: number | null = null;
  private maintenanceTimer: number | null = null;
  private running = false;
  private compacting = false;

  constructor() {
    if (!syncAvailable()) {
      return;
    }

    effect(() => {
      const root = this.vault.manifest()?.root ?? null;
      const dir = this.syncDir();
      const rootChanged = root !== this.startedRoot;
      const dirChanged = dir !== this.startedDir;

      if (rootChanged) {
        this.startedRoot = root;
        this.ready = root ? this.start() : null;

        if (root) {
          this.startMaintenance();
        } else {
          this.stopTimer();
          this.stopMaintenance();
        }
      }

      if (rootChanged || dirChanged) {
        this.startedDir = dir;

        if (root && dir) {
          this.startTimer();
          void this.ready?.then(() => this.runCycle());
        } else {
          this.stopTimer();
        }
      }
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this.onFocus);
    }

    this.destroyRef.onDestroy(() => {
      this.stopTimer();
      this.stopMaintenance();

      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', this.onFocus);
      }
    });
  }

  async syncNow(): Promise<void> {
    if (!syncAvailable()) {
      return;
    }

    await this.ready;

    if (this.syncDir()) {
      await this.runCycle();
    }
  }

  async joinExisting(vaultId: string): Promise<boolean> {
    if (!syncAvailable()) {
      return false;
    }

    if (!(await this.transport.joinVault(vaultId))) {
      return false;
    }

    await this.transport.ensureIdentity();
    await this.vault.reloadAfterJoin();
    await this.transport.refreshStatus();
    await this.runCycle();
    return true;
  }

  async compactNow(): Promise<SyncCompactResult | null> {
    if (!syncAvailable()) {
      return null;
    }

    await this.ready;
    await this.vault.flushForSync();
    await this.transport.flush();
    return this.transport.compact(true);
  }

  async chooseDir(): Promise<boolean> {
    if (!syncAvailable()) {
      return false;
    }

    const chosen = await this.transport.chooseDir();

    if (chosen) {
      await this.syncNow();
    }

    return chosen;
  }

  disable(): void {
    this.transport.setDir(null);
    this.stopTimer();
  }

  async runCycle(): Promise<void> {
    if (!syncAvailable() || this.running || !this.syncDir()) {
      return;
    }

    this.running = true;

    try {
      await this.transport.flush();
      await this.transport.push();
      const chunks = await this.transport.pull();
      let failed = false;

      for (const chunk of chunks) {
        for (const entry of this.transport.parseChunk(chunk)) {
          try {
            await this.vault.applyRemoteEntry(entry);
          } catch (error) {
            failed = true;
            this.lastError.set(String(error));
            break;
          }
        }

        if (failed) {
          break;
        }
      }

      if (!failed) {
        await this.transport.ack(chunks);
      }

      await this.transport.refreshStatus();
      await this.compactState(false);
    } finally {
      this.running = false;
    }
  }

  private async start(): Promise<void> {
    try {
      this.transport.resetIdentity();
      const identity = await this.transport.ensureIdentity();

      if (!identity) {
        return;
      }

      await this.vault.prepareSync();
      await this.transport.refreshStatus();
    } catch (error) {
      this.lastError.set(String(error));
    }
  }

  private readonly onFocus = (): void => {
    if (this.syncDir()) {
      void this.runCycle();
    }
  };

  private async compactState(force: boolean): Promise<void> {
    if (this.compacting) {
      return;
    }

    this.compacting = true;

    try {
      await this.vault.flushForSync();
      await this.transport.flush();
      await this.transport.compact(force);
    } catch (error) {
      this.lastError.set(String(error));
    } finally {
      this.compacting = false;
    }
  }

  private startMaintenance(): void {
    if (this.maintenanceTimer !== null) {
      return;
    }

    this.maintenanceTimer = window.setInterval(() => {
      void this.compactState(false);
    }, MAINTENANCE_MS);
  }

  private stopMaintenance(): void {
    if (this.maintenanceTimer !== null) {
      window.clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
  }

  private startTimer(): void {
    if (this.timer !== null) {
      return;
    }

    this.timer = window.setInterval(() => {
      void this.runCycle();
    }, POLL_MS);
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }
}
