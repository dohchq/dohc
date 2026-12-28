import { expect, it } from "vitest";
import { CollectionTableView, type WorkCard } from "@dohc/workspace-contracts/canvas";
import { isWorkCard, Layout, newCanvas } from "./canvasStore";
import {
  changeView,
  placeCards,
  placement,
  movedBack,
  removeCard,
  restoreCard,
  savedView,
  tableView,
} from "./canvasPlacement";
import { viewport } from "./stageGeometry";
import { sharedSource, widgetSource } from "../../canvasLayout";

const center = { x: 700, y: 400 };
const size = { width: 1400, height: 780 };

it("keeps a list placed after a note clear of the Room's body", () => {
  const room = {
    id: crypto.randomUUID(),
    reference: "room",
    bounds: { x: -217, y: -305, width: 434, height: 610 },
    z: 1,
  };
  const note = {
    id: crypto.randomUUID(),
    reference: "n".repeat(43),
    bounds: { x: 237, y: -122, width: 336, height: 244 },
    z: 2,
  };
  const before = Layout.parse({ ...newCanvas("Notes"), cards: [room, note] });
  const source = {
    kind: "table",
    path: "stock/dataset.json",
    datasetId: "stock",
    tableId: "items",
  } as const;
  const area = viewport({ width: 1440, height: 880 });
  const { layout } = placeCards(
    before,
    [{ source, reference: "t".repeat(43) }],
    { x: 0, y: 0 },
    area,
  );
  const table = layout.cards[2]!.bounds;
  const r = room.bounds;
  expect(
    table.x >= r.x + r.width ||
      table.x + table.width <= r.x ||
      table.y >= r.y + r.height ||
      table.y + table.height <= r.y,
  ).toBe(true);
});

it("keeps a room unique and lets independent views reuse records", () => {
  const room = { source: { kind: "room" as const }, reference: "room" };
  const table = {
    kind: "table" as const,
    path: "inventory/dataset.json",
    datasetId: "shirts",
    tableId: "items",
  };
  const reference = "x".repeat(43);
  const { layout } = placeCards(
    newCanvas("Shop"),
    [
      room,
      { source: table, reference },
      {
        source: { ...table, view: { kind: "board" as const, field: crypto.randomUUID() } },
        reference,
      },
    ],
    center,
    size,
  );
  const opened = placeCards(layout, [room], center, size);
  expect(opened.layout).toBe(layout);
  expect(opened.focus?.id).toBe(layout.cards[0]?.id);
  expect(layout.cards).toHaveLength(3);
});

const list = {
  kind: "table" as const,
  path: "stock/dataset.json",
  datasetId: "stock",
  tableId: "items",
};
const stock = "s".repeat(43);

it.each([0, "0", "tokyo"])(
  "places the original record %j privately without a list view",
  (recordId) => {
    const open = {
      to: "data",
      datasetId: list.datasetId,
      datasetPath: list.path,
      tableId: list.tableId,
      recordId,
    } as const;
    const source = widgetSource(open);
    expect(source).toEqual({ ...list, recordId });
    expect(sharedSource(open)).toBeUndefined();
    expect(sharedSource({ ...open, datasetPath: undefined })).toBeUndefined();
    const card = {
      id: crypto.randomUUID(),
      reference: stock,
      bounds: { x: 0, y: 0, width: 360, height: 280 },
      z: 1,
      view: { kind: "table" as const, search: "legacy" },
    };
    expect(placement(card, source).source).toEqual({ ...list, recordId });
  },
);
const field = "00000000-0000-4000-8000-000000000001";
const sizeField = "00000000-0000-4000-8000-000000000002";
function shopWithTwoTables() {
  const { layout } = placeCards(
    newCanvas("Shop"),
    [
      { source: list, reference: stock },
      { source: { ...list, view: { kind: "board" as const, field } }, reference: stock },
    ],
    center,
    size,
  );
  const [a, b] = layout.cards.filter(isWorkCard);
  // A keeps a saved search. B was added as a Board, then switched to Table.
  const searched = changeView(layout, a!.id, { kind: "table", search: "blue" });
  const switched = savedView({ ...tableView(b!.id, b!.view), kind: "table" });
  return { layout: changeView(searched, b!.id, switched) };
}

it("brings back a removed table that another table of the same list doesn't replace", () => {
  const { layout } = shopWithTwoTables();
  const [a, b] = layout.cards.filter(isWorkCard) as [WorkCard, WorkCard];
  expect(a.view).toEqual({ kind: "table", search: "blue" });
  expect(b.view).toEqual({ kind: "table" });
  const removed = removeCard(layout, a.id);
  expect(removed.cards.map((c) => c.id)).toEqual([layout.cards[1]!.id]);
  const restored = restoreCard(removed, a);
  expect(restored.cards.find((c) => c.id === a.id)).toEqual(a);
  expect(restoreCard(restored, a)).toBe(restored);
});

it("skips reused ids and equivalent widgets but restores distinct views", () => {
  const table = {
    id: crypto.randomUUID(),
    reference: stock,
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    z: 1,
  };
  const room = { ...table, id: crypto.randomUUID(), reference: "room" };
  const layout = Layout.parse({ ...newCanvas("Shop"), cards: [table, room] });
  const id = crypto.randomUUID();
  expect(restoreCard(layout, { ...table, reference: "x".repeat(43) })).toBe(layout);
  expect(restoreCard(layout, { ...room, id })).toBe(layout);
  expect(restoreCard(layout, { ...table, id, view: { kind: "table" } })).toBe(layout);
  const board = { ...table, id, view: { kind: "board" as const, field } };
  const placed = restoreCard(layout, board);
  expect(placed.cards).toEqual([table, room, board]);
  const other = { ...table, id: crypto.randomUUID(), view: { ...board.view, field: sizeField } };
  expect(restoreCard(placed, other).cards).toEqual([...placed.cards, other]);
});

it("converts a saved view to the table's view and back", () => {
  const saved = {
    kind: "table" as const,
    search: "blue",
    filters: [{ fieldId: field, value: "M" }],
    sort: { fieldId: sizeField, direction: "desc" as const },
  };
  const id = crypto.randomUUID();
  const view = tableView(id, saved);
  expect(CollectionTableView.parse(view)).toMatchObject({ viewId: id, name: view.kind });
  expect(savedView(view)).toEqual(saved);
});

it("places around a newer card type without matching or replacing it", () => {
  const browser = {
    id: crypto.randomUUID(),
    reference: "browser",
    z: 4,
    bounds: { x: 0, y: 0, width: 540, height: 560 },
    browser: { url: "https://example.com" },
  };
  const layout = Layout.parse({ ...newCanvas("Shop"), cards: [browser] });
  const app = { source: { kind: "app" as const, path: "orders" }, reference: "o".repeat(43) };
  const at = { x: 0, y: 0 };
  const { layout: placed, focus } = placeCards(layout, [app], center, size, at, "reference");
  expect(placed.cards[0]).toBe(layout.cards[0]);
  expect(layout.cards).toEqual([browser]);
  expect(focus).toMatchObject({ reference: app.reference, z: 5 });
  expect(focus!.bounds).not.toMatchObject(at);
  const removed = removeCard(placed, focus!.id);
  expect(removed.cards).toEqual([browser]);
  expect(restoreCard(removed, focus!).cards).toEqual([browser, focus]);
});

it("puts a moved widget back only while it lies where the move left it", () => {
  const from = { x: 0, y: 0, width: 300, height: 200 };
  const to = { ...from, x: 300, y: 40 };
  const resized = { ...from, width: 500 };
  expect(movedBack(from, from, to)).toEqual(to);
  // A size chosen since stays with a move, and stops a resize from being undone.
  expect(movedBack(resized, from, to)).toEqual({ ...to, width: 500 });
  expect(movedBack({ ...from, y: 8 }, from, to)).toBeNull();
  const smaller = { ...from, height: 160 };
  expect(movedBack(from, from, smaller)).toEqual(smaller);
  expect(movedBack(resized, from, smaller)).toBeNull();
});
