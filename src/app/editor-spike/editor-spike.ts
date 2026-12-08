// @ts-nocheck — M0 TipTap spike; the real block schema will be typed in M1.
import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  ViewEncapsulation,
  signal,
} from '@angular/core';
import { Editor, Extension, Node, mergeAttributes } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Placeholder } from '@tiptap/extension-placeholder';
import { StarterKit } from '@tiptap/starter-kit';
import { joinBackward, splitBlock } from '@tiptap/pm/commands';
import { Plugin } from '@tiptap/pm/state';

const STORAGE_KEY = 'maru-editor-spike';
const MAX_INDENT = 6;

function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function block(text: string, indent = 0, content?: unknown[]): Record<string, unknown> {
  return {
    type: 'block',
    attrs: { id: newId(), indent, collapsed: false },
    content: content ?? (text ? [{ type: 'text', text }] : []),
  };
}

function initialDoc(): Record<string, unknown> {
  return {
    type: 'doc',
    content: [
      block('害怕做得不够好'),
      block('完美主义是一种保护：只要不开始，就不会被评价。', 1),
      block('大学评价体系仍在回响：分数、排名、别人眼里的“好”。', 2),
      block('', 0, [
        { type: 'text', text: '这让我想起 ' },
        { type: 'blockRef', attrs: { id: '01J-REF' } },
        { type: 'text', text: ' 的那句话。' },
      ]),
      block('也许我需要的不是「更好」，而是允许自己开始。'),
      block('先做一个 10 分钟的粗糙版本。', 1),
      block('', 0, [
        { type: 'text', text: '相关节点：' },
        { type: 'nodeLink', attrs: { id: '01J-NODE', title: '完美主义' } },
      ]),
    ],
  };
}

function collectBlockIds(node: any, ids: string[] = []): string[] {
  if (node?.type === 'block') {
    ids.push(node.attrs?.id ?? '');
  }

  if (Array.isArray(node?.content)) {
    for (const child of node.content) {
      collectBlockIds(child, ids);
    }
  }

  return ids;
}

const MaruDocument = Document.extend({
  content: 'block+',
});

const MaruBlock = Node.create({
  name: 'block',
  group: 'block',
  content: 'inline*',
  defining: true,

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-id'),
        renderHTML: (attrs) => ({ 'data-id': attrs.id }),
      },
      indent: {
        default: 0,
        parseHTML: (element) => Number(element.getAttribute('data-indent') ?? 0),
        renderHTML: (attrs) => ({ 'data-indent': attrs.indent }),
      },
      collapsed: {
        default: false,
        parseHTML: (element) => element.getAttribute('data-collapsed') === 'true',
        renderHTML: (attrs) => ({ 'data-collapsed': String(attrs.collapsed) }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'block',
        class: 'spike-block',
      }),
      0,
    ];
  },

  addNodeView() {
    return ({ node }: any) => {
      const dom = document.createElement('div');
      dom.className = 'spike-block';
      dom.dataset.type = 'block';

      const handle = document.createElement('span');
      handle.className = 'spike-handle';
      handle.textContent = '⋮⋮';
      handle.contentEditable = 'false';

      const bullet = document.createElement('span');
      bullet.className = 'spike-bullet';
      bullet.contentEditable = 'false';

      const content = document.createElement('div');
      content.className = 'spike-block-content';

      dom.append(handle, bullet, content);

      const apply = (current: any) => {
        const indent = Number(current.attrs.indent ?? 0);
        dom.dataset.id = current.attrs.id ?? '';
        dom.dataset.indent = String(indent);
        dom.style.setProperty('--indent', String(indent));
      };

      apply(node);

      return {
        dom,
        contentDOM: content,
        update: (updatedNode: any) => {
          if (updatedNode.type.name !== 'block') {
            return false;
          }

          apply(updatedNode);
          return true;
        },
      };
    };
  },

  addKeyboardShortcuts() {
    return {
      Enter: () => splitBlock(this.editor.state, this.editor.view.dispatch, this.editor.view),
      Tab: () => {
        const current = Number(this.editor.getAttributes('block').indent ?? 0);
        return this.editor.commands.updateAttributes('block', {
          indent: Math.min(MAX_INDENT, current + 1),
        });
      },
      'Shift-Tab': () => {
        const current = Number(this.editor.getAttributes('block').indent ?? 0);
        return this.editor.commands.updateAttributes('block', {
          indent: Math.max(0, current - 1),
        });
      },
      Backspace: () => joinBackward(this.editor.state, this.editor.view.dispatch, this.editor.view),
    };
  },
});

const BlockRef = Node.create({
  name: 'blockRef',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-id'),
        renderHTML: (attrs) => ({ 'data-id': attrs.id }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-block-ref]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-block-ref': '',
        class: 'spike-ref',
      }),
      `((${node.attrs.id ?? '?'}))`,
    ];
  },
});

const NodeLink = Node.create({
  name: 'nodeLink',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-id'),
        renderHTML: (attrs) => ({ 'data-id': attrs.id }),
      },
      title: {
        default: 'Node',
        parseHTML: (element) => element.getAttribute('data-title') ?? 'Node',
        renderHTML: (attrs) => ({ 'data-title': attrs.title }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-node-link]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-node-link': '',
        class: 'spike-link',
      }),
      `[[${node.attrs.title ?? node.attrs.id ?? '?'}]]`,
    ];
  },
});

const UniqueBlockIds = Extension.create({
  name: 'uniqueBlockIds',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction: (transactions, _oldState, newState) => {
          if (!transactions.some((transaction) => transaction.docChanged)) {
            return null;
          }

          const seen = new Set<string>();
          let transaction = newState.tr;
          let changed = false;

          newState.doc.descendants((node, pos) => {
            if (node.type.name !== 'block') {
              return;
            }

            const currentId = node.attrs.id as string | null;

            if (currentId && !seen.has(currentId)) {
              seen.add(currentId);
              return;
            }

            let nextId = newId();
            while (seen.has(nextId)) {
              nextId = newId();
            }
            seen.add(nextId);

            transaction = transaction.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              id: nextId,
            });
            changed = true;
          });

          return changed ? transaction : null;
        },
      }),
    ];
  },
});

@Component({
  selector: 'app-editor-spike',
  imports: [],
  templateUrl: './editor-spike.html',
  styleUrl: './editor-spike.scss',
  encapsulation: ViewEncapsulation.None,
})
export class EditorSpike implements AfterViewInit, OnDestroy {
  @ViewChild('editorHost', { static: true })
  private editorHost!: ElementRef<HTMLDivElement>;

  private editor?: Editor;

  readonly status = signal('Ready');
  readonly blockCount = signal(0);
  readonly jsonPreview = signal('Waiting for editor…');

  ngAfterViewInit(): void {
    this.editor = new Editor({
      element: this.editorHost.nativeElement,
      extensions: [
        StarterKit.configure({
          document: false,
          paragraph: false,
          heading: false,
          blockquote: false,
          bulletList: false,
          orderedList: false,
          listItem: false,
          listKeymap: false,
          codeBlock: false,
          horizontalRule: false,
          trailingNode: false,
          link: {
            openOnClick: false,
            autolink: true,
          },
        }),
        MaruDocument,
        MaruBlock,
        BlockRef,
        NodeLink,
        Placeholder.configure({
          placeholder: '写下一个想法…',
          showOnlyWhenEditable: true,
        }),
        UniqueBlockIds,
      ],
      content: initialDoc(),
      editorProps: {
        attributes: {
          class: 'spike-prosemirror',
          spellcheck: 'false',
        },
      },
      onUpdate: ({ editor }) => this.syncDebug(editor),
    });

    this.syncDebug(this.editor);

    if (new URLSearchParams(window.location.search).get('selftest') === '1') {
      this.runSelfTest();
    }
  }

  ngOnDestroy(): void {
    this.editor?.destroy();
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

  insertBlockRef(): void {
    this.editor
      ?.chain()
      .focus()
      .insertContent({ type: 'blockRef', attrs: { id: '01J-REF' } } as any)
      .run();
  }

  insertNodeLink(): void {
    this.editor
      ?.chain()
      .focus()
      .insertContent({
        type: 'nodeLink',
        attrs: { id: '01J-NODE', title: '完美主义' },
      } as any)
      .run();
  }

  save(): void {
    if (!this.editor) {
      return;
    }

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.editor.getJSON()));
      this.status.set('Saved to localStorage');
    } catch {
      this.status.set('Save failed');
    }
  }

  load(): void {
    if (!this.editor) {
      return;
    }

    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        this.status.set('Nothing saved yet');
        return;
      }

      this.editor.commands.setContent(JSON.parse(raw));
      this.status.set('Loaded from localStorage');
      this.syncDebug(this.editor);
    } catch {
      this.status.set('Load failed');
    }
  }

  reset(): void {
    if (!this.editor) {
      return;
    }

    this.editor.commands.setContent(initialDoc());
    this.status.set('Demo content restored');
    this.syncDebug(this.editor);
  }

  copyJson(): void {
    const text = this.jsonPreview();

    if (!navigator.clipboard) {
      this.status.set('Clipboard unavailable');
      return;
    }

    navigator.clipboard.writeText(text).then(
      () => this.status.set('JSON copied'),
      () => this.status.set('Copy failed'),
    );
  }

  runSelfTest(): void {
    const editor = this.editor;
    if (!editor) {
      return;
    }

    const blocks = Array.from({ length: 200 }, (_, index) => ({
      type: 'block',
      attrs: {
        id: `dup-${index % 3}`,
        indent: index % 4,
        collapsed: false,
      },
      content: [{ type: 'text', text: `Block ${index + 1}` }],
    }));

    editor.commands.setContent({ type: 'doc', content: blocks } as any);

    const json = editor.getJSON();
    const ids = collectBlockIds(json);
    const count = json.content?.length ?? 0;
    const unique = new Set(ids).size;
    const serialized = JSON.stringify(json);

    try {
      localStorage.setItem(STORAGE_KEY, serialized);
    } catch {
      /* ignore */
    }

    editor.commands.setContent(JSON.parse(serialized) as any);
    const after = editor.getJSON();
    const afterIds = collectBlockIds(after);
    const roundTrip = JSON.stringify(after) === serialized;
    const ok =
      count === 200 && ids.length === 200 && unique === 200 && afterIds.length === 200 && roundTrip;

    this.status.set(
      `Self-test ${ok ? 'OK' : 'FAIL'} · ${count} blocks · ${unique} unique IDs · round-trip ${
        roundTrip ? 'OK' : 'FAIL'
      }`,
    );
    this.syncDebug(editor);
  }

  private syncDebug(editor: Editor): void {
    this.blockCount.set(editor.state.doc.childCount);
    this.jsonPreview.set(JSON.stringify(editor.getJSON(), null, 2));
  }
}
