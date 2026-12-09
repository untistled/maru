import { Injectable, computed, signal } from '@angular/core';
import {
  PhysicalPosition,
  PhysicalSize,
  availableMonitors,
  getCurrentWindow,
} from '@tauri-apps/api/window';

type WindowHandle = ReturnType<typeof getCurrentWindow>;

const BOUNDS_KEY = 'maru.window.bounds';
const NATIVE_TITLEBAR_KEY = 'maru.window.native-titlebar';
const MIN_WIDTH = 960;
const MIN_HEIGHT = 640;

interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

function readNativeTitlebar(): boolean {
  if (typeof localStorage === 'undefined') {
    return false;
  }

  return localStorage.getItem(NATIVE_TITLEBAR_KEY) === '1';
}

/**
 * Thin wrapper over the Tauri window API. Kept separate from the titlebar
 * component so Flow and Atlas can share double-click/maximize behavior.
 */
@Injectable({ providedIn: 'root' })
export class WindowChrome {
  readonly isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  readonly isMac =
    typeof navigator !== 'undefined' && /Mac/i.test(`${navigator.platform} ${navigator.userAgent}`);
  readonly canToggleNative = this.isTauri && !this.isMac;
  readonly nativeTitlebar = signal(readNativeTitlebar());
  readonly visible = computed(() => this.isTauri && !this.isMac && !this.nativeTitlebar());
  readonly maximized = signal(false);

  private readonly window: WindowHandle | null = this.isTauri ? getCurrentWindow() : null;
  private boundsTimer: number | null = null;

  constructor() {
    if (!this.window) {
      return;
    }

    void this.applyTitlebarPreference();
    void this.restoreBounds();
    void this.refreshMaximized();
    void this.window.onResized(() => {
      void this.refreshMaximized();
      this.scheduleBoundsSave();
    });
    void this.window.onMoved(() => this.scheduleBoundsSave());
  }

  async setNativeTitlebar(enabled: boolean): Promise<void> {
    if (!this.canToggleNative) {
      return;
    }

    this.nativeTitlebar.set(enabled);
    this.storeTitlebarPreference(enabled);
    await this.applyTitlebarPreference();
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
    await this.saveBounds();
    await this.window?.close();
  }

  /**
   * Frameless windows lose the native double-click behavior, so restore it on
   * empty titlebar space. Interactive children keep their normal clicks.
   */
  onTitlebarDoubleClick(event: MouseEvent): void {
    if (!this.visible()) {
      return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;

    if (target?.closest('button, a, input, select, textarea, summary, .no-drag')) {
      return;
    }

    event.preventDefault();
    void this.toggleMaximize();
  }

  private async applyTitlebarPreference(): Promise<void> {
    if (!this.canToggleNative || !this.window) {
      return;
    }

    const desired = this.nativeTitlebar();

    try {
      await this.window.setDecorations(desired);
      const actual = await this.window.isDecorated();

      if (actual !== desired) {
        // Keep the custom controls visible if the platform ignored the switch.
        this.nativeTitlebar.set(actual);
        this.storeTitlebarPreference(actual);
      }
    } catch {
      this.nativeTitlebar.set(!desired);
      this.storeTitlebarPreference(!desired);
    }
  }

  private storeTitlebarPreference(enabled: boolean): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(NATIVE_TITLEBAR_KEY, enabled ? '1' : '0');
    }
  }

  private scheduleBoundsSave(): void {
    if (this.boundsTimer !== null) {
      window.clearTimeout(this.boundsTimer);
    }

    this.boundsTimer = window.setTimeout(() => {
      this.boundsTimer = null;
      void this.saveBounds();
    }, 400);
  }

  private async saveBounds(): Promise<void> {
    if (!this.window || this.maximized()) {
      return;
    }

    try {
      const [position, size] = await Promise.all([
        this.window.outerPosition(),
        this.window.outerSize(),
      ]);
      const bounds: WindowBounds = {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
      };

      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(BOUNDS_KEY, JSON.stringify(bounds));
      }
    } catch {
      // Window state is a convenience; never block the app on it.
    }
  }

  private async restoreBounds(): Promise<void> {
    if (!this.window || typeof localStorage === 'undefined') {
      return;
    }

    try {
      const raw = localStorage.getItem(BOUNDS_KEY);

      if (!raw) {
        return;
      }

      const bounds = JSON.parse(raw) as WindowBounds;

      if (
        !Number.isFinite(bounds.x) ||
        !Number.isFinite(bounds.y) ||
        !Number.isFinite(bounds.width) ||
        !Number.isFinite(bounds.height) ||
        bounds.width < MIN_WIDTH ||
        bounds.height < MIN_HEIGHT
      ) {
        return;
      }

      const monitors = await availableMonitors();
      const visible = monitors.some((monitor) => {
        const left = Math.max(bounds.x, monitor.position.x);
        const top = Math.max(bounds.y, monitor.position.y);
        const right = Math.min(bounds.x + bounds.width, monitor.position.x + monitor.size.width);
        const bottom = Math.min(bounds.y + bounds.height, monitor.position.y + monitor.size.height);

        return right - left >= 120 && bottom - top >= 120;
      });

      if (!visible) {
        return;
      }

      await this.window.setSize(new PhysicalSize(bounds.width, bounds.height));
      await this.window.setPosition(new PhysicalPosition(bounds.x, bounds.y));
    } catch {
      // Corrupt or stale bounds should fall back to the centered config.
    }
  }

  private async refreshMaximized(): Promise<void> {
    if (this.window) {
      this.maximized.set(await this.window.isMaximized());
    }
  }
}
