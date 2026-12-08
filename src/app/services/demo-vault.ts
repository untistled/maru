import { createEdge } from '../core/graph';
import { emptyGraph } from '../core/serialization';
import type { NodeStatus } from '../core/types';
import type { NodeSummary, VaultManifest } from './vault.service';

const DAY = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

/**
 * Browser-only sample vault used by `?demo=1` screenshots and layout checks.
 */
export function demoManifest(): VaultManifest {
  const node = (
    id: string,
    title: string,
    kind: NodeSummary['kind'] = 'thought',
    options: {
      status?: NodeStatus;
      lastTouchedDays?: number;
    } = {},
  ): NodeSummary => {
    const lastTouchedAt = daysAgo(options.lastTouchedDays ?? 1);

    return {
      id,
      title,
      kind,
      status: options.status ?? 'active',
      updatedAt: lastTouchedAt,
      lastTouchedAt,
      file: `nodes/${id}.json`,
    };
  };

  return {
    root: '/demo/maru-vault',
    nodes: [
      node('demo-q', '为什么我总是在开始前就放弃？', 'question', {
        lastTouchedDays: 0.2,
      }),
      node('demo-q2', '要不要继续读博？', 'question', {
        lastTouchedDays: 3,
      }),
      node('demo-fear', '害怕做得不够好', 'thought', { lastTouchedDays: 1 }),
      node('demo-perf', '完美主义', 'thought', { lastTouchedDays: 2 }),
      node('demo-uni', '大学评价体系', 'source', { lastTouchedDays: 40 }),
      node('demo-fail', '害怕失败', 'thought', { lastTouchedDays: 1.5 }),
      node('demo-avoid', '拖延', 'thought', { lastTouchedDays: 12 }),
      node('demo-guilt', '内疚', 'thought', { lastTouchedDays: 2 }),
      node('demo-shame', '羞耻', 'thought', { lastTouchedDays: 15 }),
      node('demo-compare', '社会比较', 'source', { lastTouchedDays: 20 }),
      node('demo-tired', '身体疲惫', 'thought', { lastTouchedDays: 2.5 }),
      node('demo-inbox', '和大学评价体系有关？', 'thought', {
        status: 'parked',
        lastTouchedDays: 0.1,
      }),
      node('demo-spark', '先做一个粗糙版本', 'thought', {
        status: 'parked',
        lastTouchedDays: 4,
      }),
      node('demo-orphan', '一个还没连上的念头', 'thought', {
        lastTouchedDays: 6,
      }),
    ],
    graph: {
      ...emptyGraph(),
      edges: [
        createEdge({ from: 'demo-q', to: 'demo-fear', type: 'expands' }),
        createEdge({ from: 'demo-q', to: 'demo-perf', type: 'expands' }),
        createEdge({ from: 'demo-q', to: 'demo-uni', type: 'expands' }),
        createEdge({ from: 'demo-fail', to: 'demo-q', type: 'relates' }),
        createEdge({ from: 'demo-q', to: 'demo-avoid', type: 'relates' }),
        createEdge({ from: 'demo-q', to: 'demo-guilt', type: 'relates' }),
        createEdge({ from: 'demo-q', to: 'demo-shame', type: 'relates' }),
        createEdge({ from: 'demo-q', to: 'demo-compare', type: 'relates' }),
        createEdge({ from: 'demo-q', to: 'demo-tired', type: 'relates' }),
        createEdge({ from: 'demo-q2', to: 'demo-uni', type: 'cites' }),
        createEdge({ from: 'demo-inbox', to: 'demo-q', type: 'relates' }),
      ],
    },
    journal: [],
  };
}
