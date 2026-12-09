import { Injectable, signal } from '@angular/core';

const STORAGE_KEY = 'maru.onboarding.seen';

function seenBefore(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

@Injectable({ providedIn: 'root' })
export class OnboardingService {
  readonly open = signal(false);
  readonly seen = signal(seenBefore());

  /** Only the first launch opens automatically; the welcome and settings can reopen it. */
  maybeAutoOpen(): void {
    if (this.seen() || this.open()) {
      return;
    }

    window.setTimeout(() => this.open.set(true), 350);
  }

  openGuide(): void {
    this.open.set(true);
  }

  finish(): void {
    this.open.set(false);
    this.remember();
  }

  skip(): void {
    this.finish();
  }

  private remember(): void {
    this.seen.set(true);

    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {
      // Storage may be unavailable; the guide still closes for this session.
    }
  }
}
