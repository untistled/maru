import { Injectable, computed, inject, signal } from '@angular/core';
import { newUlid } from '../core/ids';
import { VaultService, type VaultOp } from '../services/vault.service';

export interface CommandHistoryEntry {
  id: string;
  label: string;
  undo: VaultOp[];
  redo: VaultOp[];
}

/**
 * Command-level undo for structural edits (create, park, promote, restore).
 * Text editing keeps using ProseMirror's own history; this stack is only for
 * operations that touch node files, edges or node status.
 */
@Injectable({ providedIn: 'root' })
export class HistoryService {
  private readonly vault = inject(VaultService);
  private readonly past = signal<CommandHistoryEntry[]>([]);
  private readonly future = signal<CommandHistoryEntry[]>([]);

  readonly canUndo = computed(() => this.past().length > 0);
  readonly canRedo = computed(() => this.future().length > 0);
  readonly undoLabel = computed(() => this.past().at(-1)?.label ?? null);
  readonly redoLabel = computed(() => this.future().at(-1)?.label ?? null);

  record(label: string, undo: VaultOp[], redo: VaultOp[]): void {
    const entry: CommandHistoryEntry = { id: newUlid(), label, undo, redo };

    this.past.set([...this.past(), entry].slice(-50));
    this.future.set([]);
  }

  async undo(): Promise<boolean> {
    const past = this.past();
    const entry = past.at(-1);

    if (!entry) {
      return false;
    }

    const result = await this.vault.apply(entry.undo, `undo:${entry.label}`);

    if (!result) {
      return false;
    }

    this.past.set(past.slice(0, -1));
    this.future.set([...this.future(), entry]);
    return true;
  }

  async redo(): Promise<boolean> {
    const future = this.future();
    const entry = future.at(-1);

    if (!entry) {
      return false;
    }

    const result = await this.vault.apply(entry.redo, `redo:${entry.label}`);

    if (!result) {
      return false;
    }

    this.future.set(future.slice(0, -1));
    this.past.set([...this.past(), entry]);
    return true;
  }

  clear(): void {
    this.past.set([]);
    this.future.set([]);
  }
}
