/**
 * Multi-device sync is implemented but not exposed in the 0.1.0 beta.
 * The transport, Rust commands and tests stay in place so it can be re-enabled
 * without rewriting the data layer. See docs/sync-acceptance.md.
 */
export const SYNC_ENABLED = false;

const DEV_KEY = 'maru.sync.dev';

/**
 * Dev override for maintainers:
 * - `?sync=1` for browser previews;
 * - `localStorage['maru.sync.dev'] = '1'` for a Tauri build without a URL bar.
 */
export function syncDevEnabled(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  try {
    if (new URLSearchParams(window.location.search).get('sync') === '1') {
      return true;
    }

    return localStorage.getItem(DEV_KEY) === '1';
  } catch {
    return false;
  }
}

export function syncAvailable(): boolean {
  return SYNC_ENABLED || syncDevEnabled();
}
