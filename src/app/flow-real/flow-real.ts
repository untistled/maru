import {
  Component,
  ElementRef,
  HostListener,
  OnInit,
  ViewChild,
  computed,
  inject,
  signal,
} from '@angular/core';
import { addEdge, createEdge } from '../core/graph';
import { nowIso } from '../core/ids';
import { emptyGraph } from '../core/serialization';
import type { EdgeType } from '../core/types';
import { DocumentEditor } from '../editor/document-editor';
import { demoManifest } from '../services/demo-vault';
import { VaultService, type NodeSummary, type SearchHit } from '../services/vault.service';

interface PlacedNode {
  node: NodeSummary;
  x: number;
  y: number;
}

interface HistoryEntry {
  id: string;
  path: string[];
  at: string;
}

type FocusMode = 'push' | 'replace' | 'sibling';

@Component({
  selector: 'app-flow-real',
  imports: [DocumentEditor],
  templateUrl: './flow-real.html',
  styleUrl: './flow-real.scss',
})
export class FlowReal implements OnInit {
  readonly vault = inject(VaultService);

  readonly demo =
    !this.vault.isTauri && new URLSearchParams(window.location.search).get('demo') === '1';

  readonly focusId = signal<string | null>(null);
  readonly path = signal<string[]>([]);
  readonly docOpen = signal(false);
  readonly creating = signal(false);
  readonly parkOpen = signal(false);
  readonly parkDraft = signal('');
  readonly historyOpen = signal(false);
  readonly history = signal<HistoryEntry[]>([]);
  readonly historyIndex = signal(-1);
  readonly relationOpen = signal(false);
  readonly assocOpen = signal(false);
  readonly searchOpen = signal(false);
  readonly searchQuery = signal('');
  readonly searchResults = signal<SearchHit[]>([]);
  readonly searching = signal(false);
  private searchTimer: number | null = null;
  private searchSeq = 0;

  @ViewChild('parkInput')
  private parkInput?: ElementRef<HTMLInputElement>;

  @ViewChild('searchInput')
  private searchInput?: ElementRef<HTMLInputElement>;

  readonly parked = computed(() => this.vault.nodes().filter((node) => node.status === 'parked'));

  readonly historyEntries = computed(() =>
    this.history()
      .map((entry, index) => ({
        ...entry,
        index,
        node: this.summaryOf(entry.id),
      }))
      .filter((entry): entry is HistoryEntry & { index: number; node: NodeSummary } =>
        Boolean(entry.node),
      ),
  );

  readonly focusSummary = computed(
    () => this.vault.nodes().find((node) => node.id === this.focusId()) ?? null,
  );

  readonly crumbSegments = computed(() => {
    const path = this.path();
    const graph = this.vault.graph();
    const byId = new Map(this.vault.nodes().map((node) => [node.id, node]));

    return path
      .map((id, index) => {
        const node = byId.get(id);
        if (!node) {
          return null;
        }

        const previousId = index > 0 ? path[index - 1] : null;
        const jumpFromPrevious = previousId
          ? !graph?.edges.some(
              (edge) => edge.from === previousId && edge.to === id && edge.type === 'expands',
            )
          : false;

        return { node, jumpFromPrevious };
      })
      .filter((segment): segment is { node: NodeSummary; jumpFromPrevious: boolean } =>
        Boolean(segment),
      );
  });

  readonly parents = computed(() => this.neighbors('in'));

  readonly children = computed(() => this.neighbors('out'));

  readonly associations = computed(() => {
    const focus = this.focusId();
    const graph = this.vault.graph();
    if (!focus || !graph) {
      return [];
    }

    const seen = new Map<string, NodeSummary>();

    for (const edge of graph.edges) {
      if (edge.type === 'expands') {
        continue;
      }

      if (edge.from !== focus && edge.to !== focus) {
        continue;
      }

      const other = edge.from === focus ? edge.to : edge.from;
      const summary = this.summaryOf(other);

      if (summary && summary.status !== 'parked') {
        seen.set(summary.id, summary);
      }
    }

    return [...seen.values()];
  });

  readonly siblingParent = computed(() => {
    const focus = this.focusId();
    const graph = this.vault.graph();
    if (!focus || !graph) {
      return null;
    }

    return graph.edges.find((edge) => edge.to === focus && edge.type === 'expands')?.from ?? null;
  });

  readonly siblings = computed(() => {
    const parent = this.siblingParent();
    const focus = this.focusId();
    const graph = this.vault.graph();
    if (!parent || !focus || !graph) {
      return [];
    }

    return graph.edges
      .filter((edge) => edge.from === parent && edge.type === 'expands' && edge.to !== focus)
      .map((edge) => this.summaryOf(edge.to))
      .filter((node): node is NodeSummary => node !== undefined && node.status !== 'parked');
  });

  readonly layout = computed(() => {
    const focus = this.focusSummary();
    if (!focus) {
      return null;
    }

    const parents = placeColumn(this.parents(), 18);
    const children = placeColumn(this.children(), 71);
    const assoc = placeAssociations(this.associations());
    const associations = assoc.placed;
    const positions = new Map<string, { x: number; y: number }>([[focus.id, { x: 43, y: 50 }]]);

    for (const placed of [...parents, ...children, ...associations]) {
      positions.set(placed.node.id, { x: placed.x, y: placed.y });
    }

    return {
      focus,
      parents,
      children,
      associations,
      associationOverflow: assoc.overflow,
      positions,
    };
  });

  readonly edgeViews = computed(() => {
    const focus = this.focusSummary();
    const graph = this.vault.graph();
    const layout = this.layout();
    if (!focus || !graph || !layout) {
      return [];
    }

    return graph.edges
      .filter((edge) => edge.from === focus.id || edge.to === focus.id)
      .map((edge) => {
        const from = layout.positions.get(edge.from);
        const to = layout.positions.get(edge.to);
        if (!from || !to) {
          return null;
        }

        return {
          id: edge.id,
          d: edgePath(from, to),
          dashed: edge.type !== 'expands',
        };
      })
      .filter((edge): edge is { id: string; d: string; dashed: boolean } => Boolean(edge));
  });

  ngOnInit(): void {
    if (!this.vault.isTauri) {
      if (this.demo) {
        this.vault.manifest.set(demoManifest());
        this.applyFocusParam();
        this.ensureFocus();

        if (new URLSearchParams(window.location.search).get('search') === '1') {
          this.toggleSearch();

          const query = new URLSearchParams(window.location.search).get('q');
          if (query) {
            this.searchQuery.set(query);
            void this.runSearch(query);
          }
        }
      }
      return;
    }

    void this.vault.refresh().then(() => {
      this.applyFocusParam();
      this.ensureFocus();
    });
  }

  async openVault(): Promise<void> {
    await this.vault.openVault();
    this.afterVaultChange();
  }

  async createVault(): Promise<void> {
    await this.vault.createVault();
    this.afterVaultChange();
  }

  async newThought(): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    this.creating.set(true);
    const node = await this.vault.createThought('未命名想法');
    this.creating.set(false);

    if (node) {
      this.focus(node.id, 'replace');
    }
  }

  async newChild(): Promise<void> {
    await this.createLinked('expands', '未命名想法');
  }

  async newAssociation(type: EdgeType = 'relates'): Promise<void> {
    const titles: Record<EdgeType, string> = {
      expands: '未命名想法',
      relates: '未命名关联',
      opposes: '未命名反对',
      answers: '未命名回答',
      cites: '未命名引用',
      references: '未命名引用',
    };

    await this.createLinked(type, titles[type]);
  }

  toggleRelation(): void {
    if (!this.vault.manifest()) {
      return;
    }

    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);
    this.docOpen.set(false);
    this.relationOpen.set(!this.relationOpen());
  }

  chooseRelation(type: EdgeType): void {
    this.relationOpen.set(false);
    void this.newAssociation(type);
  }

  toggleAssociations(): void {
    if (!this.associations().length) {
      return;
    }

    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.searchOpen.set(false);
    this.docOpen.set(false);
    this.assocOpen.set(!this.assocOpen());
  }

  chooseAssociation(id: string): void {
    this.assocOpen.set(false);
    this.focus(id, 'push');
  }

  private async createLinked(type: EdgeType, title: string): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    const focus = this.focusId();
    if (!focus || this.creating()) {
      return;
    }

    this.creating.set(true);
    const node = await this.vault.createThought(title);
    if (!node) {
      this.creating.set(false);
      return;
    }

    const graph = this.vault.graph() ?? emptyGraph();
    const edge = createEdge({
      from: focus,
      to: node.id,
      type,
    });

    await this.vault.writeGraph(addEdge(graph, edge));
    await this.vault.appendJournal('edge.create', {
      from: focus,
      to: node.id,
      type,
    });
    this.creating.set(false);
    this.focus(node.id, 'push');
  }

  focus(id: string, mode: FocusMode = 'push'): void {
    if (id === this.focusId() && mode === 'push') {
      return;
    }

    const path = this.path();
    const existing = path.indexOf(id);
    let next: string[];

    if (mode === 'sibling') {
      next = [...path];
      if (next.length) {
        next[next.length - 1] = id;
      } else {
        next.push(id);
      }
    } else if (existing >= 0) {
      next = path.slice(0, existing + 1);
    } else if (mode === 'replace' || path.length === 0) {
      next = [id];
    } else {
      next = [...path, id];
    }

    this.focusId.set(id);
    this.path.set(next);
    this.docOpen.set(false);
    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);
    this.recordHistory(id, next);
  }

  focusCrumb(id: string): void {
    this.focus(id);
  }

  back(): void {
    const index = this.historyIndex();
    if (index > 0) {
      this.applyHistory(this.history()[index - 1], index - 1);
    }
  }

  forward(): void {
    const index = this.historyIndex();
    const entries = this.history();
    if (index >= 0 && index < entries.length - 1) {
      this.applyHistory(entries[index + 1], index + 1);
    }
  }

  historyClick(index: number): void {
    const entry = this.history()[index];
    if (entry) {
      this.applyHistory(entry, index);
    }
  }

  toggleHistory(): void {
    if (!this.vault.manifest()) {
      return;
    }

    this.parkOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);
    this.docOpen.set(false);
    this.historyOpen.set(!this.historyOpen());
  }

  toggleSearch(): void {
    if (!this.vault.manifest()) {
      return;
    }

    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    const open = !this.searchOpen();
    this.searchOpen.set(open);

    if (open) {
      void this.runSearch(this.searchQuery());
      window.setTimeout(() => this.searchInput?.nativeElement.focus(), 0);
    }
  }

  onSearchInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.searchQuery.set(value);

    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
    }

    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      void this.runSearch(value);
    }, 120);
  }

  chooseSearch(id: string): void {
    this.searchOpen.set(false);
    this.focus(id);
  }

  chooseFirstSearch(): void {
    const first = this.searchResults()[0];
    if (first) {
      this.chooseSearch(first.nodeId);
    }
  }

  searchKind(id: string): string {
    return this.summaryOf(id)?.kind ?? 'thought';
  }

  private async runSearch(query: string): Promise<void> {
    const trimmed = query.trim();
    const seq = ++this.searchSeq;

    if (!trimmed) {
      this.searching.set(false);
      this.searchResults.set(this.vault.nodes().slice(0, 8).map(summaryHit));
      return;
    }

    if (!this.vault.isTauri) {
      const lower = trimmed.toLowerCase();
      this.searching.set(false);
      this.searchResults.set(
        this.vault
          .nodes()
          .filter((node) => node.title.toLowerCase().includes(lower))
          .slice(0, 10)
          .map(summaryHit),
      );
      return;
    }

    this.searching.set(true);
    const hits = await this.vault.search(trimmed, 12);

    if (seq !== this.searchSeq) {
      return;
    }

    this.searching.set(false);
    this.searchResults.set(hits);
  }

  onSiblingChange(event: Event): void {
    const id = (event.target as HTMLSelectElement).value;
    if (id) {
      this.focus(id, 'sibling');
    }
  }

  togglePark(): void {
    if (!this.vault.manifest()) {
      return;
    }

    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);
    this.docOpen.set(false);
    const open = !this.parkOpen();
    this.parkOpen.set(open);

    if (open) {
      window.setTimeout(() => this.parkInput?.nativeElement.focus(), 0);
    }
  }

  onParkInput(event: Event): void {
    this.parkDraft.set((event.target as HTMLInputElement).value);
  }

  async submitPark(): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    const focus = this.focusId();
    const title = this.parkDraft().trim();
    if (!focus || !title) {
      return;
    }

    this.creating.set(true);
    const node = await this.vault.createThought(title, 'thought', 'parked');
    if (!node) {
      this.creating.set(false);
      return;
    }

    const graph = this.vault.graph() ?? emptyGraph();
    const edge = createEdge({
      from: focus,
      to: node.id,
      type: 'relates',
    });

    await this.vault.writeGraph(addEdge(graph, edge));
    await this.vault.appendJournal('edge.create', {
      from: focus,
      to: node.id,
      type: 'relates',
    });
    this.creating.set(false);
    this.parkDraft.set('');
    this.parkOpen.set(false);
  }

  focusParked(id: string): void {
    this.parkOpen.set(false);
    this.focus(id, 'push');
  }

  async restoreParked(id: string): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    const node = await this.vault.readNode(id);
    if (!node) {
      return;
    }

    const summary = await this.vault.writeNode({
      ...node,
      status: 'active',
      updatedAt: nowIso(),
    });

    if (summary) {
      await this.vault.appendJournal('node.restore', { id });
    }
  }

  formatTime(iso: string): string {
    if (!iso) {
      return '';
    }

    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? iso
      : date.toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
        });
  }

  openDoc(id?: string): void {
    if (!this.vault.isTauri) {
      return;
    }

    if (id) {
      this.focus(id);
    }

    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);

    if (this.focusId()) {
      this.docOpen.set(true);
    }
  }

  toggleDoc(): void {
    if (!this.vault.isTauri) {
      return;
    }

    if (this.focusId()) {
      this.parkOpen.set(false);
      this.historyOpen.set(false);
      this.relationOpen.set(false);
      this.assocOpen.set(false);
      this.searchOpen.set(false);
      this.docOpen.set(!this.docOpen());
    }
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (
        this.docOpen() ||
        this.parkOpen() ||
        this.historyOpen() ||
        this.relationOpen() ||
        this.assocOpen() ||
        this.searchOpen()
      ) {
        this.docOpen.set(false);
        this.parkOpen.set(false);
        this.historyOpen.set(false);
        this.relationOpen.set(false);
        this.assocOpen.set(false);
        this.searchOpen.set(false);
        event.preventDefault();
      }
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      this.toggleSearch();
      event.preventDefault();
      return;
    }

    if (isTypingTarget(event.target)) {
      return;
    }

    if (event.key.toLowerCase() === 'd' && !event.metaKey && !event.ctrlKey) {
      this.toggleDoc();
      event.preventDefault();
      return;
    }

    if (event.key.toLowerCase() === 'p' && !event.metaKey && !event.ctrlKey) {
      this.togglePark();
      event.preventDefault();
      return;
    }

    if (event.key === 'Enter') {
      if (event.metaKey || event.ctrlKey) {
        void this.newAssociation();
      } else {
        void this.newChild();
      }
      event.preventDefault();
      return;
    }

    if (event.altKey && event.key === 'ArrowLeft') {
      this.back();
      event.preventDefault();
      return;
    }

    if (event.altKey && event.key === 'ArrowRight') {
      this.forward();
      event.preventDefault();
    }
  }

  private applyHistory(entry: HistoryEntry, index: number): void {
    this.focusId.set(entry.id);
    this.path.set([...entry.path]);
    this.docOpen.set(false);
    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);
    this.historyIndex.set(index);
  }

  private recordHistory(id: string, path: string[]): void {
    const entries = this.history();
    const index = this.historyIndex();
    const trimmed = index >= 0 ? entries.slice(0, index + 1) : [];
    const last = trimmed.at(-1);

    if (last?.id === id) {
      if (JSON.stringify(last.path) !== JSON.stringify(path)) {
        trimmed[trimmed.length - 1] = {
          ...last,
          path: [...path],
          at: nowIso(),
        };
        this.history.set(trimmed);
        this.historyIndex.set(trimmed.length - 1);
      }
      return;
    }

    const next = [...trimmed, { id, path: [...path], at: nowIso() }].slice(-80);

    this.history.set(next);
    this.historyIndex.set(next.length - 1);
  }

  private neighbors(direction: 'in' | 'out'): NodeSummary[] {
    const focus = this.focusId();
    const graph = this.vault.graph();
    if (!focus || !graph) {
      return [];
    }

    return graph.edges
      .filter(
        (edge) =>
          edge.type === 'expands' && (direction === 'in' ? edge.to === focus : edge.from === focus),
      )
      .map((edge) => this.summaryOf(direction === 'in' ? edge.from : edge.to))
      .filter((node): node is NodeSummary => node !== undefined && node.status !== 'parked');
  }

  private summaryOf(id: string): NodeSummary | undefined {
    return this.vault.nodes().find((node) => node.id === id);
  }

  private async afterVaultChange(): Promise<void> {
    this.focusId.set(null);
    this.path.set([]);
    this.docOpen.set(false);
    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);
    this.history.set([]);
    this.historyIndex.set(-1);
    this.ensureFocus();
  }

  private ensureFocus(): void {
    const nodes = this.vault.nodes();
    if (nodes.length === 0) {
      this.focusId.set(null);
      this.path.set([]);
      return;
    }

    const current = this.focusId();
    if (current && nodes.some((node) => node.id === current)) {
      if (!this.path().includes(current)) {
        this.path.set([...this.path(), current]);
      }
      return;
    }

    this.focus(nodes[0].id, 'replace');
  }

  /**
   * Atlas links to `/?focus=<id>`; rebuild the thread path from `expands`
   * so the breadcrumb still reads like a real thread, not a lone jump.
   */
  private applyFocusParam(): void {
    const id = new URLSearchParams(window.location.search).get('focus');
    if (!id || !this.summaryOf(id)) {
      return;
    }

    this.focusId.set(id);
    this.path.set(this.ancestorPath(id));
    this.recordHistory(id, this.path());
  }

  private ancestorPath(id: string): string[] {
    const graph = this.vault.graph();
    if (!graph) {
      return [id];
    }

    const parentOf = new Map<string, string>();
    for (const edge of graph.edges) {
      if (edge.type === 'expands') {
        parentOf.set(edge.to, edge.from);
      }
    }

    const path = [id];
    let current = id;

    while (parentOf.has(current)) {
      const parent = parentOf.get(current);
      if (!parent || path.includes(parent)) {
        break;
      }
      path.unshift(parent);
      current = parent;
    }

    return path;
  }
}

function placeColumn(nodes: NodeSummary[], x: number): PlacedNode[] {
  if (nodes.length === 0) {
    return [];
  }

  if (nodes.length === 1) {
    return [{ node: nodes[0], x, y: 50 }];
  }

  const top = 28;
  const bottom = 72;
  const step = (bottom - top) / (nodes.length - 1);

  return nodes.map((node, index) => ({
    node,
    x,
    y: top + step * index,
  }));
}

function placeAssociations(nodes: NodeSummary[]): {
  placed: PlacedNode[];
  overflow: number;
} {
  if (nodes.length === 0) {
    return { placed: [], overflow: 0 };
  }

  if (nodes.length === 1) {
    return {
      placed: [{ node: nodes[0], x: 43, y: 22 }],
      overflow: 0,
    };
  }

  if (nodes.length === 2) {
    return {
      placed: [
        { node: nodes[0], x: 43, y: 22 },
        { node: nodes[1], x: 43, y: 78 },
      ],
      overflow: 0,
    };
  }

  const visible = nodes.slice(0, 4);
  const topCount = Math.ceil(visible.length / 2);
  const top = visible.slice(0, topCount);
  const bottom = visible.slice(topCount);
  const xs = (count: number): number[] => (count === 1 ? [43] : [32, 54]);

  return {
    placed: [
      ...top.map((node, index) => ({
        node,
        x: xs(top.length)[index],
        y: 22,
      })),
      ...bottom.map((node, index) => ({
        node,
        x: xs(bottom.length)[index],
        y: 78,
      })),
    ],
    overflow: Math.max(0, nodes.length - visible.length),
  };
}

function edgePath(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;

  if (Math.abs(dx) >= Math.abs(dy)) {
    const curve = Math.max(4, Math.min(Math.abs(dx) * 0.45, 18));
    const sign = dx >= 0 ? 1 : -1;
    return `M ${from.x} ${from.y} C ${from.x + sign * curve} ${from.y}, ${
      to.x - sign * curve
    } ${to.y}, ${to.x} ${to.y}`;
  }

  const curve = Math.max(3, Math.min(Math.abs(dy) * 0.45, 14));
  const sign = dy >= 0 ? 1 : -1;
  return `M ${from.x} ${from.y} C ${from.x} ${from.y + sign * curve}, ${to.x} ${
    to.y - sign * curve
  }, ${to.x} ${to.y}`;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return Boolean(target.closest('input, textarea, [contenteditable="true"], select, button, a'));
}

function summaryHit(node: NodeSummary): SearchHit {
  return {
    nodeId: node.id,
    title: node.title,
    blockId: null,
    snippet: '',
    titleMatch: true,
  };
}
