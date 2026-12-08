import type { SavedView, ViewFilter } from '../core/types';

export type AtlasLens = 'question' | 'parked' | 'orphan' | 'recent';

export const ATLAS_LENSES: AtlasLens[] = ['question', 'parked', 'orphan', 'recent'];

/**
 * Atlas combines lenses with OR, which `ViewFilter` cannot express. We store
 * the lens list on the view and keep a best-effort `ViewFilter` for anything
 * that reads the generic field.
 */
export function toViewFilter(lenses: AtlasLens[]): ViewFilter {
  const filter: ViewFilter = {};

  if (lenses.includes('question')) {
    filter.openQuestions = true;
  }
  if (lenses.includes('parked')) {
    filter.statuses = ['parked'];
  }
  if (lenses.includes('orphan')) {
    filter.orphans = true;
  }
  if (lenses.includes('recent')) {
    filter.recentDays = 7;
  }

  return filter;
}

export function fromViewFilter(filter: ViewFilter): AtlasLens[] {
  const lenses: AtlasLens[] = [];

  if (filter.openQuestions) {
    lenses.push('question');
  }
  if (filter.statuses?.includes('parked')) {
    lenses.push('parked');
  }
  if (filter.orphans) {
    lenses.push('orphan');
  }
  if (filter.recentDays) {
    lenses.push('recent');
  }

  return lenses;
}

export function resolveLenses(view: Pick<SavedView, 'lenses' | 'filter'>): AtlasLens[] {
  if (view.lenses) {
    return ATLAS_LENSES.filter((lens) => view.lenses?.includes(lens));
  }

  return fromViewFilter(view.filter);
}
