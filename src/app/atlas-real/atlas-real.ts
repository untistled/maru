import {
  AfterViewInit,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  OnInit,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { WindowChrome } from '../chrome/window-chrome';
import { WindowControls } from '../chrome/window-controls';
import type { Camera, NodeKind, SavedView } from '../core/types';
import { OnboardingService } from '../onboarding/onboarding.service';
import { SearchService } from '../search/search.service';
import { createView, upsertView } from '../core/graph';
import { demoManifest } from '../services/demo-vault';
import { VaultService, type NodeSummary } from '../services/vault.service';
import { SettingsService } from '../settings/settings.service';
import { NodeMenuService } from '../workbench/node-menu.service';
import { WorkbenchStore } from '../workbench/workbench.store';
import { resolveLenses, toViewFilter, type AtlasLens } from './atlas-views';
import {
  IDENTITY_CAMERA,
  centerOnWorld,
  clampWorldPosition,
  dragToWorld,
  panBy,
  visibleWorldRect,
  worldPercentFromPoint,
  zoomAt,
  type StageSize,
} from './atlas-camera';

type ClusterKind = 'question' | 'thought' | 'source';

interface ClusterBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cols: number;
}

export interface PlacedNode {
  node: NodeSummary;
  kind: ClusterKind;
  x: number;
  y: number;
  width: number;
  dense: boolean;
  free: boolean;
  /** Present on the "+N" card that replaces a dense cluster tail. */
  overflow?: number;
}

interface AtlasEdge {
  id: string;
  d: string;
  dashed: boolean;
  active: boolean;
}

const DAY = 24 * 60 * 60 * 1000;
const RECENT_WINDOW_DAYS = 7;
const MAX_GRID_CARDS = 9;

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
  imports: [WindowControls],
  templateUrl: './atlas-real.html',
  styleUrl: './atlas-real.scss',
})
export class AtlasReal implements OnInit, AfterViewInit, OnDestroy {
  readonly vault = inject(VaultService);
  readonly store = inject(WorkbenchStore);
  readonly settings = inject(SettingsService);
  readonly chrome = inject(WindowChrome);
  readonly search = inject(SearchService);
  readonly nodeMenu = inject(NodeMenuService);
  readonly onboarding = inject(OnboardingService);

  @ViewChild('atlasStage')
  private stage?: ElementRef<HTMLElement>;

  @ViewChild('viewInput')
  private viewInput?: ElementRef<HTMLInputElement>;

  readonly demo =
    !this.vault.isTauri && new URLSearchParams(window.location.search).get('demo') === '1';

  readonly filters = signal<AtlasLens[]>([]);
  readonly selectedId = signal<string | null>(null);
  readonly camera = signal<Camera>({ ...IDENTITY_CAMERA });
  readonly panning = signal(false);
  readonly dragPosition = signal<{ id: string; x: number; y: number } | null>(null);
  readonly stageSize = signal<StageSize>({ width: 1, height: 1 });
  readonly saveViewOpen = signal(false);
  readonly viewName = signal('');
  readonly clusterList = signal<{ kind: ClusterKind; nodes: NodeSummary[] } | null>(null);

  readonly viewport = computed(() => visibleWorldRect(this.camera(), this.stageSize()));
  readonly savedViews = computed(() =>
    (this.vault.graph()?.views ?? []).filter((view) => view.id !== 'default'),
  );

  private resizeObserver?: ResizeObserver;

  readonly worldTransform = computed(
    () => `translate(${this.camera().x}px, ${this.camera().y}px) scale(${this.camera().scale})`,
  );
  readonly zoomLabel = computed(() => `${Math.round(this.camera().scale * 100)}%`);

  private cameraTimer: number | null = null;
  private cameraRestored = false;

  private readonly restoreCamera = effect(() => {
    const graph = this.vault.graph();

    if (!graph || this.cameraRestored) {
      return;
    }

    const saved = graph.views.find((view) => view.id === 'default')?.camera;

    if (saved) {
      this.camera.set({ ...saved });
    }

    this.cameraRestored = true;
  });

  private readonly wheelHandler = (event: WheelEvent): void => this.onWheel(event);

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
    const graph = this.vault.graph();
    const drag = this.dragPosition();
    const groups = new Map<ClusterKind, NodeSummary[]>();

    for (const node of this.visibleNodes()) {
      const kind = node.kind as ClusterKind;
      const group = groups.get(kind) ?? [];
      group.push(node);
      groups.set(kind, group);
    }

    const positionOf = (node: NodeSummary): { x: number; y: number } | null => {
      if (drag?.id === node.id) {
        return { x: drag.x, y: drag.y };
      }

      const position = graph?.nodes[node.id]?.position;
      return position ? { x: position.x, y: position.y } : null;
    };

    const placed: PlacedNode[] = [];

    for (const [kind, nodes] of groups) {
      const box = CLUSTERS[kind];
      if (!box) {
        continue;
      }

      const free: NodeSummary[] = [];
      const grid: NodeSummary[] = [];

      for (const node of nodes) {
        (positionOf(node) ? free : grid).push(node);
      }

      for (const node of free) {
        const position = positionOf(node);
        if (!position) {
          continue;
        }

        placed.push({
          node,
          kind,
          x: position.x,
          y: position.y,
          width: kind === 'thought' ? 15 : 16,
          dense: false,
          free: true,
        });
      }

      const sorted = [...grid].sort((a, b) =>
        (b.lastTouchedAt || b.updatedAt).localeCompare(a.lastTouchedAt || a.updatedAt),
      );
      const visible = sorted.length > MAX_GRID_CARDS ? sorted.slice(0, MAX_GRID_CARDS - 1) : sorted;
      const hidden = sorted.length > MAX_GRID_CARDS ? sorted.slice(MAX_GRID_CARDS - 1) : [];
      const layoutCount = visible.length + (hidden.length ? 1 : 0);
      const cols = Math.max(1, Math.min(box.cols, layoutCount));
      const rows = Math.ceil(layoutCount / cols);
      const slotW = (box.x1 - box.x0) / cols;
      const slotH = (box.y1 - box.y0) / rows;
      const dense = rows > 4 || sorted.length > 9;

      const placeAt = (node: NodeSummary, index: number, overflow?: number): PlacedNode => {
        const col = index % cols;
        const row = Math.floor(index / cols);

        return {
          node,
          kind,
          x: box.x0 + slotW * (col + 0.5),
          y: box.y0 + slotH * (row + 0.5),
          width: slotW * 0.9,
          dense,
          free: false,
          ...(overflow ? { overflow } : {}),
        };
      };

      visible.forEach((node, index) => placed.push(placeAt(node, index)));

      if (hidden.length) {
        placed.push(placeAt(hidden[0], visible.length, hidden.length));
      }
    }

    return resolveFreeOverlaps(placed, drag?.id);
  });

  readonly clusterLabels = computed(() => {
    const counts = new Map<ClusterKind, number>();

    for (const node of this.visibleNodes()) {
      const kind = node.kind as ClusterKind;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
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
      const known: AtlasLens[] = ['question', 'parked', 'orphan', 'recent'];
      this.filters.set(
        initial
          .split(',')
          .map((item) => item.trim())
          .filter((item): item is AtlasLens => known.includes(item as AtlasLens)),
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

  ngAfterViewInit(): void {
    this.stage?.nativeElement.addEventListener('wheel', this.wheelHandler, { passive: false });

    const element = this.stage?.nativeElement;
    if (element) {
      const rect = element.getBoundingClientRect();
      this.stageSize.set({ width: rect.width, height: rect.height });

      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver((entries) => {
          const box = entries[0]?.contentRect;
          if (box) {
            this.stageSize.set({ width: box.width, height: box.height });
          }
        });
        this.resizeObserver.observe(element);
      }
    }
  }

  ngOnDestroy(): void {
    this.stage?.nativeElement.removeEventListener('wheel', this.wheelHandler);
    this.resizeObserver?.disconnect();

    if (this.cameraTimer !== null) {
      window.clearTimeout(this.cameraTimer);
    }
  }

  onStagePointerDown(event: PointerEvent): void {
    if (event.button !== 0 || !this.vault.manifest()) {
      return;
    }

    const target = event.target as HTMLElement | null;

    if (
      target?.closest(
        '.atlas-card, button, a, input, .atlas-dock, .atlas-inspector, .atlas-camera-controls',
      )
    ) {
      return;
    }

    event.preventDefault();

    const start = this.camera();
    const startX = event.clientX;
    const startY = event.clientY;
    const previousSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    this.panning.set(true);

    const move = (moveEvent: PointerEvent): void => {
      this.camera.set(panBy(start, moveEvent.clientX - startX, moveEvent.clientY - startY));
    };

    const stop = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      document.body.style.userSelect = previousSelect;
      this.panning.set(false);
      this.scheduleCameraSave();
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  }

  zoomBy(factor: number): void {
    const rect = this.stage?.nativeElement.getBoundingClientRect();
    const point = rect ? { x: rect.width / 2, y: rect.height / 2 } : { x: 0, y: 0 };

    this.camera.set(zoomAt(this.camera(), point, factor));
    this.scheduleCameraSave();
  }

  resetCamera(): void {
    this.camera.set({ ...IDENTITY_CAMERA });
    this.scheduleCameraSave();
  }

  onNodePointerDown(event: PointerEvent, placed: PlacedNode): void {
    if (event.button !== 0) {
      return;
    }

    const stage = this.stage?.nativeElement;
    if (!stage) {
      return;
    }

    const rect = stage.getBoundingClientRect();
    const camera = this.camera();
    const startX = event.clientX;
    const startY = event.clientY;
    const previousSelect = document.body.style.userSelect;
    let moved = false;

    document.body.style.userSelect = 'none';

    const move = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;

      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) {
        return;
      }

      moved = true;
      const delta = dragToWorld(dx, dy, camera.scale, {
        width: rect.width,
        height: rect.height,
      });

      this.dragPosition.set({
        id: placed.node.id,
        ...clampWorldPosition({ x: placed.x + delta.x, y: placed.y + delta.y }),
      });
    };

    const stop = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      document.body.style.userSelect = previousSelect;

      const dragged = this.dragPosition();
      this.dragPosition.set(null);

      if (moved && dragged) {
        void this.saveNodePosition(dragged.id, { x: dragged.x, y: dragged.y });
      }
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  }

  async clearLayout(): Promise<void> {
    await this.vault.apply([{ op: 'clearNodePositions' }], 'atlas.layout');
  }

  private async saveNodePosition(id: string, position: { x: number; y: number }): Promise<void> {
    await this.vault.apply([{ op: 'setNodePosition', id, position }], 'atlas.layout');
  }

  openSaveView(): void {
    this.saveViewOpen.set(true);
    this.viewName.set('');
    window.setTimeout(() => this.viewInput?.nativeElement.focus(), 0);
  }

  onViewNameInput(event: Event): void {
    this.viewName.set((event.target as HTMLInputElement).value);
  }

  cancelSaveView(): void {
    this.saveViewOpen.set(false);
    this.viewName.set('');
  }

  async saveView(): Promise<void> {
    const graph = this.vault.graph();
    if (!graph) {
      return;
    }

    const name = this.viewName().trim() || `视图 ${this.savedViews().length + 1}`;
    const view = createView(name, toViewFilter(this.filters()), this.camera());
    view.lenses = [...this.filters()];

    this.saveViewOpen.set(false);
    this.viewName.set('');

    await this.vault.apply(
      [{ op: 'setViews', views: upsertView(graph, view).views }],
      'atlas.view.save',
    );
  }

  applyView(view: SavedView): void {
    this.filters.set(resolveLenses(view));

    if (view.camera) {
      this.camera.set({ ...view.camera });
    }

    this.selectedId.set(null);
    this.scheduleCameraSave();
  }

  async removeView(view: SavedView): Promise<void> {
    const graph = this.vault.graph();
    if (!graph) {
      return;
    }

    const views = graph.views.filter((candidate) => candidate.id !== view.id);
    await this.vault.apply([{ op: 'setViews', views }], 'atlas.view.remove');
  }

  onMinimapPointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
      return;
    }

    const element = event.currentTarget as HTMLElement | null;
    if (!element) {
      return;
    }

    event.preventDefault();

    const moveTo = (clientX: number, clientY: number): void => {
      const rect = element.getBoundingClientRect();
      const point = worldPercentFromPoint(clientX, clientY, rect);
      this.camera.set(centerOnWorld(this.camera(), clampWorldPosition(point, 0), this.stageSize()));
    };

    moveTo(event.clientX, event.clientY);

    const move = (moveEvent: PointerEvent): void => moveTo(moveEvent.clientX, moveEvent.clientY);
    const stop = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      this.scheduleCameraSave();
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  }

  private onWheel(event: WheelEvent): void {
    if (!this.vault.manifest()) {
      return;
    }

    event.preventDefault();

    const rect = this.stage?.nativeElement.getBoundingClientRect();
    if (!rect) {
      return;
    }

    const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    this.camera.set(zoomAt(this.camera(), point, event.deltaY < 0 ? 1.12 : 1 / 1.12));
    this.scheduleCameraSave();
  }

  private scheduleCameraSave(): void {
    if (!this.vault.isTauri) {
      return;
    }

    if (this.cameraTimer !== null) {
      window.clearTimeout(this.cameraTimer);
    }

    this.cameraTimer = window.setTimeout(() => {
      this.cameraTimer = null;
      void this.saveCamera();
    }, 400);
  }

  private async saveCamera(): Promise<void> {
    const graph = this.vault.graph();

    if (!graph) {
      return;
    }

    const views = [
      ...graph.views.filter((view) => view.id !== 'default'),
      {
        id: 'default',
        name: 'Atlas',
        filter: {},
        camera: { ...this.camera() },
      },
    ];

    await this.vault.apply([{ op: 'setViews', views }], 'atlas.camera');
  }

  async openVault(): Promise<void> {
    this.cameraRestored = false;
    await this.vault.openVault();
    this.selectedId.set(null);
  }

  async createVault(): Promise<void> {
    this.cameraRestored = false;
    await this.vault.createVault();
    this.selectedId.set(null);
  }

  toggleFilter(filter: AtlasLens): void {
    const current = this.filters();
    this.filters.set(
      current.includes(filter) ? current.filter((item) => item !== filter) : [...current, filter],
    );
  }

  hasFilter(filter: AtlasLens): boolean {
    return this.filters().includes(filter);
  }

  clearFilters(): void {
    this.filters.set([]);
    this.clusterList.set(null);
  }

  openCluster(kind: ClusterKind): void {
    this.selectedId.set(null);
    this.clusterList.set({
      kind,
      nodes: this.visibleNodes().filter((node) => node.kind === kind),
    });
  }

  closeCluster(): void {
    this.clusterList.set(null);
  }

  selectClusterNode(node: NodeSummary): void {
    this.selectedId.set(node.id);
    this.clusterList.set(null);
  }

  select(id: string): void {
    this.selectedId.set(this.selectedId() === id ? null : id);
  }

  openParked(): void {
    this.store.parkRequested.set(true);
    this.store.setMode('flow');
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

  private matches(node: NodeSummary, filter: AtlasLens): boolean {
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

interface CardRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function cardRect(placed: PlacedNode, x = placed.x, y = placed.y): CardRect {
  const height = placed.dense ? 7 : 9;
  const margin = 0.7;

  return {
    x0: x - placed.width / 2 - margin,
    y0: y - height / 2 - margin,
    x1: x + placed.width / 2 + margin,
    y1: y + height / 2 + margin,
  };
}

function overlaps(left: CardRect, right: CardRect): boolean {
  return !(
    left.x1 <= right.x0 ||
    left.x0 >= right.x1 ||
    left.y1 <= right.y0 ||
    left.y0 >= right.y1
  );
}

/**
 * Manual positions are respected until two cards collide. Only free cards move;
 * cluster grids and the card currently under the pointer stay put.
 */
export function resolveFreeOverlaps(placed: PlacedNode[], draggingId?: string): PlacedNode[] {
  const free = placed.filter((item) => item.free && item.node.id !== draggingId);

  if (free.length === 0) {
    return placed;
  }

  const occupied: CardRect[] = placed
    .filter((item) => !item.free || item.node.id === draggingId)
    .map((item) => cardRect(item));
  const resolved = new Map<string, { x: number; y: number }>();
  const offsets = [
    [0, 0],
    [0, 4],
    [0, -4],
    [4, 0],
    [-4, 0],
    [4, 4],
    [-4, 4],
    [4, -4],
    [-4, -4],
    [0, 8],
    [8, 0],
    [-8, 0],
    [0, -8],
    [8, 8],
    [-8, 8],
    [8, -8],
    [-8, -8],
    [0, 12],
    [12, 0],
    [-12, 0],
    [0, -12],
    [12, 12],
    [-12, 12],
    [12, -12],
    [-12, -12],
  ];

  for (const item of free) {
    let chosen = { x: item.x, y: item.y };
    let chosenRect: CardRect | null = null;

    for (const [dx, dy] of offsets) {
      const x = Math.max(4 + item.width / 2, Math.min(96 - item.width / 2, item.x + dx));
      const y = Math.max(5, Math.min(95, item.y + dy));
      const rect = cardRect(item, x, y);

      if (!occupied.some((other) => overlaps(rect, other))) {
        chosen = { x, y };
        chosenRect = rect;
        break;
      }
    }

    occupied.push(chosenRect ?? cardRect(item, chosen.x, chosen.y));
    resolved.set(item.node.id, chosen);
  }

  return placed.map((item) => {
    const position = resolved.get(item.node.id);
    return position ? { ...item, ...position } : item;
  });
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
