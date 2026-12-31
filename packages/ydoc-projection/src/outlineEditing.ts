import {
  NodeRange,
  Slice,
  type Attrs,
  type Node as ProseMirrorNode,
  type NodeType,
} from "@tiptap/pm/model";
import { liftListItem, sinkListItem } from "@tiptap/pm/schema-list";
import { TextSelection, type Command, type EditorState, type Transaction } from "@tiptap/pm/state";
import { canJoin } from "@tiptap/pm/transform";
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

// A normal split at the start of a checked task can leave the check on a blank
// line. Insert a sibling instead so the text, children and check stay together.
export const insertBeforeCheckedTask: Command = (state, dispatch) => {
  const { empty, $from } = state.selection;
  const item = $from.depth >= 2 ? $from.node(-1) : null;
  if (
    !empty ||
    $from.parentOffset !== 0 ||
    item?.type.name !== "taskItem" ||
    !item.attrs.checked ||
    $from.index(-1) !== 0 ||
    ($from.parent.content.size === 0 && item.childCount === 1)
  )
    return false;

  const blank = item.type.createAndFill();
  if (!blank) return false;
  if (dispatch) {
    const tr = state.tr.insert($from.before(-1), blank);
    if (state.storedMarks) tr.setStoredMarks(state.storedMarks);
    // The diff ends before the original task. Undo should follow its text.
    tr.setMeta(RESTORE_MOVE_SELECTION, true);
    dispatch(tr.scrollIntoView());
  }
  return true;
};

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

/**
 * Changes the whole nested list holding the selection to `listType`, under the same parent item,
 * in `tr` when given. Null when the selection is not in one nested list of another kind; false
 * when an item cannot hold its content as `itemType`.
 */
export function changeChildList(
  state: EditorState,
  listType: NodeType,
  itemType: NodeType,
  attrs: Attrs | null,
  tr?: Transaction,
): boolean | null {
  const { selection } = state;
  const { $from } = selection;
  let depth = $from.depth;
  while (depth > 0 && !listTypes.has($from.node(depth).type.name)) depth--;
  if (depth < 2 || !["listItem", "taskItem"].includes($from.node(depth - 1).type.name)) return null;
  const list = $from.node(depth);
  const pos = $from.before(depth);
  const range = $from.blockRange(selection.$to);
  if (
    list.type === listType ||
    !range ||
    range.depth > depth + 1 ||
    selection.to >= pos + list.nodeSize
  )
    return null;
  const items: ProseMirrorNode[] = [];
  for (let i = 0; i < list.childCount; i++) {
    const item = list.child(i);
    if (item.type !== itemType && !itemType.validContent(item.content)) return false;
    items.push(item.type === itemType ? item : itemType.create(null, item.content, item.marks));
  }
  const changed = listType.create(attrs, items, list.marks);
  if (!listType.validContent(changed.content)) return false;
  if (!tr) return true;
  tr.replaceWith(pos, pos + list.nodeSize, changed);
  tr.setSelection(selection.getBookmark().resolve(tr.doc));
  // Join a neighbor of the same kind; each join moves the selection, so find the edge again.
  const style = (type: unknown) => (type && type !== "1" ? type : null);
  for (const after of [false, true]) {
    const $edge = tr.selection.$from;
    const edge = after ? $edge.after(depth) : $edge.before(depth);
    const { nodeBefore, nodeAfter } = tr.doc.resolve(edge);
    if (
      nodeBefore?.type === listType &&
      nodeAfter?.type === listType &&
      style(nodeBefore.attrs.type) === style(nodeAfter.attrs.type) &&
      canJoin(tr.doc, edge)
    )
      tr.join(edge);
  }
  if (state.storedMarks) tr.setStoredMarks(state.storedMarks);
  return true;
}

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
