import type { Node as ProseMirrorNode, ResolvedPos } from "@tiptap/pm/model";
import { EditorState, Plugin, Selection, type Command } from "@tiptap/pm/state";
import {
  __pastedCells,
  CellSelection,
  fixTables,
  goToNextCell,
  pointsAtCell,
  TableMap,
} from "@tiptap/pm/tables";
import { StepMap } from "@tiptap/pm/transform";
import type { BodySequenceOptions } from "./bodySequenceEditor.js";

/**
 * Whether a table's rows differ in length or its cells overlap. In format 2 no editor repairs a
 * table on its own, so one that two people change at once can stay uneven, and `prosemirror-tables`
 * commands then throw or act on the wrong cells.
 */
export function isUnevenTable(table: ProseMirrorNode): boolean {
  const { problems } = TableMap.get(table);
  return problems?.some((problem) => problem.type !== "colwidth mismatch") ?? false;
}

function tableDepth($pos: ResolvedPos): number {
  for (let depth = $pos.depth; depth > 0; depth -= 1)
    if ($pos.node(depth).type.spec.tableRole === "table") return depth;
  return 0;
}

export function inUnevenTable($pos: ResolvedPos): boolean {
  const depth = tableDepth($pos);
  return depth > 0 && isUnevenTable($pos.node(depth));
}

/**
 * Evens out the uneven table the selection is in, as `prosemirror-tables` would: each short row
 * gets empty cells, and a cell that overlaps another gives up the columns it overlaps.
 * It is a person's own change, written, shown and undone like any other. When two people do it at
 * once, a row can end up a cell long, and doing it again evens the table out. False outside an
 * uneven table.
 */
export const evenOutTable: Command = (state, dispatch) => {
  const { $head } = state.selection;
  const depth = tableDepth($head);
  if (depth === 0 || !isUnevenTable($head.node(depth))) return false;
  if (!dispatch) return true;
  const alone = EditorState.create({
    doc: state.schema.topNodeType.create(null, $head.node(depth)),
  });
  const into = StepMap.offset($head.before(depth));
  const tr = state.tr;
  for (const step of fixTables(alone)!.steps) tr.step(step.map(into)!);
  dispatch(tr.scrollIntoView());
  return true;
};

/**
 * Keeps a format 2 editor off what `prosemirror-tables` can't do in an uneven table. A cell
 * selection there, whether a person makes it or a change from elsewhere maps one into it,
 * becomes a caret in its head cell, or in its anchor cell when the head is a missing cell: one
 * reads as the table's first row, so the selection would cover the wrong cells. Tab in the
 * table's last cell adds no row. Cells pasted there are not pasted, and `unwritten` is told
 * `unwritable`: `prosemirror-tables` would throw, leaving the paste to the browser, or put them in
 * the wrong rows.
 */
export function unevenTableGuard(unwritten?: BodySequenceOptions["unwritten"]): Plugin {
  return new Plugin({
    appendTransaction(_, __, state) {
      const { selection } = state;
      if (!(selection instanceof CellSelection) || !inUnevenTable(selection.$head)) return null;
      const $cell = pointsAtCell(selection.$headCell) ? selection.$headCell : selection.$anchorCell;
      return state.tr.setSelection(Selection.near(state.doc.resolve($cell.pos + 1)));
    },
    props: {
      handleKeyDown(view, event) {
        if (event.key !== "Tab" || event.shiftKey) return false;
        return inUnevenTable(view.state.selection.$head) && !goToNextCell(1)(view.state);
      },
      handlePaste(view, _, slice) {
        if (!inUnevenTable(view.state.selection.$head) || __pastedCells(slice) === null)
          return false;
        unwritten?.("unwritable");
        return true;
      },
    },
  });
}
