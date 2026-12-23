import { expect, it } from "vitest";
import { CollectionTableView, type Card, type WorkCard } from "@dohc/workspace-contracts/canvas";
import { isWorkCard, Layout, newCanvas } from "./canvasStore";
import {
  changeView,
  onNewestPage,
  placeCards,
  placement,
  moveCards,
  movedBack,
  removeCard,
  restoreCard,
  savedView,
  startView,
  tableView,
} from "./canvasPlacement";
import { freeSpace, viewport, tidyCards } from "./stageGeometry";

const center = { x: 700, y: 400 };
const size = { width: 1400, height: 780 };
it("tidies mixed sizes without changing order, size or stacking", () => {
  const cards = [
    [460, 610],
    [336, 244],
    [760, 580],
    [340, 245],
    [500, 440],
  ].map(([width, height], i) => ({
    id: String(i),
    z: i,
    bounds: { x: 30, y: 20, width: width!, height: height! },
  }));
  const after = tidyCards(cards, size);
  expect(tidyCards(after, size)).toEqual(after);
  for (const [i, card] of after.entries()) {
    expect(card).toMatchObject({
      id: String(i),
      z: i,
      bounds: { width: cards[i]!.bounds.width, height: cards[i]!.bounds.height },
    });
    const a = card.bounds;
    for (const { bounds: b } of after.slice(i + 1)) {
      expect(a.x + a.width < b.x || a.y + a.height < b.y).toBe(true);
    }
  }
  expect(cards.every((c) => c.bounds.x === 30 && c.bounds.y === 20)).toBe(true);
});
it("stacks an agent's web pages on the newest in view, clear of other widgets", () => {
  const page = (id: string, bounds: Card["bounds"]) =>
    ({ id, reference: "browser", bounds, z: 0, browser: { url: "https://example.com/" } }) as const;
  const first = { x: 320, y: 40, width: 760, height: 580 };
  const view = { x: 4, y: 10, width: 1392, height: 718 };
  const note = { bounds: { x: 320, y: 640, width: 336, height: 244 } };
  const cards: Card[] = [page("0", first)];
  const next = () => onNewestPage(cards, [note], first, view);
  // Each page ends where the first does, so the note below stays clear and the camera stays put.
  while (cards.length < 6) {
    const y = first.y + cards.length * 50;
    const bounds = next()!;
    expect(bounds).toEqual({ ...first, y, height: first.y + first.height - y });
    cards.push(page(String(cards.length), bounds));
  }
  // The sixth is too short to stack a shorter one on, and a full one would reach the note.
  expect(next()).toBeNull();
  expect(onNewestPage(cards, [], first, view)).toEqual({ ...first, y: first.y + 300 });

  // A page out of view, or one of the person's own size, doesn't change where the next one goes or how big it is.
  const away = page("away", { ...first, x: 4000 });
  expect(onNewestPage([away], [], first, view)).toBeNull();
  const wide = page("wide", { ...first, width: 3000, height: 2000 });
  expect(onNewestPage([wide, away], [], first, view)).toEqual({ ...first, y: first.y + 50 });
});
it("finds free paper next to a double-click and keeps later pastes clear", () => {
  const room = { bounds: { x: 483, y: 95, width: 434, height: 610 } };
  const note = { x: 0, y: 0, width: 336, height: 244 };
  const cards = [room];
  const edge = { x: size.width - 40, y: size.height - 30 };
  expect(freeSpace(cards, note, center, size, edge)).toMatchObject(edge);
  for (const at of [{ x: 152, y: 140 }, undefined, undefined, undefined]) {
    const bounds = freeSpace(cards, note, center, size, at);
    for (const { bounds: b } of cards) {
      expect(
        bounds.x + bounds.width <= b.x ||
          bounds.x >= b.x + b.width ||
          bounds.y + bounds.height <= b.y ||
          bounds.y >= b.y + b.height,
      ).toBe(true);
    }
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(size.width);
    cards.push({ bounds });
  }
  expect(cards[1]!.bounds).toMatchObject({ x: 127, y: 140 });
  expect(room.bounds).toMatchObject({ x: 483, y: 95 });
});
const items = [
  "schedule.docx",
  "bills.xls",
  "form.xlsx",
  "notes.doc",
  "guide.pdf",
  "video.mp4",
].map((path, i) => ({
  source: { kind: "file" as const, path },
  reference: String(i).repeat(43),
}));
it.each([undefined, { x: 205, y: -300 }])(
  "keeps every file heading reachable and ordered at %j",
  (at) => {
    const { layout } = placeCards(newCanvas("Fair"), items, center, size, at);
    expect(layout.cards.map((c) => c.reference)).toEqual(items.map((item) => item.reference));
    if (at) expect(layout.cards[0]?.bounds).toMatchObject(at);
    for (const [i, card] of layout.cards.entries()) {
      const { x, y } = card.bounds;
      expect(card.z).toBe(i + 1);
      expect(
        layout.cards
          .slice(i + 1)
          .some(
            ({ bounds: b }) =>
              x + 55 > b.x && x + 55 < b.x + b.width && y + 20 > b.y && y + 20 < b.y + b.height,
          ),
      ).toBe(false);
    }
  },
);
it.each([
  { width: 661, tabs: true, footer: 74 },
  { width: 660, tabs: true, footer: 134 },
  { width: 660, tabs: false, footer: 74 },
])("keeps a fitted view above the footer at $width px, tabs $tabs", ({ width, tabs, footer }) => {
  const area = viewport({ width, height: 620 }, tabs);
  expect(area.center.y + area.height / 2).toBe(620 - footer - 16);
  expect(area.center.y - area.height / 2).toBe(56 + 16);
});
it("keeps the room composer above the dock when added after the form, board and table", () => {
  let layout = newCanvas("Shop");
  const sources = [
    { kind: "app", path: "orders" },
    { kind: "app", path: "orders/board" },
    { kind: "table", path: "orders/dataset.json", datasetId: "orders", tableId: "items" },
    { kind: "room" },
  ] as const;
  const area = viewport({ width: 1440, height: 880 });
  for (const [i, source] of sources.entries()) {
    const reference = source.kind === "room" ? "room" : String(i).repeat(43);
    layout = placeCards(layout, [{ source, reference }], area.center, area).layout;
  }
  const room = layout.cards[3]!.bounds;
  expect(room.y).toBeGreaterThanOrEqual(layout.cards[2]!.bounds.y + 42);
  expect(room.height).toBeGreaterThanOrEqual(360);
  expect(room.y + room.height).toBeLessThan(812);
});

it("fits a form made from a list into the view so the camera stays put", () => {
  let layout = newCanvas("Shop");
  const sources = [
    { kind: "room" },
    { kind: "table", path: "stock/dataset.json", datasetId: "stock", tableId: "items" },
    { kind: "app", path: "stock-form" },
  ] as const;
  const area = viewport({ width: 1280, height: 802 });
  for (const [i, source] of sources.entries()) {
    const reference = source.kind === "room" ? "room" : String(i).repeat(43);
    layout = placeCards(layout, [{ source, reference }], area.center, area).layout;
  }
  const form = layout.cards[2]!.bounds;
  expect(form.y).toBeGreaterThanOrEqual(layout.cards[1]!.bounds.y + 42);
  expect(form.y + form.height).toBeLessThanOrEqual(area.center.y + area.height / 2);
});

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

it("keeps a multi-file import clear of the Room's body", () => {
  const room = {
    id: crypto.randomUUID(),
    reference: "room",
    bounds: { x: -217, y: -305, width: 434, height: 610 },
    z: 1,
  };
  const before = Layout.parse({ ...newCanvas("Notes"), cards: [room] });
  const batch = ["one.pdf", "two.pdf"].map((path, i) => ({
    source: { kind: "file" as const, path },
    reference: String(i + 1).repeat(43),
  }));
  const area = viewport({ width: 1440, height: 880 });
  const { layout } = placeCards(before, batch, { x: 0, y: 0 }, area);
  const r = room.bounds;
  for (const card of layout.cards.slice(1)) {
    const b = card.bounds;
    expect(
      b.x >= r.x + r.width ||
        b.x + b.width <= r.x ||
        b.y >= r.y + r.height ||
        b.y + b.height <= r.y,
    ).toBe(true);
  }
});

it("picks the visible side of a wide Room so a multi-file import stays on screen", () => {
  const room = {
    id: crypto.randomUUID(),
    reference: "room",
    bounds: { x: -217, y: -305, width: 920, height: 610 },
    z: 1,
  };
  const before = Layout.parse({ ...newCanvas("Notes"), cards: [room] });
  const batch = ["one.pdf", "two.pdf"].map((path, i) => ({
    source: { kind: "file" as const, path },
    reference: String(i + 1).repeat(43),
  }));
  const area = viewport({ width: 1440, height: 880 });
  const { layout } = placeCards(before, batch, { x: 0, y: 0 }, area);
  const viewLeft = -area.width / 2;
  const viewRight = area.width / 2;
  for (const card of layout.cards.slice(1)) {
    const b = card.bounds;
    expect(b.x + b.width).toBeLessThanOrEqual(room.bounds.x);
    expect(Math.min(b.x + b.width, viewRight) - Math.max(b.x, viewLeft)).toBeGreaterThan(0);
  }
});

it("keeps widgets in a panned viewport instead of pulling them back beside a distant Room", () => {
  const room = {
    id: crypto.randomUUID(),
    reference: "room",
    bounds: { x: -217, y: -305, width: 434, height: 610 },
    z: 1,
  };
  const before = Layout.parse({ ...newCanvas("Notes"), cards: [room] });
  const area = viewport({ width: 1280, height: 802 });
  const panned = { x: 3000, y: 0 };
  const table = {
    source: {
      kind: "table" as const,
      path: "stock/dataset.json",
      datasetId: "stock",
      tableId: "items",
    },
    reference: "t".repeat(43),
  };
  const pdf = {
    source: { kind: "file" as const, path: "guide.pdf" },
    reference: "p".repeat(43),
  };
  const afterTable = placeCards(before, [table], panned, area).layout;
  const afterPdf = placeCards(afterTable, [pdf], panned, area).layout;
  const placed = afterPdf.cards[2]!.bounds;
  expect(placed.x).toBeGreaterThan(panned.x - area.width / 2);
  expect(placed.x + placed.width).toBeLessThanOrEqual(panned.x + area.width / 2);
});

it("keeps placing files beyond the first screen without reusing coordinates", () => {
  const batch = Array.from({ length: 40 }, (_, i) => ({
    source: items[0]!.source,
    reference: String(i).padStart(43, "0"),
  }));
  const { layout } = placeCards(newCanvas("Papers"), batch, center, size);
  expect(new Set(layout.cards.map(({ bounds: b }) => b.x + "," + b.y)).size).toBe(batch.length);
});

it.each(["board", "calendar"] as const)(
  "reuses a %s for a Room reference without changing the view",
  (kind) => {
    const source = {
      kind: "table" as const,
      path: "requests/dataset.json",
      datasetId: "garden",
      tableId: "requests",
    };
    const reference = "x".repeat(43);
    const view = { kind, field: crypto.randomUUID() };
    const { layout } = placeCards(
      newCanvas("Garden"),
      [{ source: { ...source, view }, reference }],
      center,
      size,
    );
    const again = placeCards(layout, [{ source, reference }], center, size, undefined, "reference");
    expect(again.layout).toBe(layout);
    expect(again.focus).toMatchObject({ view });
    expect(placeCards(layout, [{ source, reference }], center, size).layout.cards).toHaveLength(2);
  },
);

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

it("doesn't restore a widget that is already back with the same settings", () => {
  const room = placeCards(
    newCanvas("Shop"),
    [{ source: { kind: "room" }, reference: "room" }],
    center,
    size,
  ).layout;
  const first = room.cards[0]!;
  const again = placeCards(
    removeCard(room, first.id),
    [{ source: { kind: "room" }, reference: "room" }],
    center,
    size,
  ).layout;
  expect(restoreCard(again, first)).toBe(again);

  const table = placeCards(newCanvas("Shop"), [{ source: list, reference: stock }], center, size);
  const card = table.layout.cards[0]!;
  const readded = placeCards(
    removeCard(table.layout, card.id),
    [{ source: { ...list, view: { kind: "table" } }, reference: stock }],
    center,
    size,
  ).layout;
  expect(restoreCard(readded, card)).toBe(readded);
});

it("raises moved widgets above the rest, stacked among themselves as they were", () => {
  const card = (z: number) => ({
    id: crypto.randomUUID(),
    reference: "browser" as const,
    browser: { url: "https://example.com/" },
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    z,
  });
  const [top, low, still] = [card(7), card(2), card(9)];
  const layout = { ...newCanvas("Fair"), cards: [top, low, still] };
  const to = (x: number) => ({ x, y: 50, width: 400, height: 300 });
  const places = new Map([
    [top.id, to(10)],
    [low.id, to(20)],
  ]);
  expect(moveCards(layout, places).cards).toEqual([
    { ...top, bounds: to(10), z: 11 },
    { ...low, bounds: to(20), z: 10 },
    still,
  ]);
  expect(moveCards(layout, new Map([["thread:1", to(30)]]))).toBe(layout);
});

it("leaves a layout alone when the card to remove isn't there", () => {
  const { layout } = shopWithTwoTables();
  expect(removeCard(layout, crypto.randomUUID())).toBe(layout);
});

it("changes one card's view and keeps the others", () => {
  const { layout } = shopWithTwoTables();
  const [a, b] = layout.cards;
  const view = { kind: "calendar" as const, field: sizeField };
  const next = changeView(layout, b!.id, view);
  expect(next.cards).toEqual([a, { ...b, view }]);
  expect(Layout.parse(next)).toEqual(next);
});

it.each([
  [undefined, { kind: "table" }],
  [
    { kind: "board" as const, field },
    { kind: "board", field },
  ],
  [
    { kind: "calendar" as const, field: sizeField },
    { kind: "calendar", field: sizeField },
  ],
  [
    {
      kind: "table" as const,
      search: "blue",
      filters: [{ fieldId: field, value: "M" }],
      sort: { fieldId: sizeField, direction: "desc" as const },
    },
    {
      kind: "table",
      search: "blue",
      filters: [{ fieldId: field, value: "M" }],
      sort: { fieldId: sizeField, direction: "desc" },
    },
  ],
])("converts saved view %j to the table's view and back", (saved, back) => {
  const id = crypto.randomUUID();
  const view = tableView(id, saved);
  expect(CollectionTableView.parse(view)).toMatchObject({ viewId: id, name: view.kind });
  expect(savedView(view)).toEqual(back);
});

it("drops a board's field when the view becomes a table", () => {
  const board = tableView("x", { kind: "board", field });
  expect(board.groupBy).toBe(field);
  expect(savedView({ ...board, kind: "table" })).toEqual({ kind: "table" });
});

it("marks a card whose source can't be opened as unavailable", () => {
  const { layout } = shopWithTwoTables();
  const card = layout.cards.filter(isWorkCard)[0]!;
  expect(placement(card, undefined).source).toBeNull();
  expect(placement(card, list).source).toEqual({ ...list, view: card.view });
  expect(placement(card, { kind: "app", path: "orders" }).source).toEqual({
    kind: "app",
    path: "orders",
  });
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

it("places each browser as its own widget and brings back the one removed", () => {
  const source = {
    kind: "browser" as const,
    url: "https://example.com/",
    profile: "default" as const,
  };
  const item = { source, reference: "browser" };
  const { layout: first, focus: a } = placeCards(newCanvas("Research"), [item], center, size);
  const { layout, focus } = placeCards(first, [item], center, size, undefined, "reference");
  expect(layout.cards).toHaveLength(2);
  expect(a!.id).not.toBe(focus!.id);
  expect(focus).toEqual({ ...layout.cards[1], browser: { url: "https://example.com/" } });
  expect(Layout.parse(layout)).toEqual(layout);

  const restored = restoreCard(removeCard(layout, a!.id), a!);
  expect(restored.cards.map((c) => c.id)).toEqual([focus!.id, a!.id]);
});

it("shares one running limit, closing another canvas's least recent view before this canvas's", () => {
  const view = (canvas: string, card: string) => ({ key: canvas + "/" + card, canvas });
  const a1 = view("a", "1");
  const b1 = view("b", "1");
  const b2 = view("b", "2");
  expect(startView([a1], a1, 2, null)).toEqual([a1]);
  expect(startView([], a1, 0, null)).toEqual([]);
  expect(startView([a1], b1, 2, null)).toEqual([a1, b1]);
  // Another canvas's view goes first.
  expect(startView([b1, a1], b2, 2, null)).toEqual([b1, b2]);
  // On one canvas, the least recent view that isn't in use goes.
  expect(startView([b1, b2], view("b", "3"), 2, "b/1")).toEqual([b1, view("b", "3")]);
  expect(startView([b1, b2], view("b", "3"), 2, null)).toEqual([b2, view("b", "3")]);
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
