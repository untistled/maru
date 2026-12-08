import { ATLAS_LENSES, fromViewFilter, resolveLenses, toViewFilter } from './atlas-views';

describe('atlas views', () => {
  it('round-trips lenses through a ViewFilter', () => {
    const lenses = [...ATLAS_LENSES];

    const filter = toViewFilter(lenses);

    expect(filter.openQuestions).toBe(true);
    expect(filter.statuses).toEqual(['parked']);
    expect(filter.orphans).toBe(true);
    expect(filter.recentDays).toBe(7);
    expect(fromViewFilter(filter)).toEqual(lenses);
  });

  it('prefers the stored lens list so OR semantics survive', () => {
    const view = {
      filter: { statuses: ['parked'] as ('parked' | 'active' | 'archived')[] },
      lenses: ['recent', 'orphan'],
    };

    expect(resolveLenses(view)).toEqual(['orphan', 'recent']);
  });

  it('falls back to the filter when a view has no lens list', () => {
    expect(resolveLenses({ filter: { openQuestions: true } })).toEqual(['question']);
  });
});
