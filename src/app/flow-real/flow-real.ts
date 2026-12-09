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
import { open } from '@tauri-apps/plugin-dialog';
import { WindowChrome } from '../chrome/window-chrome';
import { WindowControls } from '../chrome/window-controls';
import { createNode } from '../core/block-tree';
import { createEdge } from '../core/graph';
import { ensureUniqueNodeId, jsonToNode, markdownToNode } from '../core/import';
import { toNodeFile } from '../core/serialization';
import type { Edge, EdgeType } from '../core/types';
import { DocumentEditor } from '../editor/document-editor';
import { SearchService } from '../search/search.service';
import { demoManifest } from '../services/demo-vault';
import { VaultService, type NodeSummary, type SearchHit } from '../services/vault.service';
import { SettingsService } from '../settings/settings.service';
import { HistoryService } from '../workbench/history.service';
import { NodeMenuService } from '../workbench/node-menu.service';
import { WorkbenchStore, type FocusMode, type HistoryEntry } from '../workbench/workbench.store';

interface PlacedNode {
  node: NodeSummary;
  x: number;
  y: number;
}

@Component({
  selector: 'app-flow-real',
  imports: [DocumentEditor, WindowControls],
  templateUrl: './flow-real.html',
  styleUrl: './flow-real.scss',
})
export class FlowReal implements OnInit, AfterViewInit, OnDestroy {
  readonly vault = inject(VaultService);
  readonly store = inject(WorkbenchStore);
  readonly commands = inject(HistoryService);
  readonly settings = inject(SettingsService);
  readonly chrome = inject(WindowChrome);
  readonly search = inject(SearchService);
  readonly nodeMenu = inject(NodeMenuService);

  readonly demo =
    !this.vault.isTauri && new URLSearchParams(window.location.search).get('demo') === '1';

  readonly focusId = this.store.focusId;
  readonly path = this.store.path;
  readonly docOpen = this.store.docOpen;
  readonly history = this.store.history;
  readonly historyIndex = this.store.historyIndex;

  readonly creating = signal(false);
  readonly parkOpen = signal(false);
  readonly parkDraft = signal('');
  readonly historyOpen = signal(false);
  readonly relationOpen = signal(false);
  readonly assocOpen = signal(false);
  readonly searchOpen = signal(false);
  readonly searchQuery = signal('');
  readonly searchResults = signal<SearchHit[]>([]);
  readonly searching = signal(false);
  readonly revealBlockId = this.store.revealBlockId;
  readonly takeawayOpen = signal(false);
  readonly takeawayDraft = signal('');
  readonly stageHeight = signal(0);
  readonly parentScroll = signal(0);
  readonly childScroll = signal(0);
  private searchTimer: number | null = null;
  private searchSeq = 0;
  private resizeObserver?: ResizeObserver;

  @ViewChild('flowStage')
  private flowStage?: ElementRef<HTMLElement>;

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

  readonly focusSummary = this.store.focusSummary;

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
    // A promoted block has both an `expands` edge and a derived reference;
    // it should appear once, as a child, not again as an association.
    const structural = new Set([
      ...this.parents().map((node) => node.id),
      ...this.children().map((node) => node.id),
    ]);

    for (const edge of graph.edges) {
      if (edge.type === 'expands') {
        continue;
      }

      if (edge.from !== focus && edge.to !== focus) {
        continue;
      }

      const other = edge.from === focus ? edge.to : edge.from;
      const summary = this.summaryOf(other);

      if (summary && summary.status !== 'parked' && !structural.has(summary.id)) {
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

    const parents = placeScrollColumn(this.parents(), 15, this.parentScroll(), this.stageHeight());
    const children = placeScrollColumn(this.children(), 81, this.childScroll(), this.stageHeight());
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

    return buildEdgeViews(graph.edges, focus.id, layout.positions);
  });

  constructor() {
    effect(() => {
      if (this.store.parkRequested()) {
        this.store.parkRequested.set(false);
        queueMicrotask(() => this.togglePark());
      }
    });
  }

  ngOnInit(): void {
    if (!this.vault.isTauri) {
      if (this.demo && !this.vault.manifest()) {
        this.vault.manifest.set(demoManifest());
      }

      if (this.demo) {
        this.store.hydrate();

        if (new URLSearchParams(window.location.search).get('search') === '1') {
          const query = new URLSearchParams(window.location.search).get('q') ?? '';
          this.search.query.set(query);
          this.search.openSearch();
        }
      }
      return;
    }

    void this.vault.refresh().then(() => {
      this.store.hydrate();
    });
  }

  ngAfterViewInit(): void {
    const element = this.flowStage?.nativeElement;

    if (!element) {
      return;
    }

    const measure = (): void => this.stageHeight.set(element.getBoundingClientRect().height);
    measure();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(measure);
      this.resizeObserver.observe(element);
    }
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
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
    const node = createNode({ title: '未命名想法' });
    const result = await this.vault.apply(
      [{ op: 'writeNode', node: toNodeFile(node) }],
      'node.create',
    );
    this.creating.set(false);

    if (!result) {
      return;
    }

    this.commands.record(
      '新想法',
      [{ op: 'deleteNode', id: node.id }],
      [{ op: 'restoreNode', id: node.id }],
    );
    this.focus(node.id, 'replace');
  }

  async exportCurrent(): Promise<void> {
    const id = this.focusId();
    if (!id) {
      return;
    }

    const node = await this.vault.readNode(id);
    if (node) {
      await this.vault.exportNode(node);
    }
  }

  async importFile(): Promise<void> {
    if (!this.vault.isTauri) {
      return;
    }

    const selected = await open({
      multiple: false,
      title: '导入 Markdown 或 JSON',
      filters: [
        { name: 'Maru', extensions: ['md', 'markdown', 'json'] },
        { name: 'Markdown', extensions: ['md', 'markdown'] },
        { name: 'JSON', extensions: ['json'] },
      ],
    });

    if (!selected || Array.isArray(selected)) {
      return;
    }

    const text = await this.vault.readTextFile(selected);

    if (text === null) {
      return;
    }

    try {
      const extension = selected.split('.').pop()?.toLowerCase();
      const parsed = extension === 'json' ? jsonToNode(text) : markdownToNode(text);
      const node = ensureUniqueNodeId(
        parsed,
        new Set(this.vault.nodes().map((candidate) => candidate.id)),
      );

      const result = await this.vault.apply(
        [{ op: 'writeNode', node: toNodeFile(node) }],
        'node.import',
      );

      if (!result) {
        return;
      }

      this.commands.record(
        '导入',
        [{ op: 'deleteNode', id: node.id }],
        [{ op: 'restoreNode', id: node.id }],
      );
      this.focus(node.id, 'replace');
    } catch (error) {
      this.vault.error.set(error instanceof Error ? error.message : String(error));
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

    const node = createNode({ title });
    const edge = createEdge({ from: focus, to: node.id, type });

    const result = await this.vault.apply(
      [
        { op: 'writeNode', node: toNodeFile(node) },
        { op: 'addEdge', edge },
      ],
      'node.create+edge.create',
    );

    this.creating.set(false);

    if (!result) {
      return;
    }

    this.commands.record(
      type === 'expands' ? '新建子节点' : '新建关联',
      [
        { op: 'deleteNode', id: node.id },
        { op: 'removeEdge', id: edge.id },
      ],
      [
        { op: 'restoreNode', id: node.id },
        { op: 'addEdge', edge },
      ],
    );

    this.focus(node.id, 'push');
  }

  focus(id: string, mode: FocusMode = 'push'): void {
    if (id === this.focusId() && mode === 'push') {
      return;
    }

    this.closeOverlays();
    this.parentScroll.set(0);
    this.childScroll.set(0);
    this.store.focus(id, mode);
  }

  focusCrumb(id: string): void {
    this.focus(id);
  }

  back(): void {
    this.closeOverlays();
    this.parentScroll.set(0);
    this.childScroll.set(0);
    this.store.back();
  }

  forward(): void {
    this.closeOverlays();
    this.parentScroll.set(0);
    this.childScroll.set(0);
    this.store.forward();
  }

  historyClick(index: number): void {
    this.closeOverlays();
    this.store.historyClick(index);
  }

  toggleTakeaway(): void {
    if (!this.vault.graph()?.threads?.length) {
      return;
    }

    this.closeOverlays();
    this.takeawayDraft.set(this.store.takeaway());
    this.takeawayOpen.set(true);
  }

  async saveTakeaway(): Promise<void> {
    await this.store.saveTakeaway(this.takeawayDraft());
    this.takeawayOpen.set(false);
  }

  async undo(): Promise<void> {
    if (await this.commands.undo()) {
      this.afterHistoryChange();
    }
  }

  async redo(): Promise<void> {
    if (await this.commands.redo()) {
      this.afterHistoryChange();
    }
  }

  private afterHistoryChange(): void {
    this.closeOverlays();
    this.docOpen.set(false);
    this.store.ensureFocus();
  }

  switchMode(event: Event, mode: 'flow' | 'atlas'): void {
    event.preventDefault();
    this.closeOverlays();
    this.store.setMode(mode);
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

  chooseSearch(hit: SearchHit): void {
    this.searchOpen.set(false);
    this.revealBlockId.set(hit.blockId);
    this.focus(hit.nodeId);

    if (hit.blockId) {
      this.openDoc();
    }
  }

  openBacklink(id: string): void {
    this.revealBlockId.set(null);
    this.focus(id);
    this.openDoc();
  }

  chooseFirstSearch(): void {
    const first = this.searchResults()[0];
    if (first) {
      this.chooseSearch(first);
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

    const node = createNode({ title, status: 'parked' });
    const edge = createEdge({ from: focus, to: node.id, type: 'relates' });

    const result = await this.vault.apply(
      [
        { op: 'writeNode', node: toNodeFile(node) },
        { op: 'addEdge', edge },
      ],
      'node.park',
    );

    this.creating.set(false);

    if (!result) {
      return;
    }

    this.commands.record(
      '停泊',
      [
        { op: 'deleteNode', id: node.id },
        { op: 'removeEdge', id: edge.id },
      ],
      [
        { op: 'restoreNode', id: node.id },
        { op: 'addEdge', edge },
      ],
    );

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

    const result = await this.vault.apply(
      [{ op: 'setNodeStatus', id, status: 'active' }],
      'node.restore',
    );

    if (result) {
      this.commands.record(
        '恢复停泊',
        [{ op: 'setNodeStatus', id, status: 'parked' }],
        [{ op: 'setNodeStatus', id, status: 'active' }],
      );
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
        this.searchOpen() ||
        this.takeawayOpen()
      ) {
        this.docOpen.set(false);
        this.parkOpen.set(false);
        this.historyOpen.set(false);
        this.relationOpen.set(false);
        this.assocOpen.set(false);
        this.searchOpen.set(false);
        this.takeawayOpen.set(false);
        event.preventDefault();
      }
      return;
    }

    if (isTypingTarget(event.target)) {
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();

      if (event.shiftKey) {
        void this.redo();
      } else {
        void this.undo();
      }
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      void this.redo();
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

  private closeOverlays(): void {
    this.parkOpen.set(false);
    this.historyOpen.set(false);
    this.relationOpen.set(false);
    this.assocOpen.set(false);
    this.searchOpen.set(false);
    this.takeawayOpen.set(false);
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
    return this.store.nodeMap().get(id);
  }

  private async afterVaultChange(): Promise<void> {
    this.closeOverlays();
    this.commands.clear();
    this.store.afterVaultChange();
  }
}

const COLUMN_TOP = 0.16;
const COLUMN_HEIGHT = 0.68;
const COLUMN_PAD = 10;
const COLUMN_CARD = 66;
const COLUMN_GAP = 10;

/**
 * Column cards keep a fixed height so edges always attach to the same rows.
 * A short column centers itself vertically on the focus; a long one anchors
 * to the top and scrolls. The returned centers match the flex layout.
 */
export function placeScrollColumn(
  nodes: NodeSummary[],
  x: number,
  scrollTop: number,
  stageHeight: number,
): PlacedNode[] {
  if (!nodes.length) {
    return [];
  }

  if (stageHeight <= 0) {
    return nodes.map((node) => ({ node, x, y: 50 }));
  }

  const top = stageHeight * COLUMN_TOP;
  const viewport = stageHeight * COLUMN_HEIGHT;
  const content = nodes.length * COLUMN_CARD + (nodes.length - 1) * COLUMN_GAP;
  const free = viewport - COLUMN_PAD * 2 - content;
  const offset = free > 0 ? free / 2 : -scrollTop;

  return nodes.map((node, index) => {
    const center = top + COLUMN_PAD + offset + index * (COLUMN_CARD + COLUMN_GAP) + COLUMN_CARD / 2;
    return { node, x, y: (center / stageHeight) * 100 };
  });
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

function insideColumns(point: { x: number; y: number }): boolean {
  return point.y >= 14 && point.y <= 86;
}

export interface EdgeView {
  id: string;
  d: string;
  dashed: boolean;
}

/**
 * One line per displayed node pair. A promoted block can carry both an
 * `expands` edge and a derived `references` edge to the same node, which used
 * to render as solid and dashed lines on top of each other.
 */
export function buildEdgeViews(
  edges: Edge[],
  focusId: string,
  positions: Map<string, { x: number; y: number }>,
): EdgeView[] {
  const chosen = new Map<
    string,
    { id: string; dashed: boolean; from: { x: number; y: number }; to: { x: number; y: number } }
  >();

  for (const edge of edges) {
    if (edge.from !== focusId && edge.to !== focusId) {
      continue;
    }

    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to || !insideColumns(from) || !insideColumns(to)) {
      continue;
    }

    const key = [edge.from, edge.to].sort().join('\u0000');
    const dashed = edge.type !== 'expands';
    const existing = chosen.get(key);

    // Keep the structural line when both kinds exist; otherwise the first one.
    if (existing && (!existing.dashed || dashed)) {
      continue;
    }

    chosen.set(key, { id: edge.id, dashed, from, to });
  }

  return [...chosen.values()].map(({ id, dashed, from, to }) => ({
    id,
    d: dashed ? curvedPath(from, to) : straightPath(from, to),
    dashed,
  }));
}

function straightPath(from: { x: number; y: number }, to: { x: number; y: number }): string {
  return `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
}

function curvedPath(from: { x: number; y: number }, to: { x: number; y: number }): string {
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
