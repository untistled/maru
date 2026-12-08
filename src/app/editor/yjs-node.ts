import { getSchema } from '@tiptap/core';
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from 'y-prosemirror';
import * as Y from 'yjs';
import type { MaruNode } from '../core/types';
import { createMaruEditorExtensions } from './block-schema';
import { nodeToDoc, type TiptapDoc } from './node-doc';

export const YJS_FIELD = 'default';

let cachedSchema: ReturnType<typeof getSchema> | null = null;

export function maruSchema(): ReturnType<typeof getSchema> {
  cachedSchema ??= getSchema(createMaruEditorExtensions());
  return cachedSchema;
}

export function yDocFromNode(node: MaruNode): Y.Doc {
  return prosemirrorJSONToYDoc(maruSchema(), nodeToDoc(node) as never, YJS_FIELD);
}

export function isEmptyYDoc(doc: Y.Doc): boolean {
  return doc.getXmlFragment(YJS_FIELD).length === 0;
}

export function yDocToDoc(doc: Y.Doc): TiptapDoc {
  return yDocToProsemirrorJSON(doc, YJS_FIELD) as TiptapDoc;
}

/** Fills an empty document from the node's projected block tree. */
export function seedYDoc(doc: Y.Doc, node: MaruNode): void {
  const seeded = yDocFromNode(node);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(seeded));
  seeded.destroy();
}
