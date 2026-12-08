import { Component, HostListener, OnInit, computed, inject, signal } from '@angular/core';
import type { NodeKind } from '../core/types';
import { demoManifest } from '../services/demo-vault';
import { VaultService, type NodeSummary } from '../services/vault.service';
import { WorkbenchStore } from '../workbench/workbench.store';

type AtlasFilter = 'question' | 'parked' | 'orphan' | 'recent';
type ClusterKind = 'question' | 'thought' | 'source';

interface ClusterBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cols: number;
}

interface PlacedNode {
  node: NodeSummary;
  kind: ClusterKind;
  x: number;
  y: number;
  width: number;
  dense: boolean;
}

interface AtlasEdge {
  id: string;
  d: string;
  dashed: boolean;
  active: boolean;
}

const DAY = 24 * 60 * 60 * 1000;
const RECENT_WINDOW_DAYS = 7;

const CLUSTERS: Record<ClusterKind, ClusterBox> = {
  question: { x0: 6, y0: 15, x1: 42, y1: 62, cols: 2 },
  thought: { x0: 47, y0: 11, x1: 94, y1: 60, cols: 3 },
  source: { x0: 47, y0: 65, x1: 90, y1: 92, cols: 2 },
};

const CLUSTER_LABELS: Record<ClusterKind, string> = {
  question: 'OPEN QUESTIONS',
  thought: 'THOUGHTS',
  source: 'SOURCES',
};

const KIND_LABELS: Record<NodeKind, string> = {
  question: 'Question',
  thought: 'Thought',
  source: 'Source',
};

@Component({
  selector: 'app-atlas-real',
  templateUrl: './atlas-real.html',
  styleUrl: './atlas-real.scss',
})
export class AtlasReal implements OnInit {
  readonly vault = inject(VaultService);
  readonly store = inject(WorkbenchStore);

  readonly demo =
    !this.vault.isTauri && new URLSearchParams(window.location.search).get('demo') === '1';

  readonly filters = signal<AtlasFilter[]>([]);
  readonly selectedId = signal<string | null>(null);

  readonly counts = computed(() => {
    const nodes = this.activeNodes();
    return {
      question: nodes.filter((node) => this.isOpenQuestion(node)).length,
      parked: nodes.filter((node) => node.status === 'parked').length,
      orphan: nodes.filter((node) => this.degree(node.id) === 0).length,
      recent: nodes.filter((node) => this.isRecent(node)).length,
    };
  });

  readonly visibleNodes = computed(() => {
    const nodes = this.activeNodes();
    const filters = this.filters();

    if (!filters.length) {
      return nodes;
    }

    return nodes.filter((node) => filters.some((filter) => this.matches(node, filter)));
  });

  readonly placedNodes = computed<PlacedNode[]>(() => {
    const groups = new Map<ClusterKind, NodeSummary[]>();

    for (const node of this.visibleNodes()) {
      const kind = node.kind as ClusterKind;
      const group = groups.get(kind) ?? [];
      group.push(node);
      groups.set(kind, group);
    }

    const placed: PlacedNode[] = [];

    for (const [kind, nodes] of groups) {
      const box = CLUSTERS[kind];
      if (!box) {
        continue;
      }

      const sorted = [...nodes].sort((a, b) =>
        (b.lastTouchedAt || b.updatedAt).localeCompare(a.lastTouchedAt || a.updatedAt),
      );
      const cols = Math.max(1, Math.min(box.cols, sorted.length));
      const rows = Math.ceil(sorted.length / cols);
      const slotW = (box.x1 - box.x0) / cols;
      const slotH = (box.y1 - box.y0) / rows;
      const dense = rows > 4 || sorted.length > 9;

      sorted.forEach((node, index) => {
        const col = index % cols;
        const row = Math.floor(index / cols);
        placed.push({
          node,
          kind,
          x: box.x0 + slotW * (col + 0.5),
          y: box.y0 + slotH * (row + 0.5),
          width: slotW * 0.9,
          dense,
        });
      });
    }

    return placed;
  });

  readonly clusterLabels = computed(() => {
    const counts = new Map<ClusterKind, number>();

    for (const placed of this.placedNodes()) {
      counts.set(placed.kind, (counts.get(placed.kind) ?? 0) + 1);
    }

    return (Object.keys(CLUSTERS) as ClusterKind[])
      .filter((kind) => (counts.get(kind) ?? 0) > 0)
      .map((kind) => ({
        kind,
        label: CLUSTER_LABELS[kind],
        count: counts.get(kind) ?? 0,
        x: CLUSTERS[kind].x0,
        y: CLUSTERS[kind].y0 - 3,
      }));
  });

  readonly edgeViews = computed<AtlasEdge[]>(() => {
    const graph = this.vault.graph();
    if (!graph) {
      return [];
    }

    const positions = new Map(this.placedNodes().map((placed) => [placed.node.id, placed]));
    const selected = this.selectedId();

    return graph.edges.flatMap((edge) => {
      const from = positions.get(edge.from);
      const to = positions.get(edge.to);

      if (!from || !to) {
        return [];
      }

      return [
        {
          id: edge.id,
          d: atlasEdgePath(from, to),
          dashed: edge.type !== 'expands',
          active: selected !== null && (edge.from === selected || edge.to === selected),
        },
      ];
    });
  });

  readonly selected = computed(() => {
    const id = this.selectedId();
    return id ? (this.store.nodeMap().get(id) ?? null) : null;
  });

  readonly selectedDegree = computed(() => {
    const node = this.selected();
    return node ? this.degree(node.id) : 0;
  });

  ngOnInit(): void {
    const params = new URLSearchParams(window.location.search);
    const initial = params.get('filters');

    if (initial) {
      const known: AtlasFilter[] = ['question', 'parked', 'orphan', 'recent'];
      this.filters.set(
        initial
          .split(',')
          .map((item) => item.trim())
          .filter((item): item is AtlasFilter => known.includes(item as AtlasFilter)),
      );
    }

    const select = params.get('select');
    if (select) {
      this.selectedId.set(select);
    }

    if (!this.vault.isTauri) {
      if (this.demo && !this.vault.manifest()) {
        this.vault.manifest.set(demoManifest());
      }
      return;
    }

    // Flow owns the boot fetch; Atlas is mounted next to it in the workbench.
  }

  async openVault(): Promise<void> {
    await this.vault.openVault();
    this.selectedId.set(null);
  }

  async createVault(): Promise<void> {
    await this.vault.createVault();
    this.selectedId.set(null);
  }

  toggleFilter(filter: AtlasFilter): void {
    const current = this.filters();
    this.filters.set(
      current.includes(filter) ? current.filter((item) => item !== filter) : [...current, filter],
    );
  }

  hasFilter(filter: AtlasFilter): boolean {
    return this.filters().includes(filter);
  }

  clearFilters(): void {
    this.filters.set([]);
  }

  select(id: string): void {
    this.selectedId.set(this.selectedId() === id ? null : id);
  }

  openInFlow(id: string): void {
    this.selectedId.set(null);
    this.store.openInFlow(id);
  }

  switchMode(event: Event, mode: 'flow' | 'atlas'): void {
    event.preventDefault();
    this.selectedId.set(null);
    this.store.setMode(mode);
  }

  kindLabel(kind: NodeKind): string {
    return KIND_LABELS[kind] ?? kind;
  }

  formatDate(iso: string): string {
    if (!iso) {
      return '未知';
    }

    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? iso
      : date.toLocaleDateString('zh-CN', {
          month: '2-digit',
          day: '2-digit',
        });
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.selectedId()) {
        this.selectedId.set(null);
        event.preventDefault();
      }
      return;
    }

    if (event.key === 'Enter' && this.selectedId()) {
      if (
        event.target instanceof HTMLElement &&
        event.target.closest('button, a, input, select, textarea')
      ) {
        return;
      }

      this.openInFlow(this.selectedId() as string);
      event.preventDefault();
    }
  }

  private activeNodes(): NodeSummary[] {
    return this.vault.nodes().filter((node) => node.status !== 'archived');
  }

  private matches(node: NodeSummary, filter: AtlasFilter): boolean {
    switch (filter) {
      case 'question':
        return this.isOpenQuestion(node);
      case 'parked':
        return node.status === 'parked';
      case 'orphan':
        return this.degree(node.id) === 0;
      case 'recent':
        return this.isRecent(node);
    }
  }

  private isOpenQuestion(node: NodeSummary): boolean {
    if (node.kind !== 'question') {
      return false;
    }

    return !this.store.answeredIds().has(node.id);
  }

  private isRecent(node: NodeSummary): boolean {
    const iso = node.lastTouchedAt || node.updatedAt;
    const time = new Date(iso).getTime();

    if (Number.isNaN(time)) {
      return false;
    }

    return Date.now() - time <= RECENT_WINDOW_DAYS * DAY;
  }

  private degree(id: string): number {
    return this.store.degreeMap().get(id) ?? 0;
  }
}

function atlasEdgePath(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  const dx = to.x - from.x;
  const dy = to.y - from.y;

  if (Math.abs(dx) >= Math.abs(dy)) {
    return `M ${from.x} ${from.y} C ${mx} ${from.y - 4}, ${mx} ${to.y + 4}, ${to.x} ${to.y}`;
  }

  return `M ${from.x} ${from.y} C ${from.x + 4} ${my}, ${to.x - 4} ${my}, ${to.x} ${to.y}`;
}
