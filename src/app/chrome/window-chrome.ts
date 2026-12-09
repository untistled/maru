import { Injectable, signal } from '@angular/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

type WindowHandle = ReturnType<typeof getCurrentWindow>;

/**
 * Thin wrapper over the Tauri window API. Kept separate from the titlebar
 * component so Flow and Atlas can share double-click/maximize behavior.
 */
@Injectable({ providedIn: 'root' })
export class WindowChrome {
  readonly isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  readonly isMac =
    typeof navigator !== 'undefined' && /Mac/i.test(`${navigator.platform} ${navigator.userAgent}`);
  readonly visible = this.isTauri && !this.isMac;
  readonly maximized = signal(false);

  private readonly window: WindowHandle | null = this.isTauri ? getCurrentWindow() : null;

  constructor() {
    if (!this.window) {
      return;
    }

    void this.refreshMaximized();
    void this.window.onResized(() => {
      void this.refreshMaximized();
    });
  }

  async minimize(): Promise<void> {
    await this.window?.minimize();
  }

  async toggleMaximize(): Promise<void> {
    if (!this.window) {
      return;
    }

    await this.window.toggleMaximize();
    await this.refreshMaximized();
  }

  async close(): Promise<void> {
    await this.window?.close();
  }

  /**
   * Frameless windows lose the native double-click behavior, so restore it on
   * empty titlebar space. Interactive children keep their normal clicks.
   */
  onTitlebarDoubleClick(event: MouseEvent): void {
    if (!this.visible) {
      return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;

    if (target?.closest('button, a, input, select, textarea, summary, .no-drag')) {
      return;
    }

    event.preventDefault();
    void this.toggleMaximize();
  }

  private async refreshMaximized(): Promise<void> {
    if (this.window) {
      this.maximized.set(await this.window.isMaximized());
    }
  }
}
