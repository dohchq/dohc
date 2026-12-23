import { newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { expect, it } from "vitest";
import { readsAsLayout, sharedLayout } from "./sharedLayout";

const layout = print(newCanvas("Shop"));
const card = '{"reference":"browser","browser":{"url":"https://example.org/receipt"}}';

it.each([
  ["the smallest layout", Buffer.from(layout)],
  ["a layout from a newer dohc", Buffer.from(layout.replace('"version": 1', '"version": 9'))],
  ["the start of a layout", Buffer.from(layout.slice(0, -20))],
  ["one card of a layout", Buffer.from(card.slice(0, -10))],
  ["a layout with merge markers", Buffer.from("<<<<<<< mine\n" + layout + "=======\n" + layout)],
  ["a layout in UTF-16", Buffer.from(layout, "utf16le")],
  ["a layout quoted in a string", Buffer.from(JSON.stringify(layout))],
  ["a layout with curly quotes", Buffer.from(layout.replaceAll('"', "\u201d"))],
  ["a layout without quotes", Buffer.from(layout.replaceAll('"', ""))],
  ["a layout escaped for a web page", Buffer.from(layout.replaceAll('"', "&quot;"))],
  ["one list's view", Buffer.from('{"kind":"board","search":"private name"}')],
  ["one list's filters", Buffer.from('"filters": [{ "fieldId": "f", "value": "private" }]')],
  ["one web widget's address", Buffer.from('"url": "https://example.org", "profile": "default"')],
])("reads %s as a layout", (_, bytes) => {
  expect(readsAsLayout(bytes)).toBe(true);
});

it.each([
  ["an empty file", ""],
  ["a note", "# The old shop\n\nSearch the cards for a view: we closed it in May.\n"],
  ["another JSON file", '{"name":"Deck","items":[{"url":"https://example.org"}]}'],
  ["a table", "cards,search,view\n1,2,3\n"],
])("reads %s as another file", (_, text) => {
  expect(readsAsLayout(Buffer.from(text))).toBe(false);
});

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const bounds = { x: 0, y: 0, width: 400, height: 300 };
const list = { id: id(2), reference: "A".repeat(43), z: 2, bounds, sticky: true };
const owned = {
  version: 1,
  id: id(0),
  title: "Shop",
  autoTitle: "generated",
  channelName: "Shop 1",
  roomId: "room-1",
  cards: [
    { id: id(1), reference: "room", z: 1, bounds },
    {
      ...list,
      view: {
        kind: "board",
        field: id(5),
        search: "private",
        filters: [{ fieldId: id(5), value: "private" }],
        sort: { fieldId: id(5), direction: "asc" },
      },
    },
    { id: id(3), reference: "browser", z: 3, bounds, browser: { url: "https://example.org/x" } },
    { id: id(4), reference: "map", z: 4, bounds, map: "private" },
  ],
};
const shown = (layout: object) => sharedLayout(Buffer.from(JSON.stringify(layout))).toString();

// Servers keep the hash of this copy in sync_relay_shared_layouts_v1. If it changes for a layout that already read,
// name a new table version (storage/schema.ts), or people who have the old copy can't download the new one.
it("gives invited people the same copy of a layout as every server before it", () => {
  expect(shown(owned)).toMatchInlineSnapshot(`
    "{
      "version": 1,
      "id": "00000000-0000-4000-8000-000000000000",
      "title": "Shop",
      "autoTitle": "generated",
      "channelName": "Shop 1",
      "roomId": "room-1",
      "cards": [
        {
          "id": "00000000-0000-4000-8000-000000000001",
          "reference": "room",
          "z": 1,
          "bounds": {
            "x": 0,
            "y": 0,
            "width": 400,
            "height": 300
          }
        },
        {
          "sticky": true,
          "view": {
            "kind": "board",
            "sort": {
              "fieldId": "00000000-0000-4000-8000-000000000005",
              "direction": "asc"
            },
            "field": "00000000-0000-4000-8000-000000000005"
          },
          "id": "00000000-0000-4000-8000-000000000002",
          "reference": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          "z": 2,
          "bounds": {
            "x": 0,
            "y": 0,
            "width": 400,
            "height": 300
          }
        }
      ]
    }
    "
  `);
});

it("sends invited people only the settings named for them", () => {
  const [room, board, ...hidden] = owned.cards;
  const newer = {
    ...owned,
    grid: "private",
    cards: [
      { ...room, tint: "private" },
      { ...board, tint: "private", browser: "private" },
      ...hidden,
    ],
  };
  expect(shown(newer)).toBe(shown(owned));
  expect(shown(newer)).not.toContain("private");
});
