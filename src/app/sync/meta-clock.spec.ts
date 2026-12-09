import { MetaClock } from './meta-clock';

describe('MetaClock', () => {
  it('advances past observed remote time and local duplicates', () => {
    localStorage.removeItem('maru.meta.clock');
    const clock = new MetaClock();
    clock.observe('2030-01-01T00:00:00.000Z');

    const first = clock.next(Date.parse('2026-01-01T00:00:00.000Z'));
    const second = clock.next(Date.parse('2026-01-01T00:00:00.000Z'));

    expect(first).toBe('2030-01-01T00:00:00.001Z');
    expect(second > first).toBe(true);
  });
});
