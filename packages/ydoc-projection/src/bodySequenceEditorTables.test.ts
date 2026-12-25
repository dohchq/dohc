// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Fragment, Slice, type Node as ProseMirrorNode, type ResolvedPos } from "@tiptap/pm/model";
import type { Command } from "@tiptap/pm/state";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  cellAround,
  CellSelection,
  deleteColumn,
  deleteRow,
  mergeCells,
  moveTableColumn,
  moveTableRow,
  nextCell,
  tableEditing,
  TableMap,
  toggleHeaderRow,
} from "@tiptap/pm/tables";
import { type BodySequenceUnwritten } from "./bodySequenceEditor.js";
import {
  editorOn,
  exchange,
  page,
  person,
  schema,
  stopEveryone,
  type Person,
} from "./bodySequenceTestSupport.js";
import { containerRulesBroken } from "./bodySequenceEditorTestSupport.js";
import { evenOutTable, isUnevenTable, unevenTableGuard } from "./bodySequenceTables.js";
import { noteIn, run, type Act, type Frame, type Row } from "./bodySequenceEditorPlaySupport.js";

afterEach(stopEveryone);

const TABLE_FRAMES: Frame[] = [
  ["TB", "table"],
  ["R1", "tableRow"],
  ["R2", "tableRow"],
  ["R3", "tableRow"],
  ["A1", "tableHeader"],
  ["A2", "tableHeader"],
  ["B1", "tableCell"],
  ["B2", "tableCell"],
  ["W", "tableCell", { colspan: 2 }],
];
const TABLE_ROWS: Row[] = [
  [["TB", "R1", "A1"], "name"],
  [["TB", "R1", "A2"], "size"],
  [["TB", "R2", "B1"], "apple"],
  [["TB", "R2", "B2"], "big"],
  [["TB", "R3", "W"], "wide"],
];
const LINES = ["before", "name", "size", "apple", "big", "wide", "after"];
const baseline = noteIn(TABLE_FRAMES, [[[], "before"], ...TABLE_ROWS, [[], "after"]]);
const uneven = noteIn(TABLE_FRAMES, [
  [["TB", "R1", "A1"], "name"],
  [["TB", "R1", "A2"], "size"],
  [["TB", "R2", "B1"], "apple"],
]);
const even = noteIn(TABLE_FRAMES, [[[], "before"], ...TABLE_ROWS.slice(0, 4), [[], "after"]]);
const inAnItem = noteIn(
  [["O", "orderedList"], ["N", "listItem"], ["P", "listItem"], ...TABLE_FRAMES],
  [
    [null, "before"],
    [[], "middle"],
    [["O", "N"], ""],
    ...TABLE_ROWS.slice(2).map(([path, text]): Row => [["O", "P", ...path!], text]),
  ],
);

const caretIn = (a: Person, text: string) => a.select([a.lines().indexOf(text), 0]);

const cellsFrom = ($from: ResolvedPos, axis: "horiz" | "vert"): CellSelection | null => {
  const $cell = cellAround($from);
  const $next = $cell && nextCell($cell, axis, 1);
  return $cell && $next ? new CellSelection($cell, $next) : null;
};

const selectedCells =
  (axis: "horiz" | "vert", then: Command): Act =>
  (a) => {
    const cells = cellsFrom(a.view.state.selection.$from, axis);
    if (!cells) return false;
    return then(a.view.state.apply(a.view.state.tr.setSelection(cells)), a.view.dispatch);
  };

const moved =
  (what: "row" | "column", pick: (count: number, at: number) => number): Act =>
  (a) => {
    const { $from } = a.view.state.selection;
    for (let depth = $from.depth; depth > 0; depth--) {
      if ($from.node(depth).type.name !== "table") continue;
      const table = $from.node(depth);
      const row = $from.index(depth);
      const count = what === "row" ? table.childCount : table.child(row).childCount;
      const from = what === "row" ? row : $from.index(depth + 1);
      const to = pick(count, from);
      if (to === from) return false;
      const move = what === "row" ? moveTableRow : moveTableColumn;
      return move({ from, to })(a.view.state, a.view.dispatch);
    }
    return false;
  };

type Written = [
  name: string,
  at: string,
  act: Act,
  records: Record<string, unknown>,
  lines?: string[],
  note?: typeof baseline,
];

const WRITTEN: Written[] = [
  [
    "a row added under",
    "apple",
    run(addRowAfter),
    {},
    [...LINES.slice(0, 5), "", "", ...LINES.slice(5)],
  ],
  ["a column added after", "big", run(addColumnAfter), {}],
  ["a column deleted", "apple", run(deleteColumn), { A1: "tableHeader", B1: "tableCell" }],
  [
    "a row deleted",
    "apple",
    run(deleteRow),
    { B1: "tableCell" },
    ["before", "name", "size", "wide", "after"],
  ],
  ["a header row", "apple", run(toggleHeaderRow), { B1: "tableHeader", B2: "tableHeader" }],
  ["two cells merged", "apple", selectedCells("horiz", mergeCells), { "B1.colspan": 2 }],
  [
    "a row moved down",
    "apple",
    moved("row", () => 2),
    {},
    ["before", "name", "size", "wide", "apple", "big", "after"],
  ],
  [
    "a column added before a table that opens a list's second item, in a note whose first line has no boundary",
    "apple",
    run(addColumnBefore),
    {},
    ["before", "middle", "", "", "", "apple", "big", "", "wide"],
    inAnItem,
  ],
];

describe("table changes the editor writes", () => {
  it.each(WRITTEN)(
    "writes %s, as the editor shows it, and undo takes it back",
    (_name, at, act, records, lines, note = baseline) => {
      const told: BodySequenceUnwritten[] = [];
      const a = editorOn(page(note, 10), "bare", [], [], { unwritten: (why) => told.push(why) });
      const b = person(note, 20);
      const was = a.view.state.doc;
      caretIn(a, at);
      expect(act(a, () => 0)).toBe(true);
      expect(told).toEqual([]);
      expect(a.view.state.doc.eq(was)).toBe(false);
      expect(a.sent.length).toBeGreaterThan(0);
      a.expectMirror();
      if (lines) expect(a.lines()).toEqual(lines);
      for (const [key, value] of Object.entries(records))
        expect(a.containers.get(key), key).toEqual(value);
      expect(containerRulesBroken(page(note, 30).doc, a.doc)).toEqual([]);
      exchange(a, b);
      expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
      while (a.undo());
      a.expectMirror();
      expect(a.view.state.doc.eq(was)).toBe(true);
    },
  );

  it("keeps showing the note when someone else's changes leave a selected row of cells shorter than the table", () => {
    const a = person(baseline, 10);
    const b = person(baseline, 20);
    const cellAt = (text: string) => (caretIn(a, text), cellAround(a.view.state.selection.$from)!);
    a.view.dispatch(
      a.view.state.tr.setSelection(new CellSelection(cellAt("size"), cellAt("name"))),
    );
    caretIn(b, "apple");
    const apple = b.view.state.selection.from;
    caretIn(b, "size");
    b.view.dispatch(b.view.state.tr.delete(b.view.state.selection.from + 4, apple));
    caretIn(b, "name");
    expect(addColumnBefore(b.view.state, b.view.dispatch)).toBe(true);
    for (const update of b.sent) a.receive(update);
    expect(a.view.state.doc.eq(b.view.state.doc)).toBe(true);
    a.expectMirror();
  });

  it("pastes no cells into a table with rows of 1, 1 and 2 cells, where they would land in the wrong rows, and says so", () => {
    const ids = [1, 1, 2].map((width, row) =>
      Array.from({ length: width }, (_, col) => `${"abcd"[row]!}${String(col + 1)}`),
    );
    const frames: Frame[] = [
      ["TB", "table"],
      ...ids.map((_, row): Frame => [`R${String(row)}`, "tableRow"]),
      ...ids.flat().map((id): Frame => [id, "tableCell"]),
    ];
    const rows = ids.flatMap((cells, row) =>
      cells.map((id): Row => [["TB", `R${String(row)}`, id], id]),
    );
    const told: BodySequenceUnwritten[] = [];
    const guard = unevenTableGuard((why) => told.push(why));
    const a = person(noteIn(frames, rows), 10, "bare", [guard, tableEditing()]);
    const { tableRow, tableCell, paragraph } = schema.nodes;
    const cell = (text: string) =>
      tableRow!.create(null, tableCell!.create(null, paragraph!.create(null, schema.text(text))));
    const cells = new Slice(Fragment.from([cell("x"), cell("y"), cell("z")]), 1, 1);
    const lines = a.lines();
    caretIn(a, "a1");
    const paste = (slice: Slice) =>
      a.view.someProp("handlePaste", (handle) =>
        handle(a.view, new Event("paste") as ClipboardEvent, slice),
      );
    expect(paste(cells)).toBe(true);
    expect(told).toEqual(["unwritable"]);
    expect(a.sent).toEqual([]);
    expect(a.lines()).toEqual(lines);
    expect(paste(new Slice(Fragment.from(schema.text("typed")), 0, 0))).toBeFalsy();
    expect(told).toEqual(["unwritable"]);
  });

  it("writes a letter typed in an uneven table and refuses the repair the table plugin adds to it", () => {
    const a = person(uneven, 10, "bare", [tableEditing()]);
    a.select([2, 5]);
    a.type("s");
    expect(a.sent).toHaveLength(1);
    expect(a.lines()).toEqual(["name", "size", "apples"]);
    expect(a.view.state.doc.child(0).child(1).childCount).toBe(1);
    a.expectMirror();
  });
});

describe("an uneven table a person evens out", () => {
  const cellCounts = (table: ProseMirrorNode) =>
    Array.from({ length: table.childCount }, (_, row) => table.child(row).childCount);
  const evenOut = (a: Person, pos: number) => evenOutTable(pos)(a.view.state, a.view.dispatch);

  it("evens out a table that a row and a column added at once left uneven, for everyone, and undo makes it uneven again", () => {
    const told: BodySequenceUnwritten[] = [];
    const a = editorOn(page(even, 10), "bare", [tableEditing(), unevenTableGuard()], [], {
      unwritten: (why) => told.push(why),
    });
    const b = person(even, 20);
    caretIn(a, "apple");
    expect(addRowAfter(a.view.state, a.view.dispatch)).toBe(true);
    caretIn(b, "name");
    expect(addColumnAfter(b.view.state, b.view.dispatch)).toBe(true);
    exchange(a, b);
    expect(cellCounts(a.view.state.doc.child(1))).toEqual([3, 3, 2]);
    const was = a.view.state.doc;
    expect(evenOut(a, was.child(0).nodeSize)).toBe(true);
    expect(told).toEqual([]);
    expect(cellCounts(a.view.state.doc.child(1))).toEqual([3, 3, 3]);
    expect(isUnevenTable(a.view.state.doc.child(1))).toBe(false);
    a.expectMirror();
    expect(containerRulesBroken(page(even, 30).doc, a.doc)).toEqual([]);
    exchange(a, b);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    expect(a.undo()).toBe(true);
    expect(a.view.state.doc.eq(was)).toBe(true);
    a.expectMirror();
  });

  it("evens out at one go a table where a cell three rows tall and one two columns wide overlap", () => {
    const rows = [
      ["a", "b", "c"],
      ["x", "e"],
      ["f", "g"],
    ];
    const spans = { b: { rowspan: 3 }, f: { colspan: 2 } };
    const frames: Frame[] = [
      ["TB", "table"],
      ...rows.flatMap((row, at): Frame[] => [
        [`R${String(at)}`, "tableRow"],
        ...row.map((text): Frame => [text, "tableCell", spans[text as keyof typeof spans] ?? {}]),
      ]),
    ];
    const lines = rows.flatMap((row, at) =>
      row.map((text): Row => [["TB", `R${String(at)}`, text], text]),
    );
    const a = person(noteIn(frames, lines), 10);
    const before = a.view.state.doc.child(0);
    expect(isUnevenTable(before)).toBe(true);
    expect(evenOut(a, 0)).toBe(true);
    expect(isUnevenTable(a.view.state.doc.child(0))).toBe(false);
    expect(TableMap.get(a.view.state.doc.child(0)).width).toBeLessThanOrEqual(
      TableMap.get(before).width,
    );
    expect(a.sent).toHaveLength(1);
    a.expectMirror();
  });
});

const grid = (rows: string[][], spans: Record<string, number> = {}) =>
  noteIn(
    [
      ["TB", "table"],
      ...rows.flatMap((row, at): Frame[] => [
        [`R${String(at)}`, "tableRow"],
        ...row.map((text): Frame => [text, "tableCell", { rowspan: spans[text] ?? 1 }]),
      ]),
    ],
    rows.flatMap((row, at) => row.map((text): Row => [["TB", `R${String(at)}`, text], text])),
  );

const KEPT: [name: string, rows: string[][], act: Act, gone: string, lines: string[]][] = [
  [
    "a column moved",
    [
      ["a", "b", "KEEP"],
      ["c", "d", "SAFE"],
    ],
    moved("column", () => 1),
    "bd",
    ["b", "a", "KE!EP", "d", "c", "SA!FE"],
  ],
  [
    "a row moved",
    [
      ["a", "b"],
      ["KEEP", "SAFE"],
      ["c", "d"],
    ],
    moved("row", () => 2),
    "ab",
    ["KE!EP", "SA!FE", "c", "d", "a", "b"],
  ],
];

describe("a table change keeps the cells it does not move", () => {
  it.each(KEPT)(
    "keeps what someone types in the cells %s leaves in order",
    (_name, rows, act, gone, lines) => {
      const note = grid(rows);
      const a = person(note, 10);
      const b = person(note, 20);
      for (const cell of ["KEEP", "SAFE"]) b.typeAt(b.lines().indexOf(cell), 2, "!");
      caretIn(a, "a");
      expect(a.effects(() => expect(act(a, () => 0)).toBe(true)).goneLetters).toBe(gone);
      exchange(a, b);
      expect(a.lines()).toEqual(lines);
      expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
      a.expectMirror();
      b.expectMirror();
    },
  );

  it("keeps what someone types in a cell that a deleted row hands down to the row under it", () => {
    const note = grid([["TALL", "a"], ["b"]], { TALL: 2 });
    const was = person(note, 30).view.state.doc;
    const a = person(note, 10);
    const b = person(note, 20);
    b.typeAt(b.lines().indexOf("TALL"), 2, "!");
    caretIn(a, "a");
    expect(a.effects(() => expect(run(deleteRow)(a, () => 0)).toBe(true)).goneLetters).toBe("a");
    exchange(a, b);
    expect(a.lines()).toEqual(["TA!LL", "b"]);
    expect(a.view.state.doc.child(0).child(0).child(0).attrs.rowspan).toBe(1);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    a.expectMirror();
    while (a.undo());
    expect(a.lines()).toEqual(["TA!LL", "a", "b"]);
    expect(a.view.state.doc.child(0).childCount).toBe(was.child(0).childCount);
    a.expectMirror();
  });

  it("keeps what someone types in a cell that stays where it is when cells are merged around it", () => {
    const note = grid([
      ["A", "SAFE", "C"],
      ["D", "E", "F"],
    ]);
    const a = person(note, 10);
    const b = person(note, 20);
    b.typeAt(b.lines().indexOf("SAFE"), 2, "!");
    const cellAt = (text: string) => (caretIn(a, text), cellAround(a.view.state.selection.$from)!);
    const cells = new CellSelection(cellAt("SAFE"), cellAt("F"));
    expect(
      mergeCells(a.view.state.apply(a.view.state.tr.setSelection(cells)), a.view.dispatch),
    ).toBe(true);
    exchange(a, b);
    expect(a.lines()).toEqual(["A", "SA!FE", "C", "E", "F", "D"]);
    expect(b.view.state.doc.eq(a.view.state.doc)).toBe(true);
    a.expectMirror();
  });
});
