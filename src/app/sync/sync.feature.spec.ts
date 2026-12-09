import { syncAvailable, syncDevEnabled } from './sync.feature';

describe('sync feature flag', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('is off by default in the beta', () => {
    expect(syncAvailable()).toBe(false);
  });

  it('can be enabled from local storage for maintainers', () => {
    localStorage.setItem('maru.sync.dev', '1');

    expect(syncDevEnabled()).toBe(true);
    expect(syncAvailable()).toBe(true);
  });

  it('can be enabled from the query string for browser previews', () => {
    window.history.replaceState({}, '', '/?sync=1');

    expect(syncDevEnabled()).toBe(true);
  });
});
