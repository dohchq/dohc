import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { ContentType, getItem, XmlElement, type Doc, type RelativePosition } from "yjs";
import { storedValue } from "@dohc/ydoc-projection/body-sequence-yjs";
import type { BodySequenceModules } from "./collaborationExtensions";

/**
 * Places in a live note that survive everyone's changes, for plugins that must find their text
 * again after a peer's change or an undo. A plugin's `apply` passes its new and old states; a
 * view passes its current state twice.
 */
export type CollabPositions = {
  isShownChange(tr: Transaction): boolean;
  doc(state: EditorState, oldState: EditorState): Doc | null;
  anchor(
    state: EditorState,
    oldState: EditorState,
    pos: number,
    assoc: number,
  ): RelativePosition | null;
  position(state: EditorState, oldState: EditorState, anchor: RelativePosition): number | null;
  anchorTopLevelBlock(state: EditorState, oldState: EditorState, blockPos: number): object | null;
  resolveTopLevelBlock(state: EditorState, oldState: EditorState, anchor: object): number | null;
};

function firstLeafStart(doc: ProseMirrorNode, blockPos: number): number {
  let pos = blockPos;
  let node = doc.nodeAt(pos);
  while (node && !node.isTextblock && !node.isAtom && node.firstChild) {
    pos += 1;
    node = node.firstChild;
  }
  return pos;
}

type TopLevelBlock = { leaf: RelativePosition; container: unknown };

export function bodySequencePositions(ydoc: Doc, { editor }: BodySequenceModules): CollabPositions {
  const topLevelContainer = (leaf: RelativePosition) => {
    const item = leaf.item ? getItem(ydoc.store, leaf.item) : null;
    const boundary = item?.content instanceof ContentType ? item.content.type : null;
    const path = boundary instanceof XmlElement ? storedValue(boundary, "path") : undefined;
    return Array.isArray(path) ? path[0] : undefined;
  };
  return {
    isShownChange: editor.isBodySequenceChange,
    doc: () => ydoc,
    anchor: (state, _oldState, pos, assoc) => editor.bodySequenceAnchor(state, pos, assoc),
    position: (state, _oldState, anchor) => editor.bodySequenceAnchorPosition(state, anchor),
    anchorTopLevelBlock: (state, _oldState, blockPos): TopLevelBlock | null => {
      const leaf = editor.bodySequenceBlockAnchor(state, firstLeafStart(state.doc, blockPos));
      return leaf && { leaf, container: topLevelContainer(leaf) };
    },
    resolveTopLevelBlock: (state, _oldState, anchor) => {
      const { leaf: held, container } = anchor as TopLevelBlock;
      if (topLevelContainer(held) !== container) return null;
      const leaf = editor.bodySequenceBlockPosition(state, held);
      if (leaf === null || leaf > state.doc.content.size) return null;
      const $leaf = state.doc.resolve(leaf);
      return $leaf.depth === 0 ? leaf : $leaf.before(1);
    },
  };
}
