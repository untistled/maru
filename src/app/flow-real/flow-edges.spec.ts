import type { Edge } from '../core/types';
import { buildEdgeViews } from './flow-real';

const AT = '2026-01-01T00:00:00.000Z';

function edge(id: string, from: string, to: string, type: Edge['type']): Edge {
  return { id, from, to, type, createdAt: AT };
}

const positions = new Map([
  ['focus', { x: 43, y: 50 }],
  ['child', { x: 81, y: 50 }],
  ['assoc', { x: 43, y: 22 }],
]);

describe('flow edge views', () => {
  it('draws one solid line when a child also has a derived reference', () => {
    const views = buildEdgeViews(
      [edge('ref', 'focus', 'child', 'references'), edge('expands', 'focus', 'child', 'expands')],
      'focus',
      positions,
    );

    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ id: 'expands', dashed: false });
  });

  it('keeps association lines dashed', () => {
    const views = buildEdgeViews([edge('assoc', 'focus', 'assoc', 'relates')], 'focus', positions);

    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ id: 'assoc', dashed: true });
  });

  it('drops edges whose other end is not on screen', () => {
    const views = buildEdgeViews([edge('ghost', 'focus', 'ghost', 'relates')], 'focus', positions);

    expect(views).toHaveLength(0);
  });
});
