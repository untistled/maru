import { Injectable, signal } from '@angular/core';

export type Theme = 'paper' | 'ink';

const STORAGE_KEY = 'maru.theme';

function storedTheme(): Theme {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'ink' ? 'ink' : 'paper';
  } catch {
    return 'paper';
  }
}

@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly theme = signal<Theme>(storedTheme());

  constructor() {
    this.apply(this.theme());
  }

  set(theme: Theme): void {
    this.theme.set(theme);
    this.apply(theme);
  }

  toggle(): void {
    this.set(this.theme() === 'paper' ? 'ink' : 'paper');
  }

  private apply(theme: Theme): void {
    if (typeof document !== 'undefined') {
      document.body.dataset['theme'] = theme;
    }

    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Storage may be unavailable; the session still follows the signal.
    }
  }
}
