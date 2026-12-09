import { Component, effect, inject, signal } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { WindowChrome } from '../chrome/window-chrome';
import { OnboardingService } from '../onboarding/onboarding.service';
import { ThemeService, type Theme } from '../onboarding/theme.service';
import { VaultService, type SnapshotInfo } from '../services/vault.service';
import { syncAvailable } from '../sync/sync.feature';
import { SyncService } from '../sync/sync.service';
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
  readonly sync = inject(SyncService);
  readonly chrome = inject(WindowChrome);
  readonly onboarding = inject(OnboardingService);
  readonly theme = inject(ThemeService);
  readonly syncVisible = syncAvailable();

  private readonly store = inject(WorkbenchStore);
  private readonly commands = inject(HistoryService);

  readonly snapshots = signal<SnapshotInfo[]>([]);
  readonly status = signal('');
  readonly confirmRestore = signal<string | null>(null);
  readonly confirmPurge = signal(false);
  readonly joinVaultId = signal('');

  constructor() {
    effect(() => {
      if (this.settings.open()) {
        void this.refreshSnapshots();
      }
    });
  }

  async refreshSnapshots(): Promise<void> {
    if (!this.vault.root()) {
      this.snapshots.set([]);
      return;
    }

    this.snapshots.set(await this.vault.listSnapshots());
  }

  async snapshotNow(): Promise<void> {
    if (!this.vault.root()) {
      this.status.set('请先打开 Vault');
      return;
    }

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

  chooseTheme(theme: Theme): void {
    this.theme.set(theme);
  }

  openGuide(): void {
    this.settings.close();
    this.onboarding.openGuide();
  }

  async openLogs(): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    try {
      await invoke('open_logs_dir');
      this.status.set('已打开日志文件夹');
    } catch (error) {
      this.status.set(String(error));
    }
  }

  async chooseSyncDir(): Promise<void> {
    if (await this.sync.chooseDir()) {
      this.status.set('已连接同步文件夹');
    }
  }

  async syncNow(): Promise<void> {
    if (!this.sync.syncDir()) {
      this.status.set('请先选择同步文件夹');
      return;
    }

    await this.sync.syncNow();
    this.status.set('同步完成');
  }

  async compactSync(): Promise<void> {
    if (!this.vault.root()) {
      this.status.set('请先打开 Vault');
      return;
    }

    const result = await this.sync.compactNow();

    if (result) {
      this.status.set(
        `已压缩：outbox ${result.outboxEntries} 条，共享日志 ${result.sharedEntries} 条`,
      );
    }
  }

  disableSync(): void {
    this.sync.disable();
    this.status.set('已停止同步；本地 outbox 会保留');
  }

  async joinExistingVault(): Promise<void> {
    const id = this.joinVaultId().trim();

    if (!id) {
      this.status.set('请输入另一台设备上的 Vault ID');
      return;
    }

    const joined = await this.sync.joinExisting(id);

    if (joined) {
      this.joinVaultId.set('');
      this.status.set('已加入同步 Vault');
    }
  }

  async toggleNativeTitlebar(): Promise<void> {
    const next = !this.chrome.nativeTitlebar();
    await this.chrome.setNativeTitlebar(next);
    this.status.set(next ? '已切换为系统标题栏' : '已切换为 Maru 标题栏');
  }

  deviceCount(): number {
    const keys = Object.keys(this.sync.status()?.offsets ?? {});
    const devices = new Set(keys.map((key) => key.split('-g')[0]));
    return devices.size;
  }

  shortId(value: string | undefined | null): string {
    return value ? `${value.slice(0, 6)}…${value.slice(-4)}` : '—';
  }

  stamp(value: string | undefined | null): string {
    return value ? new Date(value).toLocaleString() : '从未';
  }
}
