import { hiddenByCollapse, moveOutline } from './outline';

describe('hiddenByCollapse', () => {
  it('keeps everything visible when nothing is collapsed', () => {
    expect(
      hiddenByCollapse([
        { indent: 0, collapsed: false },
        { indent: 1, collapsed: false },
        { indent: 2, collapsed: false },
      ]),
    ).toEqual([false, false, false]);
  });

  it('hides the whole subtree of a collapsed block', () => {
    expect(
      hiddenByCollapse([
        { indent: 0, collapsed: true },
        { indent: 1, collapsed: false },
        { indent: 2, collapsed: false },
      ]),
    ).toEqual([false, true, true]);
  });

  it('stops hiding at the next shallower sibling', () => {
    expect(
      hiddenByCollapse([
        { indent: 0, collapsed: false },
        { indent: 1, collapsed: true },
        { indent: 2, collapsed: false },
        { indent: 1, collapsed: false },
        { indent: 2, collapsed: false },
      ]),
    ).toEqual([false, false, true, false, false]);
  });

  it('keeps nested collapse ranges independent', () => {
    expect(
      hiddenByCollapse([
        { indent: 0, collapsed: false },
        { indent: 1, collapsed: true },
        { indent: 2, collapsed: false },
        { indent: 3, collapsed: true },
        { indent: 1, collapsed: false },
      ]),
    ).toEqual([false, false, true, true, false]);
  });
});

describe('moveOutline', () => {
  const blocks = [
    { id: 'a', indent: 0 },
    { id: 'b', indent: 1 },
    { id: 'c', indent: 2 },
    { id: 'd', indent: 1 },
    { id: 'e', indent: 0 },
  ];

  const ids = (result: ReturnType<typeof moveOutline>): string[] =>
    result ? result.order.map((block) => block.id) : [];

  it('moves a block with its subtree after a target', () => {
    const result = moveOutline(blocks, 'a', 'e', 'after');

    expect(ids(result)).toEqual(['e', 'a', 'b', 'c', 'd']);
    expect(result?.indents.get('a')).toBe(0);
    expect(result?.indents.get('b')).toBe(1);
  });

  it('moves a subtree into a shallower position and reindents it', () => {
    const result = moveOutline(blocks, 'b', 'e', 'after');

    expect(ids(result)).toEqual(['a', 'd', 'e', 'b', 'c']);
    expect(result?.indents.get('b')).toBe(0);
    expect(result?.indents.get('c')).toBe(1);
  });

  it('drops inside a block as its last child', () => {
    const result = moveOutline(blocks, 'e', 'a', 'inside');

    expect(ids(result)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(result?.indents.get('e')).toBe(1);
  });

  it('refuses to move a block into its own subtree', () => {
    expect(moveOutline(blocks, 'a', 'c', 'inside')).toBeNull();
  });

  it('refuses to move a block onto itself', () => {
    expect(moveOutline(blocks, 'a', 'a', 'after')).toBeNull();
  });

  it('drops before a sibling', () => {
    const result = moveOutline(blocks, 'd', 'b', 'before');

    expect(ids(result)).toEqual(['a', 'd', 'b', 'c', 'e']);
    expect(result?.indents.get('d')).toBe(1);
  });
});
