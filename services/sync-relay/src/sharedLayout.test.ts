import { newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { expect, it } from "vitest";
import { readsAsLayout } from "./sharedLayout";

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
