const CLOCK_KEY = 'maru.meta.clock';

/**
 * Hybrid logical clock for metadata writes. Wall time is still the primary
 * ordering, but local writes are forced to move forward and observing a remote
 * timestamp advances the clock. This keeps causality when one device's wall
 * clock lags behind; it does not make two wildly skewed clocks agree.
 */
export class MetaClock {
  private last = readClock();

  next(now: number = Date.now()): string {
    const time = Math.max(Math.floor(now), this.last + 1);
    this.last = time;
    writeClock(time);
    return new Date(time).toISOString();
  }

  observe(at: string | null | undefined): void {
    if (!at) {
      return;
    }

    const time = Date.parse(at);

    if (Number.isFinite(time) && time > this.last) {
      this.last = time;
      writeClock(time);
    }
  }
}

function readClock(): number {
  if (typeof localStorage === 'undefined') {
    return 0;
  }

  const value = Number(localStorage.getItem(CLOCK_KEY) ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function writeClock(value: number): void {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(CLOCK_KEY, String(value));
  }
}
