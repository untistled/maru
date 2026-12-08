import {
  AfterViewInit,
  Component,
  ElementRef,
  Input,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ViewChild,
  signal,
} from '@angular/core';
import { Editor } from '@tiptap/core';
import { nodeTitle, setNodeTitle } from '../core/block-tree';
import { nowIso } from '../core/ids';
import type { MaruNode } from '../core/types';
import { VaultService } from '../services/vault.service';
import { createMaruEditorExtensions } from './block-schema';
import { docToNode, nodeToDoc, type TiptapDoc } from './node-doc';

@Component({
  selector: 'app-document-editor',
  imports: [],
  templateUrl: './document-editor.html',
  styleUrl: './document-editor.scss',
})
export class DocumentEditor implements AfterViewInit, OnChanges, OnDestroy {
  @Input() nodeId: string | null = null;
  @Input() revealBlockId: string | null = null;

  @ViewChild('editorHost', { static: true })
  private editorHost!: ElementRef<HTMLDivElement>;

  readonly status = signal('未选择节点');
  readonly titleDraft = signal('');

  private editor?: Editor;
  private currentNode: MaruNode | null = null;
  private suppressUpdate = false;
  private saveTimer: number | null = null;

  constructor(private readonly vault: VaultService) {}

  ngAfterViewInit(): void {
    this.editor = new Editor({
      element: this.editorHost.nativeElement,
      extensions: createMaruEditorExtensions(),
      content: {
        type: 'doc',
        content: [
          {
            type: 'block',
            attrs: { id: null, indent: 0, collapsed: false },
            content: [],
          },
        ],
      },
      editorProps: {
        attributes: {
          class: 'maru-prosemirror',
          spellcheck: 'false',
        },
      },
      onUpdate: ({ editor }) => this.onEditorUpdate(editor),
    });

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

    if (!this.editor) {
      return;
    }

    if (this.currentNode && changes['nodeId'].previousValue) {
      void this.saveNow();
    }

    if (this.nodeId) {
      void this.loadNode(this.nodeId);
    } else {
      this.clearNode();
    }
  }

  ngOnDestroy(): void {
    void this.flush();
    this.editor?.destroy();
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
    if (this.suppressUpdate || !this.currentNode) {
      return;
    }

    this.currentNode = docToNode(
      this.currentNode,
      editor.getJSON() as unknown as TiptapDoc,
      nowIso(),
      this.titleDraft(),
    );
    this.status.set('编辑中…');
    this.scheduleSave();
  }

  private async loadNode(id: string): Promise<void> {
    this.status.set('载入中…');
    const node = await this.vault.readNode(id);

    if (!node || this.nodeId !== id) {
      return;
    }

    this.currentNode = node;
    this.titleDraft.set(nodeTitle(node));
    this.suppressUpdate = true;
    this.editor?.commands.setContent(nodeToDoc(node) as never);
    queueMicrotask(() => {
      this.suppressUpdate = false;
      this.revealBlock(this.revealBlockId);
    });
    this.status.set('已载入');
  }

  private clearNode(): void {
    this.currentNode = null;
    this.titleDraft.set('');
    this.status.set('未选择节点');
    this.suppressUpdate = true;
    this.editor?.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'block',
          attrs: { id: null, indent: 0, collapsed: false },
          content: [],
        },
      ],
    } as never);
    queueMicrotask(() => {
      this.suppressUpdate = false;
    });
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
    const node = this.currentNode;
    if (!node) {
      return;
    }

    this.status.set('保存中…');
    const summary = await this.vault.writeNode(node);

    if (!summary) {
      this.status.set('保存失败');
      return;
    }

    this.status.set('已保存');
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
