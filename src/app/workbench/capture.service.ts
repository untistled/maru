import { Injectable, inject, signal } from '@angular/core';
import { createNode } from '../core/block-tree';
import { toNodeFile } from '../core/serialization';
import { VaultService } from '../services/vault.service';
import { HistoryService } from './history.service';
import { WorkbenchStore } from './workbench.store';

/**
 * Global quick capture: write a thought without leaving the current view.
 * The node is created empty apart from its title and focused afterwards.
 */
@Injectable({ providedIn: 'root' })
export class CaptureService {
  private readonly vault = inject(VaultService);
  private readonly commands = inject(HistoryService);
  private readonly store = inject(WorkbenchStore);

  readonly open = signal(false);
  readonly draft = signal('');
  readonly busy = signal(false);

  toggle(): void {
    if (!this.vault.isTauri) {
      return;
    }

    const next = !this.open();
    this.open.set(next);

    if (!next) {
      this.draft.set('');
    }
  }

  close(): void {
    this.open.set(false);
    this.draft.set('');
  }

  setDraft(value: string): void {
    this.draft.set(value);
  }

  async submit(): Promise<void> {
    const title = this.draft().trim();

    if (!title || this.busy()) {
      return;
    }

    this.busy.set(true);
    const node = createNode({ title });
    const result = await this.vault.apply([{ op: 'writeNode', node: toNodeFile(node) }], 'capture');
    this.busy.set(false);

    if (!result) {
      return;
    }

    this.commands.record(
      '快速捕捉',
      [{ op: 'deleteNode', id: node.id }],
      [{ op: 'restoreNode', id: node.id }],
    );

    this.close();
    this.store.setMode('flow');
    this.store.focus(node.id, 'replace');
  }
}
