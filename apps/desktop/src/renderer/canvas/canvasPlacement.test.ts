import { expect, it } from "vitest";
import { newCanvas } from "./canvasStore";
import { placeCards } from "./canvasPlacement";
import { viewport } from "./stageGeometry";

const center = { x: 700, y: 400 };
const size = { width: 1400, height: 780 };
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
    expect(again.focus?.view).toEqual(view);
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
