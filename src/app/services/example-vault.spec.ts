import type { VaultService } from './vault.service';
import { buildExampleVault, seedExampleVault } from './example-vault';

describe('buildExampleVault', () => {
  it('builds a connected starter vault with valid blocks and edges', () => {
    const example = buildExampleVault();
    const ids = new Set(example.nodes.map((node) => node.id));

    expect(ids.size).toBe(example.nodes.length);
    expect(example.nodes.find((node) => node.id === example.rootId)?.kind).toBe('question');
    expect(example.nodes.some((node) => node.status === 'parked')).toBe(true);

    for (const node of example.nodes) {
      const blockIds = new Set(node.blocks.map((block) => block.id));

      expect(node.blocks[0].content.trim().length).toBeGreaterThan(0);

      for (const block of node.blocks) {
        if (block.parentId) {
          expect(blockIds.has(block.parentId)).toBe(true);
        }
      }
    }

    for (const edge of example.edges) {
      expect(ids.has(edge.from)).toBe(true);
      expect(ids.has(edge.to)).toBe(true);
    }

    expect(example.edges.filter((edge) => edge.type === 'expands').length).toBeGreaterThanOrEqual(
      2,
    );
  });

  it('seeds every node and edge in one transaction', async () => {
    const apply: ReturnType<typeof vi.fn> = vi.fn(async () => ({
      txId: 'tx',
      nodes: [],
      removed: [],
      graph: { version: 1, nodes: {}, edges: [], views: [], threads: [] },
    }));
    const rootId = await seedExampleVault({
      isTauri: true,
      apply,
    } as unknown as VaultService);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(rootId).toBeTruthy();

    const [ops, label] = apply.mock.calls[0];
    expect(label).toBe('example.seed');
    expect(ops.filter((op: { op: string }) => op.op === 'writeNode')).toHaveLength(10);
    expect(ops.filter((op: { op: string }) => op.op === 'addEdge')).toHaveLength(10);
  });
});
