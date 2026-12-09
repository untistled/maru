import { appendBlock, createNode } from '../core/block-tree';
import { createEdge } from '../core/graph';
import { toNodeFile } from '../core/serialization';
import type { Edge, MaruNode } from '../core/types';
import type { VaultService } from './vault.service';

export interface ExampleVault {
  rootId: string;
  nodes: MaruNode[];
  edges: Edge[];
}

/**
 * A small starter vault: one question, two children, one grandchild, five
 * associations and one parked thought. It is generated in code so the app does
 * not need a read-only copy inside the install directory.
 */
export function buildExampleVault(): ExampleVault {
  const root = withBlocks(createNode({ title: '为什么我总是在开始前就放弃？', kind: 'question' }), [
    '每次准备开始写论文，先打开文档，然后去洗杯子。',
    '不是不知道该做什么，是一想到“做不好”就先停下来。',
  ]);
  const perfectionism = withBlocks(createNode({ title: '完美主义' }), [
    '要么做到最好，要么干脆不做。',
    '粗糙版本让我觉得羞耻。',
  ]);
  const fear = withBlocks(createNode({ title: '害怕做得不够好' }), [
    '害怕别人看到我的东西之后，发现我其实很普通。',
  ]);
  const university = createNode({ title: '大学评价体系', kind: 'source' });
  const avoidance = createNode({ title: '拖延' });
  const guilt = createNode({ title: '内疚' });
  const shame = createNode({ title: '羞耻' });
  const comparison = createNode({ title: '社会比较', kind: 'source' });
  const rough = createNode({ title: '先做一个粗糙版本', status: 'parked' });
  const thesis = createNode({ title: '要不要继续读博？', kind: 'question' });

  return {
    rootId: root.id,
    nodes: [
      root,
      perfectionism,
      fear,
      university,
      avoidance,
      guilt,
      shame,
      comparison,
      rough,
      thesis,
    ],
    edges: [
      createEdge({ from: root.id, to: perfectionism.id, type: 'expands' }),
      createEdge({ from: perfectionism.id, to: fear.id, type: 'expands' }),
      createEdge({ from: root.id, to: university.id, type: 'expands' }),
      createEdge({ from: root.id, to: avoidance.id, type: 'relates' }),
      createEdge({ from: root.id, to: guilt.id, type: 'relates' }),
      createEdge({ from: root.id, to: shame.id, type: 'relates' }),
      createEdge({ from: root.id, to: comparison.id, type: 'relates' }),
      createEdge({ from: root.id, to: rough.id, type: 'relates' }),
      createEdge({ from: root.id, to: thesis.id, type: 'relates' }),
      createEdge({ from: thesis.id, to: university.id, type: 'cites' }),
    ],
  };
}

export async function seedExampleVault(vault: VaultService): Promise<string | null> {
  if (!vault.isTauri) {
    return null;
  }

  const example = buildExampleVault();
  const result = await vault.apply(
    [
      ...example.nodes.map((node) => ({ op: 'writeNode' as const, node: toNodeFile(node) })),
      ...example.edges.map((edge) => ({ op: 'addEdge' as const, edge })),
    ],
    'example.seed',
  );

  return result ? example.rootId : null;
}

function withBlocks(node: MaruNode, contents: string[]): MaruNode {
  return contents.reduce((current, content) => appendBlock(current, current.id, content), node);
}
