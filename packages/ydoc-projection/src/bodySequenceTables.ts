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

export function inUnevenTable($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1)
    if ($pos.node(depth).type.spec.tableRole === "table") return isUnevenTable($pos.node(depth));
  return false;
}

/**
 * Evens out the uneven table at `pos`, as `prosemirror-tables` would, and leaves the tables inside
 * it as they are: each short row gets empty cells, and a cell that overlaps another gives up the
 * columns it overlaps. One such repair can leave rows short where cells overlapped, so it repairs
 * the table again until it is even, or until a repair changes nothing. It is a person's own
 * change, written, shown and undone like any other. When two people do it at once, a row can end
 * up a cell long, and doing it again evens the table out. False when no uneven table starts at
 * `pos`.
 */
export function evenOutTable(pos: number): Command {
  return (state, dispatch) => {
    const table = state.doc.nodeAt(pos);
    if (table?.type.spec.tableRole !== "table" || !isUnevenTable(table)) return false;
    if (!dispatch) return true;
    const holding = (node: ProseMirrorNode) =>
      EditorState.create({ doc: state.schema.topNodeType.create(null, node) });
    const tr = state.tr;
    let now: ProseMirrorNode | null = table;
    while (now?.type === table.type && isUnevenTable(now)) {
      const rowsAsTheyAre = now.type.create(now.attrs, now.content, now.marks);
      const fixed = fixTables(holding(now), holding(rowsAsTheyAre));
      if (!fixed?.docChanged) break;
      for (const step of fixed.steps) tr.step(step.map(StepMap.offset(pos))!);
      now = fixed.doc.firstChild;
    }
    dispatch(tr.scrollIntoView());
    return true;
  };
}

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
