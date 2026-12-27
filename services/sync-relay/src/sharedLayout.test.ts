import { newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { expect, it } from "vitest";
import { readsAsLayout, sharedLayout } from "./sharedLayout";

const layout = print(newCanvas("Shop"));

it.each([
  ["the smallest layout", Buffer.from(layout)],
  ["a layout with merge markers", Buffer.from("<<<<<<< mine\n" + layout + "=======\n" + layout)],
  ["one list's view", Buffer.from('{"kind":"board","search":"private name"}')],
  ["a layout cut off after one name", Buffer.from('\ufeff\n{"search":"private name"')],
])("reads %s as a layout", (_, bytes) => {
  expect(readsAsLayout(bytes)).toBe(true);
});

it.each([
  ["a note", "# The old shop\n\nSearch the cards for a view: we closed it in May.\n"],
  ["a whole JSON file", '\ufeff{"theme":"dark","since":"caf\u00e9"}\n'],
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
