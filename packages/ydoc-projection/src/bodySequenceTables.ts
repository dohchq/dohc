import type { Node as ProseMirrorNode, ResolvedPos } from "@tiptap/pm/model";
import { Plugin, Selection, type Command } from "@tiptap/pm/state";
import {
  __pastedCells,
  CellSelection,
  goToNextCell,
  pointsAtCell,
  TableMap,
  tableNodeTypes,
} from "@tiptap/pm/tables";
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
 * Evens out the uneven table at `pos` and leaves the tables inside it as they are. Each cell takes
 * the next free place in its row and gives up the columns and rows where it would overlap another
 * cell or run past the table, then each row gets an empty cell for each run of places left free,
 * so the table is never wider than its widest row was. It is a person's own change, written, shown and
 * undone like any other. When two people do it at once, a row can end up a cell long, and doing it
 * again evens the table out. False when no uneven table starts at `pos`.
 */
export function evenOutTable(pos: number): Command {
  return (state, dispatch) => {
    const table = state.doc.nodeAt(pos);
    if (table?.type.spec.tableRole !== "table" || !isUnevenTable(table)) return false;
    if (!dispatch) return true;
    const tr = state.tr;
    const taken = Array.from({ length: table.childCount }, () => new Set<number>());
    const free = (rows: number, from: number, at: number) =>
      taken.slice(from, from + rows).every((row) => !row.has(at));
    let width = 0;
    table.forEach((row, rowOffset, rowIndex) =>
      row.forEach((cell, cellOffset) => {
        let at = 0;
        while (taken[rowIndex]!.has(at)) at += 1;
        let rowspan = 1;
        while (rowspan < cell.attrs.rowspan && taken[rowIndex + rowspan]?.has(at) === false)
          rowspan += 1;
        let colspan = 1;
        while (colspan < cell.attrs.colspan && free(rowspan, rowIndex, at + colspan)) colspan += 1;
        for (let r = rowIndex; r < rowIndex + rowspan; r += 1)
          for (let c = at; c < at + colspan; c += 1) taken[r]!.add(c);
        width = Math.max(width, at + colspan);
        if (rowspan === cell.attrs.rowspan && colspan === cell.attrs.colspan) return;
        const colwidth = (cell.attrs.colwidth as number[] | null)?.slice(0, colspan) ?? null;
        tr.setNodeMarkup(pos + rowOffset + cellOffset + 2, null, {
          ...cell.attrs,
          colspan,
          rowspan,
          colwidth,
        });
      }),
    );
    table.forEach((row, rowOffset, rowIndex) => {
      const role = row.firstChild?.type.spec.tableRole === "header_cell" ? "header_cell" : "cell";
      const cells: ProseMirrorNode[] = [];
      for (let at = 0; at < width; at += 1) {
        if (taken[rowIndex]!.has(at)) continue;
        let colspan = 1;
        while (at + colspan < width && !taken[rowIndex]!.has(at + colspan)) colspan += 1;
        cells.push(tableNodeTypes(state.schema)[role].createAndFill({ colspan })!);
        at += colspan - 1;
      }
      if (cells.length) tr.insert(tr.mapping.map(pos + rowOffset + row.nodeSize), cells);
    });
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
