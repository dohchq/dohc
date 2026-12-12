import { NodeRange, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { liftListItem, sinkListItem } from "@tiptap/pm/schema-list";
import { TextSelection, type Command, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorProps } from "@tiptap/pm/view";
import { RESTORE_MOVE_SELECTION } from "./bodySequenceEditor.js";
import { parseRichdocMarkdown } from "./import-export.js";

export type OutlineAction = "moveUp" | "moveDown" | "toggleDone" | "indent" | "outdent";

const listTypes = new Set(["bulletList", "orderedList", "taskList"]);
const prose = (node: ProseMirrorNode) =>
  node.type.name === "paragraph" || node.type.name === "heading";

function siblings({ selection }: EditorState): NodeRange | null {
  if (!(selection instanceof TextSelection)) return null;
  const { $from, $to } = selection;
  if ($from.depth !== $to.depth || !prose($from.parent) || !prose($to.parent)) return null;
  // Each level between the page and the paragraph must be a list and its item.
  for (let level = $from.depth; level > 1; level -= 2) {
    if (level < 3 || !listTypes.has($from.node(level - 2).type.name)) return null;
  }
  const depth = Math.max(0, $from.depth - 2);
  if ($from.start(depth) !== $to.start(depth)) return null;
  const range = new NodeRange($from, $to, depth);
  if (!depth) {
    for (let i = range.startIndex + 1; i < range.endIndex - 1; i++) {
      if (!prose(range.parent.child(i))) return null;
    }
  }
  return range;
}

function taskState({ parent, startIndex, endIndex }: NodeRange) {
  if (parent.type.name !== "taskList") return null;
  for (let i = startIndex; i < endIndex; i++) {
    if (!parent.child(i).attrs.checked) return false;
  }
  return true;
}

export function outlineState(state: EditorState) {
  const range = siblings(state);
  if (!range) return null;
  const { parent, startIndex, endIndex, depth } = range;
  return {
    moveUp: startIndex > 0,
    moveDown: endIndex < parent.childCount,
    list: depth ? parent.type.name : null,
    checked: taskState(range),
  };
}

export const editOutline =
  (action: OutlineAction): Command =>
  (state, dispatch) => {
    const range = siblings(state);
    if (!range) return false;
    const { parent, startIndex, endIndex, start, end, depth } = range;
    const apply =
      dispatch &&
      ((tr: Transaction) => {
        if (state.storedMarks) tr.setStoredMarks(state.storedMarks);
        dispatch(tr.scrollIntoView());
      });
    if (action === "indent" || action === "outdent") {
      if (!depth) return false;
      const command = action === "indent" ? sinkListItem : liftListItem;
      return command(parent.child(startIndex).type)(state, apply);
    }
    if (action === "toggleDone") {
      const checked = taskState(range);
      if (checked == null) return false;
      if (apply) {
        const tr = state.tr;
        let pos = start;
        for (let i = startIndex; i < endIndex; i++) {
          const item = parent.child(i);
          if (item.attrs.checked === checked) tr.setNodeAttribute(pos, "checked", !checked);
          pos += item.nodeSize;
        }
        apply(tr);
      }
      return true;
    }
    const up = action === "moveUp";
    const neighbor = parent.maybeChild(up ? startIndex - 1 : endIndex);
    if (!neighbor) return false;
    if (apply) {
      const delta = up ? -neighbor.nodeSize : neighbor.nodeSize;
      const { anchor, head } = state.selection;
      // The stationary sibling keeps its Yjs items, including concurrent edits.
      const moved = state.doc.slice(start, end).content;
      const tr = state.tr.delete(start, end).insert(start + delta, moved);
      tr.setSelection(TextSelection.create(tr.doc, anchor + delta, head + delta));
      tr.setMeta(RESTORE_MOVE_SELECTION, true);
      apply(tr);
    }
    return true;
  };

type ClipboardParser = NonNullable<EditorProps["clipboardTextParser"]>;

// ProseMirror accepts null to use its default parser, but its type omits null.
export const parseMarkdownListClipboard = ((text, context, plainText, view) => {
  if (
    plainText ||
    !text.includes("\n") ||
    context.parentOffset !== 0 ||
    context.parent.type.name !== "paragraph" ||
    !/^\s*(?:[-+*]|\d+[.)])\s/.test(text)
  )
    return null;
  try {
    const doc = parseRichdocMarkdown(text);
    if (!doc.content?.length || !doc.content.every((node) => listTypes.has(node.type ?? "")))
      return null;
    return new Slice(view.state.schema.nodeFromJSON(doc).content, 0, 0);
  } catch {
    return null;
  }
}) as ClipboardParser;
