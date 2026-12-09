import type { NodeSummary } from '../services/vault.service';
import { placeScrollColumn } from './flow-real';

const AT = '2026-01-01T00:00:00.000Z';

function node(id: string): NodeSummary {
  return {
    id,
    title: id,
    kind: 'thought',
    status: 'active',
    updatedAt: AT,
    lastTouchedAt: AT,
    file: `${id}.json`,
  };
}

describe('flow scroll column', () => {
  it('keeps fixed row spacing instead of squeezing many cards', () => {
    const nodes = Array.from({ length: 20 }, (_, index) => node(`n${index}`));
    const placed = placeScrollColumn(nodes, 81, 0, 700);
    const gap = placed[1].y - placed[0].y;

    expect(placed[0].y).toBeCloseTo(((700 * 0.16 + 38) / 700) * 100, 3);
    expect(gap).toBeCloseTo((76 / 700) * 100, 3);
    expect(placed[19].y).toBeGreaterThan(placed[0].y + 100);
  });

  it('moves edge coordinates when the column scrolls', () => {
    const nodes = Array.from({ length: 10 }, (_, index) => node(`n${index}`));
    const top = placeScrollColumn(nodes, 19, 0, 700);
    const scrolled = placeScrollColumn(nodes, 19, 152, 700);

    expect(scrolled[0].y).toBeCloseTo(top[0].y - (152 / 700) * 100, 3);
  });
});
