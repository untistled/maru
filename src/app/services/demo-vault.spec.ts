import { demoManifest } from './demo-vault';

describe('demoManifest', () => {
  it('stays consistent with the domain model', () => {
    const manifest = demoManifest();
    const ids = new Set(manifest.nodes.map((node) => node.id));

    expect(ids.size).toBe(manifest.nodes.length);

    for (const node of manifest.nodes) {
      expect(node.title.trim().length).toBeGreaterThan(0);
      expect(['thought', 'question', 'source']).toContain(node.kind);
      expect(['active', 'parked', 'archived']).toContain(node.status);
    }

    for (const edge of manifest.graph.edges) {
      expect(ids.has(edge.from)).toBe(true);
      expect(ids.has(edge.to)).toBe(true);
      expect(['expands', 'relates', 'opposes', 'answers', 'cites', 'references']).toContain(
        edge.type,
      );
    }
  });
});
