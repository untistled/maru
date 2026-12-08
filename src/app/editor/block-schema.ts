// @ts-nocheck — M1 shared TipTap schema; typed model lives in core/.
import { Editor, Extension, Node, mergeAttributes } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Placeholder } from '@tiptap/extension-placeholder';
import { StarterKit } from '@tiptap/starter-kit';
import { joinBackward, splitBlock } from '@tiptap/pm/commands';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { newUlid } from '../core/ids';
import { hiddenByCollapse, moveOutline, type DropPosition } from './outline';

const MAX_INDENT = 6;

export function newBlockId(): string {
  // Block ids share the node namespace: promoting a block makes its id the
  // node id, and the Rust side only accepts ULIDs.
  return newUlid();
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
        class: 'maru-block',
      }),
      0,
    ];
  },

  addNodeView() {
    return ({ node, getPos, editor }: any) => {
      const dom = document.createElement('div');
      dom.className = 'maru-block';
      dom.dataset.type = 'block';

      const handle = document.createElement('span');
      handle.className = 'maru-handle';
      handle.textContent = '⋮⋮';
      handle.contentEditable = 'false';

      const bullet = document.createElement('span');
      bullet.className = 'maru-bullet';
      bullet.contentEditable = 'false';
      bullet.setAttribute('role', 'button');
      bullet.setAttribute('aria-label', '折叠或展开');

      const content = document.createElement('div');
      content.className = 'maru-block-content';

      dom.append(handle, bullet, content);

      const apply = (current: any) => {
        const indent = Number(current.attrs.indent ?? 0);
        dom.dataset.id = current.attrs.id ?? '';
        dom.dataset.indent = String(indent);
        dom.dataset.collapsed = String(Boolean(current.attrs.collapsed));
        dom.style.setProperty('--indent', String(indent));
      };

      bullet.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();

        const pos = typeof getPos === 'function' ? getPos() : undefined;
        if (typeof pos !== 'number') {
          return;
        }

        const current = editor.state.doc.nodeAt(pos);
        if (!current) {
          return;
        }

        const collapsed = Boolean(current.attrs.collapsed);
        const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
          ...current.attrs,
          collapsed: !collapsed,
        });

        // Collapsing moves the caret out of the subtree that is about to hide.
        if (!collapsed) {
          tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
        }

        editor.view.dispatch(tr);
        editor.view.focus();
      });

      handle.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();

        const pos = typeof getPos === 'function' ? getPos() : undefined;
        if (typeof pos !== 'number') {
          return;
        }

        const current = editor.state.doc.nodeAt(pos);
        const blockId = current?.attrs.id;

        if (typeof blockId === 'string' && blockId) {
          startBlockDrag(editor, blockId);
        }
      });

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
      'Mod-.': () => {
        const { state, view } = this.editor;
        const { $from } = state.selection;

        if ($from.depth < 1) {
          return false;
        }

        const pos = $from.before($from.depth);
        const node = state.doc.nodeAt(pos);

        if (!node || node.type.name !== 'block') {
          return false;
        }

        view.dispatch(
          state.tr.setNodeMarkup(pos, undefined, {
            ...node.attrs,
            collapsed: !node.attrs.collapsed,
          }),
        );

        return true;
      },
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
        class: 'maru-ref',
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
        class: 'maru-link',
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

            let nextId = newBlockId();
            while (seen.has(nextId)) {
              nextId = newBlockId();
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

const CollapsedBlocks = Extension.create({
  name: 'collapsedBlocks',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          decorations(state) {
            const blocks: { indent: number; collapsed: boolean }[] = [];
            const positions: { from: number; to: number }[] = [];

            state.doc.forEach((node, offset) => {
              if (node.type.name !== 'block') {
                return;
              }

              blocks.push({
                indent: Number(node.attrs.indent ?? 0),
                collapsed: Boolean(node.attrs.collapsed),
              });
              positions.push({ from: offset, to: offset + node.nodeSize });
            });

            const decorations: Decoration[] = [];

            hiddenByCollapse(blocks).forEach((isHidden, index) => {
              const position = positions[index];

              if (isHidden && position) {
                decorations.push(
                  Decoration.node(position.from, position.to, {
                    class: 'maru-block-collapsed',
                  }),
                );
              }
            });

            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});

interface OutlineEntry {
  id: string;
  indent: number;
}

function readOutline(editor: Editor): OutlineEntry[] {
  const blocks: OutlineEntry[] = [];

  editor.state.doc.forEach((node) => {
    const id = node.attrs.id;

    if (node.type.name === 'block' && typeof id === 'string' && id) {
      blocks.push({ id, indent: Number(node.attrs.indent ?? 0) });
    }
  });

  return blocks;
}

function clearDropHints(): void {
  document
    .querySelectorAll('.maru-drop-before, .maru-drop-after, .maru-drop-inside')
    .forEach((element) => {
      element.classList.remove('maru-drop-before', 'maru-drop-after', 'maru-drop-inside');
    });
}

function dropPositionAt(event: PointerEvent, block: HTMLElement): DropPosition {
  const rect = block.getBoundingClientRect();

  // Dragging to the right of a block nests into it; otherwise split above/below.
  if (event.clientX > rect.left + 56) {
    return 'inside';
  }

  return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
}

function startBlockDrag(editor: Editor, id: string): void {
  let target: HTMLElement | null = null;
  let position: DropPosition | null = null;
  let finished = false;

  const previousUserSelect = document.body.style.userSelect;
  document.body.style.userSelect = 'none';
  document.body.classList.add('maru-dragging');

  function cleanup(): void {
    if (finished) {
      return;
    }

    finished = true;
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', onCancel);
    document.body.style.userSelect = previousUserSelect;
    document.body.classList.remove('maru-dragging');
    clearDropHints();
  }

  function onMove(event: PointerEvent): void {
    const element = document.elementFromPoint(event.clientX, event.clientY);
    const block =
      element instanceof HTMLElement ? element.closest<HTMLElement>('.maru-block') : null;
    const nextTarget = block && block.dataset['id'] !== id ? block : null;
    const nextPosition = block ? dropPositionAt(event, block) : null;

    if (nextTarget === target && nextPosition === position) {
      return;
    }

    clearDropHints();
    target = nextTarget;
    position = nextPosition;

    if (target && position) {
      target.classList.add(`maru-drop-${position}`);
    }
  }

  function onUp(): void {
    const targetId = target?.dataset['id'] ?? null;
    const drop = position;
    cleanup();

    if (!targetId || !drop) {
      return;
    }

    const move = moveOutline(readOutline(editor), id, targetId, drop);
    if (!move) {
      return;
    }

    const content = (editor.getJSON().content ?? []) as any[];
    const byId = new Map(content.map((node) => [node.attrs?.id, node]));
    const next = move.order.flatMap((item) => {
      const node = byId.get(item.id);
      if (!node) {
        return [];
      }

      const indent = move.indents.get(item.id) ?? item.indent;
      return [{ ...node, attrs: { ...node.attrs, indent } }];
    });

    if (next.length === content.length) {
      editor.commands.setContent({ type: 'doc', content: next });
    }
  }

  function onCancel(): void {
    cleanup();
  }

  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
  document.addEventListener('pointercancel', onCancel);
}

export function createMaruEditorExtensions() {
  return [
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
      undoRedo: false,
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
    CollapsedBlocks,
  ];
}
