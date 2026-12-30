import { expect, it } from "vitest";
import { planList, type ListKind } from "./canvasNewList";
import { columnProblem, hasHeadings, readCells, suggestedColumns } from "./canvasCells";

const plan = (kind: ListKind, name = "Tasks", taken: string[] = []) =>
  planList(kind, name, (f) => taken.includes(f), "win32");

it("refuses names that would land elsewhere or collide before anything is written", () => {
  expect(plan("table", "")).toEqual({ error: "Name the list." });
  expect(plan("table", "Shop/Tasks")).toEqual({ error: "Remove slashes from the name." });
  expect(plan("table", "canvas-f0d85ec8-19ab-4aea-848a-e059e96b6a80")).toEqual({
    error: "Choose another name.",
  });
  expect("error" in plan("table", "CON")).toBe(true);
  expect(plan("table", "é".repeat(65))).toEqual({
    error: "This name uses 130 bytes. The limit is 128 bytes.",
  });
  expect(plan("board", "Tasks", ["Tasks"])).toEqual({
    error: "Tasks already exists.",
  });
});

it("suggests types from the entire range and refuses lossy overrides before creating a list", () => {
  const table = readCells(
    'SKU\tPrice\tDue\tDone\tQty\tWhen\tNotes\r\n007\t1.00\t2026-12-30\tTRUE\t-2\t03/04/26\t"a\tb\nc"\r\n008\t2\t\tFALSE\t3\t\t\r\n',
  );
  expect(hasHeadings(table)).toBe(true);
  const columns = suggestedColumns(table, true);
  expect(columns.map((c) => c.type)).toEqual([
    "text",
    "text",
    "date",
    "checkbox",
    "number",
    "text",
    "text",
  ]);
  expect(suggestedColumns(table, false).every((c) => c.type === "text")).toBe(true);
  expect(columnProblem(columns, table.rows.slice(1), true)).toBeNull();
  columns[0]!.type = "number";
  expect(columnProblem(columns, table.rows.slice(1), true)).toMatch(/Row 2.*SKU/);
  const late = readCells("ID\tQty\n" + "008\t1\n".repeat(120) + "009\t9007199254740993");
  expect(suggestedColumns(late, true)[1]!.type).toBe("text");
  expect(hasHeadings(readCells("Alice\tWest\nBrian\tEast"))).toBe(false);
});

it("accounts for the generated key, duplicate and blank headings, and incomplete rows", () => {
  const table = readCells("Record ID\t\tCost\tCost\n1\t\t2\t3");
  expect(suggestedColumns(table, true).map((c) => c.name)).toEqual([
    "Record ID 2",
    "Column 2",
    "Cost",
    "Cost 2",
  ]);
  expect(() => readCells("x\t".repeat(127) + "x")).toThrow(/128 columns.*127/);
  expect(() => readCells("x\t".repeat(128) + "x")).toThrow(/129 columns.*127/);
  expect(() => readCells("a\tb\n1")).toThrow(/Row 2.*1.*2/);
});
