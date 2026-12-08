import { getSchema } from '@tiptap/core';
import { prosemirrorToYXmlFragment, yDocToProsemirrorJSON } from 'y-prosemirror';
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

/**
 * Two devices that seed the same node from JSON must produce the same Yjs
 * structs, otherwise merging their first edits duplicates the whole document.
 * We seed with a client id derived from the node id, then restore the random
 * client id so later editing remains unique per device.
 */
export function seedClientId(nodeId: string): number {
  let hash = 0x811c9dc5;

  for (let index = 0; index < nodeId.length; index += 1) {
    hash ^= nodeId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash >>> 0 || 1;
}

export function yDocFromNode(node: MaruNode): Y.Doc {
  const doc = new Y.Doc();
  const editingClientId = doc.clientID;
  const root = maruSchema().nodeFromJSON(nodeToDoc(node) as never);

  doc.clientID = seedClientId(node.id);
  prosemirrorToYXmlFragment(root, doc.getXmlFragment(YJS_FIELD));
  doc.clientID = editingClientId;

  return doc;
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
