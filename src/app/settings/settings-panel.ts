import { Component, effect, inject, signal } from '@angular/core';
import { VaultService, type SnapshotInfo } from '../services/vault.service';
import { HistoryService } from '../workbench/history.service';
import { WorkbenchStore } from '../workbench/workbench.store';
import { SettingsService } from './settings.service';

@Component({
  selector: 'app-settings-panel',
  templateUrl: './settings-panel.html',
  styleUrl: './settings-panel.scss',
})
export class SettingsPanel {
  readonly vault = inject(VaultService);
  readonly settings = inject(SettingsService);

  private readonly store = inject(WorkbenchStore);
  private readonly commands = inject(HistoryService);

  readonly snapshots = signal<SnapshotInfo[]>([]);
  readonly status = signal('');
  readonly confirmRestore = signal<string | null>(null);
  readonly confirmPurge = signal(false);

  constructor() {
    effect(() => {
      if (this.settings.open()) {
        void this.refreshSnapshots();
      }
    });
  }

  async refreshSnapshots(): Promise<void> {
    this.snapshots.set(await this.vault.listSnapshots());
  }

  async snapshotNow(): Promise<void> {
    const created = await this.vault.snapshotNow();
    this.status.set(created ? '已生成今日快照' : '今天已有快照');
    await this.refreshSnapshots();
  }

  async restore(date: string): Promise<void> {
    if (!(await this.vault.restoreSnapshot(date))) {
      return;
    }

    this.confirmRestore.set(null);
    this.commands.clear();
    this.store.afterVaultChange();
    this.status.set(`已恢复到 ${date}`);
    await this.refreshSnapshots();
  }

  async purge(): Promise<void> {
    const count = await this.vault.purgeDeleted(7);

    if (count === null) {
      return;
    }

    this.confirmPurge.set(false);
    this.commands.clear();
    this.store.afterVaultChange();
    this.status.set(count ? `已清理 ${count} 个节点` : '没有可清理的节点');
  }
}
