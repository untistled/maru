import { Editor } from '@tiptap/core';
import { createMaruEditorExtensions, newBlockId } from './block-schema';

function createEditor(): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: createMaruEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        {
          type: 'block',
          attrs: { id: 'a', indent: 0, collapsed: false },
          content: [{ type: 'text', text: 'A' }],
        },
        {
          type: 'block',
          attrs: { id: 'b', indent: 1, collapsed: false },
          content: [{ type: 'text', text: 'B' }],
        },
        {
          type: 'block',
          attrs: { id: 'c', indent: 2, collapsed: false },
          content: [{ type: 'text', text: 'C' }],
        },
        {
          type: 'block',
          attrs: { id: 'd', indent: 0, collapsed: false },
          content: [{ type: 'text', text: 'D' }],
        },
      ],
    },
  });
}

describe('block schema', () => {
  it('generates ULID block ids so a block can become a node later', () => {
    expect(newBlockId()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('inserts a block reference atom', () => {
    const editor = createEditor();
    const id = `01J${'Z'.repeat(23)}`;

    editor.chain().insertContentAt(1, { type: 'blockRef', attrs: { id } }).run();

    const block = editor.getJSON().content?.[0];
    expect(block?.content?.[0]).toEqual({ type: 'blockRef', attrs: { id } });

    editor.destroy();
  });

  it('hides a collapsed subtree with a decoration and keeps the blocks', () => {
    const editor = createEditor();

    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(0, undefined, {
        ...(editor.state.doc.nodeAt(0)?.attrs ?? {}),
        collapsed: true,
      }),
    );

    expect(editor.view.dom.querySelectorAll('.maru-block').length).toBe(4);
    expect(editor.view.dom.querySelectorAll('.maru-block-collapsed').length).toBe(2);
    expect(editor.getJSON().content?.length).toBe(4);

    editor.destroy();
  });

  it('toggles collapse from the bullet without losing blocks', () => {
    const editor = createEditor();
    const firstBlock = editor.view.dom.querySelector('.maru-block');
    const bullet = firstBlock?.querySelector('.maru-bullet');

    bullet?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

    expect(editor.state.doc.nodeAt(0)?.attrs['collapsed']).toBe(true);
    expect(editor.view.dom.querySelectorAll('.maru-block-collapsed').length).toBe(2);

    bullet?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

    expect(editor.state.doc.nodeAt(0)?.attrs['collapsed']).toBe(false);
    expect(editor.view.dom.querySelectorAll('.maru-block-collapsed').length).toBe(0);

    editor.destroy();
  });

  it('drags a block with its subtree onto another block', () => {
    const editor = createEditor();
    const blocks = Array.from(editor.view.dom.querySelectorAll<HTMLElement>('.maru-block'));
    const handle = blocks[1]?.querySelector('.maru-handle');
    const target = blocks[3];

    const elementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => target;

    const pointer = (type: string): MouseEvent =>
      new MouseEvent(type, { bubbles: true, clientX: 10, clientY: 10 });

    handle?.dispatchEvent(pointer('pointerdown'));
    document.dispatchEvent(pointer('pointermove'));
    document.dispatchEvent(pointer('pointerup'));

    document.elementFromPoint = elementFromPoint;

    const ids = Array.from({ length: editor.state.doc.childCount }, (_, index) => {
      return editor.state.doc.child(index).attrs['id'];
    });

    expect(ids).toEqual(['a', 'd', 'b', 'c']);
    expect(editor.state.doc.child(2).attrs['indent']).toBe(0);
    expect(editor.state.doc.child(3).attrs['indent']).toBe(1);
    expect(editor.getJSON().content?.length).toBe(4);

    editor.destroy();
  });
});
