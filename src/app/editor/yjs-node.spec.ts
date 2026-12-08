import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import { appendBlock, createNode } from '../core/block-tree';
import { createMaruEditorExtensions } from './block-schema';
import { isEmptyYDoc, seedYDoc, yDocFromNode, yDocToDoc } from './yjs-node';

const AT = '2026-01-01T00:00:00.000Z';

function sample() {
  let node = createNode({ title: 'T', id: 'n1', at: AT });
  node = appendBlock(node, 'n1', '一', AT, 'b1');
  node = appendBlock(node, 'b1', '一·一', AT, 'b2');
  return node;
}

describe('yjs node docs', () => {
  it('converts a node to a Y.Doc and projects it back', () => {
    const doc = yDocFromNode(sample());
    const blocks = yDocToDoc(doc).content ?? [];

    expect(isEmptyYDoc(doc)).toBe(false);
    expect(blocks.map((block) => block.attrs?.['id'])).toEqual(['b1', 'b2']);
    expect(blocks.map((block) => block.attrs?.['indent'])).toEqual([0, 1]);

    doc.destroy();
  });

  it('seeds an empty document only', () => {
    const doc = new Y.Doc();
    seedYDoc(doc, sample());

    expect(isEmptyYDoc(doc)).toBe(false);
    expect((yDocToDoc(doc).content ?? []).length).toBe(2);

    doc.destroy();
  });

  it('binds an editor to the Y.Doc and projects edits back through a new doc', () => {
    const doc = yDocFromNode(sample());
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: [...createMaruEditorExtensions(), Collaboration.configure({ document: doc })],
    });

    expect((editor.getJSON().content ?? []).map((block) => block.attrs?.['id'])).toEqual([
      'b1',
      'b2',
    ]);

    editor.commands.insertContentAt(1, { type: 'text', text: 'X' });

    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));

    const second = new Editor({
      element: document.createElement('div'),
      extensions: [...createMaruEditorExtensions(), Collaboration.configure({ document: copy })],
    });

    expect(second.getText()).toContain('X');

    second.destroy();
    editor.destroy();
    copy.destroy();
    doc.destroy();
  });
});
