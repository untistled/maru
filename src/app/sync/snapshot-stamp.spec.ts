import { isNewerStamp, loadSnapshotStamps, saveSnapshotStamps } from './snapshot-stamp';

describe('snapshot stamps', () => {
  it('orders by time then device', () => {
    expect(isNewerStamp({ at: '2026-01-01T00:00:01Z', device: 'b' })).toBe(true);
    expect(
      isNewerStamp(
        { at: '2026-01-01T00:00:01Z', device: 'b' },
        { at: '2026-01-01T00:00:01Z', device: 'a' },
      ),
    ).toBe(true);
    expect(
      isNewerStamp(
        { at: '2026-01-01T00:00:01Z', device: 'a' },
        { at: '2026-01-01T00:00:01Z', device: 'b' },
      ),
    ).toBe(false);
    expect(
      isNewerStamp(
        { at: '2025-12-31T00:00:00Z', device: 'z' },
        { at: '2026-01-01T00:00:00Z', device: 'a' },
      ),
    ).toBe(false);
  });

  it('round-trips persisted stamps', () => {
    const stamps = new Map([['n1', { at: '2026-01-01T00:00:00Z', device: 'a' }]]);
    saveSnapshotStamps(stamps);
    expect(loadSnapshotStamps().get('n1')).toEqual(stamps.get('n1'));
  });
});
