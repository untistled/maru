import type { NodeSummary } from '../services/vault.service';
import { resolveFreeOverlaps, type PlacedNode } from './atlas-real';

const AT = '2026-01-01T00:00:00.000Z';

function placed(id: string, x: number, y: number, free = true): PlacedNode {
  const node: NodeSummary = {
    id,
    title: id,
    kind: 'thought',
    status: 'active',
    updatedAt: AT,
    lastTouchedAt: AT,
    file: `${id}.json`,
  };

  return {
    node,
    kind: 'thought',
    x,
    y,
    width: 15,
    dense: false,
    free,
  };
}

describe('atlas free-position collision', () => {
  it('moves a free card off an occupied position', () => {
    const fixed = placed('grid', 50, 50, false);
    const free = placed('free', 50, 50);
    const result = resolveFreeOverlaps([fixed, free]);
    const moved = result.find((item) => item.node.id === 'free');

    expect(moved?.x !== 50 || moved?.y !== 50).toBe(true);
    expect(result.find((item) => item.node.id === 'grid')).toMatchObject({ x: 50, y: 50 });
  });

  it('keeps the card being dragged exactly where the pointer is', () => {
    const a = placed('a', 30, 30);
    const b = placed('b', 30, 30);
    const result = resolveFreeOverlaps([a, b], 'a');

    expect(result.find((item) => item.node.id === 'a')).toMatchObject({ x: 30, y: 30 });
    expect(result.find((item) => item.node.id === 'b')?.y).not.toBe(30);
  });
});
