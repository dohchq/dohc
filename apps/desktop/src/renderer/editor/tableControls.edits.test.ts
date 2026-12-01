import { describe, expect, it, vi } from "vitest";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Command, type Plugin } from "@tiptap/pm/state";
import {
  addColumnAfter,
  addRowAfter,
  deleteColumn,
  deleteRow,
  tableEditing,
} from "@tiptap/pm/tables";
import { Decoration, type DecorationSet } from "@tiptap/pm/view";
import { makeTableControlsPlugin } from "./tableControls";
import { doc, paragraph, randomEdit, schema, seededRandom } from "./testDocs";

function table(rows: number, cols: number, label = ""): PMNode {
  return schema.node(
    "table",
    null,
    Array.from({ length: rows }, (_, row) =>
      schema.node(
        "tableRow",
        null,
        Array.from({ length: cols }, (_, col) =>
          schema.node(row === 0 ? "tableHeader" : "tableCell", null, [
            paragraph(`${label}${row}${col}`),
          ]),
        ),
      ),
    ),
  );
}

function shown(state: EditorState, plugin: Plugin) {
  return (plugin.getState(state) as { decorations: DecorationSet }).decorations
    .find()
    .map(({ from, to, spec }) => ({ from, to, key: String(spec.key ?? "table") }))
    .sort((a, b) => a.from - b.from || a.to - b.to || a.key.localeCompare(b.key));
}

function expected(document: PMNode, selection?: EditorState["selection"]) {
  const plugin = makeTableControlsPlugin();
  return shown(EditorState.create({ doc: document, selection, plugins: [plugin] }), plugin);
}

function cellPositions(document: PMNode): number[] {
  const positions: number[] = [];
  document.descendants((node, pos) => {
    if (node.type.spec.tableRole === "cell" || node.type.spec.tableRole === "header_cell")
      positions.push(pos);
  });
  return positions;
}

describe("makeTableControlsPlugin — edits", () => {
  it("matches a full rebuild after every edit", () => {
    const random = seededRandom(2260);
    const plugin = makeTableControlsPlugin();
    let state = EditorState.create({
      doc: doc(
        paragraph("lead"),
        table(2, 2, "a"),
        paragraph("between"),
        table(3, 2, "b"),
        paragraph("after"),
      ),
      // As in the editor, a table an edit leaves uneven is fixed after it.
      plugins: [plugin, tableEditing()],
    });
    const commands: Command[] = [addRowAfter, addColumnAfter, deleteRow, deleteColumn];
    for (let step = 0; step < 400; step += 1) {
      const cells = cellPositions(state.doc);
      if (cells.length && random() < 0.2) {
        const cell = cells[Math.floor(random() * cells.length)]!;
        const inCell = state.apply(
          state.tr.setSelection(TextSelection.near(state.doc.resolve(cell + 1))),
        );
        const command = commands[Math.floor(random() * commands.length)]!;
        command(inCell, (tr) => {
          state = inCell.apply(tr);
        });
      } else {
        state = state.apply(randomEdit(state, random, ["a", " ", "\n", "|"]));
      }
      expect(shown(state, plugin), `step ${step}`).toEqual(expected(state.doc, state.selection));
    }
  });

  it("mounts controls only for the active table in a note with 1,000 tables", () => {
    const plugin = makeTableControlsPlugin();
    let state = EditorState.create({
      doc: doc(paragraph("lead"), ...Array.from({ length: 1000 }, () => table(2, 2))),
      plugins: [plugin],
    });
    // Caret starts in the lead paragraph, so no table controls are mounted yet
    // (number-column alignment decorations stay in place across all tables).
    const controlsOnly = (s: EditorState) =>
      (plugin.getState(s) as { decorations: DecorationSet }).decorations
        .find()
        .filter((decoration) => decoration.spec.tableControl === true);
    expect(controlsOnly(state)).toEqual([]);

    const cells = cellPositions(state.doc);
    const cell = cells[2000]!;
    const widget = vi.spyOn(Decoration, "widget");
    const node = vi.spyOn(Decoration, "node");
    try {
      // Typing in the lead paragraph creates zero table control decorations.
      state = state.apply(state.tr.insertText("x", 2));
      expect(widget).not.toHaveBeenCalled();
      expect(node).not.toHaveBeenCalled();

      // Moving the caret into one table and editing mounts only that table's controls.
      const shiftedCell = cell + 1;
      state = state.apply(
        state.tr.setSelection(TextSelection.near(state.doc.resolve(shiftedCell + 1))),
      );
      widget.mockClear();
      node.mockClear();
      state = state.apply(state.tr.insertText("x", shiftedCell + 2));
      // One table: two column grips, the menu, two append buttons, and a
      // grip and a resize handle for each of its two rows.
      expect(widget).toHaveBeenCalledTimes(9);
      expect(node).toHaveBeenCalledTimes(1);
    } finally {
      widget.mockRestore();
      node.mockRestore();
    }
    expect(shown(state, plugin)).toEqual(expected(state.doc, state.selection));
  });

  it("draws only the table menu on a table whose rows differ in length, and every control once they match", () => {
    const even = table(2, 2);
    const short = even.child(1);
    const uneven = even.replace(
      even.content.size - short.nodeSize,
      even.content.size,
      new Slice(Fragment.from(short.copy(Fragment.from(short.firstChild!))), 0, 0),
    );
    const plugin = makeTableControlsPlugin();
    const document = doc(paragraph("lead"), uneven);
    const firstCell = cellPositions(document)[0]!;
    let state = EditorState.create({
      doc: document,
      selection: TextSelection.near(document.resolve(firstCell + 1)),
      plugins: [plugin],
    });
    expect(shown(state, plugin).map(({ key }) => key)).toEqual(["table", "dohc-table-menu"]);
    const end = state.doc.content.size - 2;
    state = state.apply(state.tr.insert(end, short.lastChild!));
    expect(state.doc.child(1).eq(even)).toBe(true);
    expect(shown(state, plugin)).toEqual(expected(state.doc, state.selection));
    expect(shown(state, plugin).length).toBeGreaterThan(1);
  });
});
