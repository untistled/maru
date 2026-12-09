import {
  Component,
  ElementRef,
  HostListener,
  ViewChild,
  effect,
  inject,
  signal,
} from '@angular/core';
import { seedExampleVault } from '../services/example-vault';
import { VaultService } from '../services/vault.service';
import { HistoryService } from '../workbench/history.service';
import { WorkbenchStore } from '../workbench/workbench.store';
import { OnboardingService } from './onboarding.service';
import { ThemeService, type Theme } from './theme.service';

@Component({
  selector: 'app-onboarding',
  templateUrl: './onboarding.html',
  styleUrl: './onboarding.scss',
})
export class Onboarding {
  readonly onboarding = inject(OnboardingService);
  readonly theme = inject(ThemeService);
  readonly vault = inject(VaultService);

  private readonly store = inject(WorkbenchStore);
  private readonly commands = inject(HistoryService);

  readonly creatingExample = signal(false);
  readonly exampleError = signal('');

  @ViewChild('panel')
  private panel?: ElementRef<HTMLElement>;

  constructor() {
    effect(() => {
      if (this.onboarding.open()) {
        window.setTimeout(() => this.panel?.nativeElement.focus(), 0);
      }
    });
  }

  chooseTheme(theme: Theme): void {
    this.theme.set(theme);
  }

  async createExample(): Promise<void> {
    if (!this.vault.isTauri || this.creatingExample()) {
      return;
    }

    this.creatingExample.set(true);
    this.exampleError.set('');

    try {
      await this.vault.createVault('选择文件夹放示例 Vault');

      if (!this.vault.manifest()) {
        const error = this.vault.error();
        if (error) {
          this.exampleError.set(error);
        }
        return;
      }

      this.commands.clear();
      this.store.afterVaultChange();

      if (this.vault.nodes().length > 0) {
        this.exampleError.set('这个文件夹已经有内容；请换一个空文件夹再试。');
        return;
      }

      const rootId = await seedExampleVault(this.vault);

      if (!rootId) {
        this.exampleError.set('示例 Vault 创建失败，请换一个空文件夹再试。');
        return;
      }

      this.store.afterVaultChange();
      this.store.focus(rootId, 'replace');
      this.store.setMode('flow');
      this.onboarding.finish();
    } finally {
      this.creatingExample.set(false);
    }
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (!this.onboarding.open()) {
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      this.onboarding.skip();
      return;
    }

    if (event.key === 'Tab') {
      this.trapFocus(event);
    }
  }

  private trapFocus(event: KeyboardEvent): void {
    const panel = this.panel?.nativeElement;

    if (!panel) {
      return;
    }

    const focusable = panel.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );

    if (focusable.length === 0) {
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;

    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }
}
