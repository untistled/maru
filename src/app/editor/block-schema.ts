// @ts-nocheck — M1 shared TipTap schema; typed model lives in core/.
import { Extension, Node, mergeAttributes } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Placeholder } from '@tiptap/extension-placeholder';
import { StarterKit } from '@tiptap/starter-kit';
import { joinBackward, splitBlock } from '@tiptap/pm/commands';
import { Plugin } from '@tiptap/pm/state';

const MAX_INDENT = 6;

export function newBlockId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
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
    return ({ node }: any) => {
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

      const content = document.createElement('div');
      content.className = 'maru-block-content';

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
  ];
}
