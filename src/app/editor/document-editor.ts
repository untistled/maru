import {
  AfterViewInit,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
  effect,
  inject,
  signal,
} from '@angular/core';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import { nodeTitle, setNodeTitle } from '../core/block-tree';
import { bytesToBase64 } from '../core/base64';
import { createEdge } from '../core/graph';
import { nowIso } from '../core/ids';
import { promoteBlock } from '../core/promote';
import { toNodeFile } from '../core/serialization';
import type { MaruNode } from '../core/types';
import { VaultService, type Backlink, type BlockHit } from '../services/vault.service';
import { HistoryService } from '../workbench/history.service';
import { createMaruEditorExtensions } from './block-schema';
import { docToNode, type TiptapDoc } from './node-doc';
import { isEmptyYDoc, seedYDoc, yDocFromNode } from './yjs-node';

/** Updates applied from another device must never re-enter the outbox. */
const SYNC_ORIGIN = 'sync-remote';

@Component({
  selector: 'app-document-editor',
  imports: [],
  templateUrl: './document-editor.html',
  styleUrl: './document-editor.scss',
})
export class DocumentEditor implements AfterViewInit, OnChanges, OnDestroy {
  @Input() nodeId: string | null = null;
  @Input() revealBlockId: string | null = null;

  @Output() readonly openNode = new EventEmitter<string>();

  @ViewChild('editorHost', { static: true })
  private editorHost!: ElementRef<HTMLDivElement>;

  @ViewChild('pickerInput')
  private pickerInput?: ElementRef<HTMLInputElement>;

  @ViewChild('titleInput')
  private titleInput?: ElementRef<HTMLInputElement>;

  readonly status = signal('未选择节点');
  readonly titleDraft = signal('');
  readonly backlinks = signal<Backlink[]>([]);
  readonly pickerOpen = signal(false);
  readonly pickerQuery = signal('');
  readonly pickerResults = signal<BlockHit[]>([]);

  private editor?: Editor;
  private ydoc?: Y.Doc;
  private yjsListener?: (update: Uint8Array, origin: unknown) => void;
  private pendingSync: Uint8Array[] = [];
  private readonly commands = inject(HistoryService);
  private currentNode: MaruNode | null = null;
  private viewReady = false;
  private loadSeq = 0;
  private saveTimer: number | null = null;
  private promoting = false;
  private backlinkSeq = 0;
  private pickerRange: { from: number; to: number } | null = null;
  private pickerTimer: number | null = null;
  private pickerSeq = 0;

  constructor(private readonly vault: VaultService) {
    effect(() => {
      const event = this.vault.remoteDocUpdate();

      if (!event || event.name !== this.nodeId || !this.viewReady) {
        return;
      }

      if (event.kind === 'snapshot') {
        void this.reloadRemote();
        return;
      }

      if (this.ydoc) {
        Y.applyUpdate(this.ydoc, event.update, SYNC_ORIGIN);
      }
    });

    // Metadata can arrive while the document is open. Refresh the header only
    // when the person is not currently editing the title.
    effect(() => {
      this.vault.metaChanged();
      const id = this.nodeId;
      const current = this.currentNode;

      if (!id || !current || !this.viewReady || !this.titleInput) {
        return;
      }

      if (document.activeElement === this.titleInput.nativeElement) {
        return;
      }

      if (this.titleDraft() !== nodeTitle(current)) {
        return;
      }

      void this.vault.readNode(id).then((node) => {
        if (!node || this.nodeId !== id || !this.currentNode) {
          return;
        }

        const title = nodeTitle(node);
        const next = setNodeTitle(this.currentNode, title);
        const refreshed: MaruNode = {
          ...next,
          kind: node.kind,
          status: node.status,
          tags: [...node.tags],
        };

        if (node.deletedAt) {
          refreshed.deletedAt = node.deletedAt;
        } else {
          delete refreshed.deletedAt;
        }

        this.currentNode = refreshed;
        this.titleDraft.set(title);
      });
    });
  }

  ngAfterViewInit(): void {
    this.viewReady = true;

    if (this.nodeId) {
      void this.loadNode(this.nodeId);
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['nodeId']) {
      if (changes['revealBlockId'] && this.editor && this.currentNode) {
        queueMicrotask(() => this.revealBlock(this.revealBlockId));
      }
      return;
    }

    if (!this.viewReady) {
      return;
    }

    void this.applyNodeChange();
  }

  private async applyNodeChange(): Promise<void> {
    if (this.currentNode && this.editor) {
      await this.flush();
    }

    if (this.nodeId) {
      await this.loadNode(this.nodeId);
    } else {
      this.clearNode();
    }
  }

  ngOnDestroy(): void {
    void this.flush();
    this.destroyEditor();
  }

  async flush(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    if (this.currentNode) {
      await this.saveNow();
    }
  }

  toggleBold(): void {
    this.editor?.chain().focus().toggleBold().run();
  }

  toggleItalic(): void {
    this.editor?.chain().focus().toggleItalic().run();
  }

  toggleCode(): void {
    this.editor?.chain().focus().toggleCode().run();
  }

  private currentBlockId(): string | null {
    const editor = this.editor;
    if (!editor) {
      return null;
    }

    const { $from } = editor.state.selection;
    if ($from.depth < 1) {
      return null;
    }

    const block = $from.node($from.depth);
    if (block.type.name !== 'block') {
      return null;
    }

    const id = block.attrs['id'];
    return typeof id === 'string' && id ? id : null;
  }

  /**
   * Promotes the block under the caret into its own node. The write is one
   * transaction: new node first (so the link resolves), then the source, then
   * the `expands` edge.
   */
  async promoteCurrent(): Promise<void> {
    const node = this.currentNode;
    const blockId = this.currentBlockId();

    if (!node || this.promoting) {
      return;
    }

    if (!blockId) {
      this.status.set('先把光标放进一个块');
      return;
    }

    this.promoting = true;
    await this.flush();

    const { source, promoted } = promoteBlock(node, blockId);
    const edge = createEdge({ from: node.id, to: promoted.id, type: 'expands' });
    const oldSource = encodeNodeDoc(node);
    const promotedDoc = encodeNodeDoc(promoted);
    const sourceDoc = encodeNodeDoc(source);

    this.status.set('提升中…');

    const result = await this.vault.apply(
      [
        { op: 'writeNode', node: toNodeFile(promoted) },
        { op: 'writeNode', node: toNodeFile(source) },
        { op: 'addEdge', edge },
      ],
      'block.promote',
    );

    this.promoting = false;

    if (!result) {
      this.status.set('提升失败');
      return;
    }

    await this.vault.writeYjs(promoted.id, promotedDoc.bytes);
    await this.vault.writeYjs(source.id, sourceDoc.bytes);
    await this.vault.publishYjsSnapshot(promoted.id, promotedDoc.bytes);
    await this.vault.publishYjsSnapshot(source.id, sourceDoc.bytes);

    this.commands.record(
      '提升块',
      [
        { op: 'writeYjs', name: source.id, data: oldSource.base64 },
        { op: 'writeNode', node: toNodeFile(node) },
        { op: 'deleteNode', id: promoted.id },
        { op: 'removeEdge', id: edge.id },
      ],
      [
        { op: 'writeYjs', name: promoted.id, data: promotedDoc.base64 },
        { op: 'writeYjs', name: source.id, data: sourceDoc.base64 },
        { op: 'restoreNode', id: promoted.id },
        { op: 'writeNode', node: toNodeFile(source) },
        { op: 'addEdge', edge },
      ],
    );

    this.currentNode = source;
    await this.loadNode(source.id);
    this.status.set('已提升');
  }

  togglePicker(): void {
    if (!this.editor || !this.nodeId) {
      return;
    }

    if (this.pickerOpen()) {
      this.closePicker();
      return;
    }

    const { from, to } = this.editor.state.selection;
    this.openPickerAt({ from, to });
  }

  onPickerInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.pickerQuery.set(value);

    if (this.pickerTimer !== null) {
      window.clearTimeout(this.pickerTimer);
    }

    this.pickerTimer = window.setTimeout(() => {
      this.pickerTimer = null;
      void this.runBlockSearch(value);
    }, 120);
  }

  chooseFirstBlock(): void {
    const first = this.pickerResults()[0];
    if (first) {
      this.insertBlockRef(first);
    }
  }

  insertBlockRef(hit: BlockHit): void {
    const editor = this.editor;
    if (!editor) {
      return;
    }

    const range = this.pickerRange ?? editor.state.selection;
    this.closePicker();
    editor
      .chain()
      .focus()
      .insertContentAt(range, { type: 'blockRef', attrs: { id: hit.blockId } })
      .run();
  }

  closePicker(): void {
    if (this.pickerTimer !== null) {
      window.clearTimeout(this.pickerTimer);
      this.pickerTimer = null;
    }

    this.pickerSeq += 1;
    this.pickerOpen.set(false);
    this.pickerQuery.set('');
    this.pickerResults.set([]);
    this.pickerRange = null;
  }

  /** Escape closes the picker first; Flow only sees it when the picker is shut. */
  onPickerEscape(event: Event): void {
    event.stopPropagation();
    this.closePicker();
  }

  onTitleInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.titleDraft.set(value);

    if (!this.currentNode) {
      return;
    }

    this.currentNode = setNodeTitle(this.currentNode, value);
    this.scheduleSave();
  }

  private onEditorUpdate(editor: Editor): void {
    if (!this.currentNode) {
      return;
    }

    // Typing `((` is the quick way in: drop the two chars and open the picker.
    if (!this.pickerOpen()) {
      this.consumeReferenceTrigger(editor);
    }

    this.status.set('编辑中…');
    this.scheduleSave();
  }

  private consumeReferenceTrigger(editor: Editor): boolean {
    const { $from } = editor.state.selection;

    if (!$from.parent.isTextblock || $from.parentOffset < 2) {
      return false;
    }

    const before = $from.parent.textBetween($from.parentOffset - 2, $from.parentOffset);

    if (before !== '((') {
      return false;
    }

    const from = $from.pos - 2;
    editor.view.dispatch(editor.state.tr.delete(from, $from.pos));
    this.openPickerAt({ from, to: from });
    return true;
  }

  private openPickerAt(range: { from: number; to: number }): void {
    this.pickerRange = range;
    this.pickerQuery.set('');
    this.pickerResults.set([]);
    this.pickerOpen.set(true);
    window.setTimeout(() => this.pickerInput?.nativeElement.focus(), 0);
  }

  private async runBlockSearch(query: string): Promise<void> {
    const trimmed = query.trim();

    if (!trimmed) {
      this.pickerResults.set([]);
      return;
    }

    const seq = ++this.pickerSeq;
    const hits = await this.vault.searchBlocks(trimmed, 12);

    if (seq === this.pickerSeq) {
      this.pickerResults.set(hits);
    }
  }

  /** A snapshot replaced the doc (promotion/undo); rebind from the new `.bin`. */
  private async reloadRemote(): Promise<void> {
    const id = this.nodeId;

    if (!id) {
      return;
    }

    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    // The snapshot already replaced `.bin`; flushing the old doc here would
    // write it straight back over the incoming state.
    this.destroyEditor();

    if (this.nodeId === id) {
      await this.loadNode(id);
    }
  }

  private async loadNode(id: string): Promise<void> {
    const seq = ++this.loadSeq;
    this.status.set('载入中…');

    const node = await this.vault.readNode(id);

    if (!node || this.nodeId !== id || seq !== this.loadSeq) {
      return;
    }

    const bytes = await this.vault.readYjs(id);

    if (this.nodeId !== id || seq !== this.loadSeq) {
      return;
    }

    const doc = new Y.Doc();
    let seeded = !bytes;

    if (bytes) {
      Y.applyUpdate(doc, bytes);
    }

    if (!bytes || isEmptyYDoc(doc)) {
      seedYDoc(doc, node);
      seeded = true;
    }

    this.currentNode = node;
    this.titleDraft.set(nodeTitle(node));
    this.bindEditor(doc);

    // Collaboration fires an update on first render; project once so the JSON
    // copy converges even when the user types nothing.
    this.scheduleSave();

    if (seeded) {
      // New nodes and P0 migrations already publish their seed snapshot from
      // VaultService. Doing it here could overwrite a remote snapshot with a
      // text-less skeleton while a joiner is still catching up.
      void this.saveNow();
    }

    queueMicrotask(() => this.revealBlock(this.revealBlockId));
    this.status.set('已载入');
    void this.loadBacklinks(id);
  }

  private bindEditor(doc: Y.Doc): void {
    this.destroyEditor();
    this.pendingSync = [];
    this.ydoc = doc;
    this.yjsListener = (update, origin) => {
      if (origin !== SYNC_ORIGIN) {
        this.pendingSync.push(update);
      }

      this.scheduleSave();
    };
    doc.on('update', this.yjsListener);
    this.editorHost.nativeElement.innerHTML = '';

    this.editor = new Editor({
      element: this.editorHost.nativeElement,
      extensions: [...createMaruEditorExtensions(), Collaboration.configure({ document: doc })],
      editorProps: {
        attributes: {
          class: 'maru-prosemirror',
          spellcheck: 'false',
        },
      },
      onUpdate: ({ editor }) => this.onEditorUpdate(editor),
    });
  }

  private destroyEditor(): void {
    if (this.ydoc && this.yjsListener) {
      this.ydoc.off('update', this.yjsListener);
    }

    this.editor?.destroy();
    this.editor = undefined;
    this.yjsListener = undefined;
    this.ydoc?.destroy();
    this.ydoc = undefined;
  }

  private async loadBacklinks(id: string): Promise<void> {
    const seq = ++this.backlinkSeq;
    const links = await this.vault.backlinks(id);

    if (seq === this.backlinkSeq && this.nodeId === id) {
      this.backlinks.set(links);
    }
  }

  openBacklink(link: Backlink): void {
    this.openNode.emit(link.nodeId);
  }

  private clearNode(): void {
    this.destroyEditor();
    this.currentNode = null;
    this.titleDraft.set('');
    this.backlinkSeq += 1;
    this.backlinks.set([]);
    this.status.set('未选择节点');
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }

    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveNow();
    }, 600);
  }

  private async saveNow(): Promise<void> {
    const id = this.nodeId;
    const node = this.currentNode;
    const doc = this.ydoc;
    const editor = this.editor;

    if (!id || !node || !doc || !editor) {
      return;
    }

    const json = editor.getJSON() as unknown as TiptapDoc;
    const bytes = Y.encodeStateAsUpdate(doc);

    this.status.set('保存中…');

    const savedDoc = await this.vault.writeYjs(id, bytes);

    if (!savedDoc) {
      this.status.set('保存失败');
      return;
    }

    // Publish only after the matching `.bin` is durable, so a crash can never
    // leave a device with an outbox entry its own text truth never saw.
    if (this.pendingSync.length > 0 && this.ydoc === doc) {
      const update = Y.mergeUpdates(this.pendingSync);
      this.pendingSync = [];
      await this.vault.publishYjsUpdate(id, update);
    }

    const projected = docToNode(node, json, nowIso(), this.titleDraft());

    if (this.nodeId === id) {
      this.currentNode = projected;
    }

    const summary = await this.vault.writeNode(projected);

    if (!summary) {
      this.status.set('保存失败');
      return;
    }

    if (this.nodeId === id) {
      this.status.set('已保存');
    }
  }

  /** Search can land on a block, not just a node: scroll there and wash it. */
  private revealBlock(blockId: string | null): void {
    if (!blockId) {
      return;
    }

    const target = Array.from(
      this.editorHost.nativeElement.querySelectorAll<HTMLElement>('[data-id]'),
    ).find((element) => element.dataset['id'] === blockId);

    if (!target) {
      return;
    }

    target.scrollIntoView({ block: 'center' });
    target.classList.add('maru-block-flash');
    window.setTimeout(() => target.classList.remove('maru-block-flash'), 1400);
  }
}

/** Encodes a node's projected tree as a fresh Y.Doc, for seeding or undo. */
function encodeNodeDoc(node: MaruNode): { bytes: Uint8Array; base64: string } {
  const doc = yDocFromNode(node);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();

  return { bytes, base64: bytesToBase64(bytes) };
}
