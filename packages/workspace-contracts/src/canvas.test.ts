import { expect, it } from "vitest";
import { isKnownCard, Layout, workReferences } from "./canvas";

const bounds = { x: 0, y: 0, width: 400, height: 300 };
const room = { id: crypto.randomUUID(), reference: "room", z: 1, bounds };
const work = { id: crypto.randomUUID(), reference: "A".repeat(43), z: 2, bounds };
const browser = {
  id: crypto.randomUUID(),
  reference: "browser",
  z: 3,
  bounds,
  browser: { url: "https://example.com", profile: "incognito" },
  pinned: [1, { deep: null }],
};
const layout = (cards: unknown[]) => ({
  version: 1,
  id: crypto.randomUUID(),
  title: "Shop",
  channelName: "Shop 1",
  roomId: "room-1",
  cards,
});

it("keeps a card type from a newer dohc with every field it saved", () => {
  const parsed = Layout.parse(layout([room, work, browser]));
  expect(parsed.cards).toEqual([room, work, browser]);
  expect(parsed.cards.map(isKnownCard)).toEqual([true, true, false]);
  expect(workReferences(parsed.cards)).toEqual([work.reference]);
});

it("still rejects malformed Room and work cards", () => {
  const { bounds: _, ...unplaced } = work;
  for (const cards of [
    [{ ...work, view: { kind: "gallery" } }],
    [{ ...work, color: "red" }],
    [{ ...room, sticky: false }],
    [unplaced],
    [{ ...browser, bounds: undefined }],
    [{ ...browser, bounds: { ...bounds, width: 10 } }],
    [{ ...browser, id: "browser-1" }],
    [{ ...browser, z: -1 }],
    [{ ...browser, reference: "" }],
    [{ ...browser, reference: "x".repeat(129) }],
    [work, { ...browser, id: work.id }],
    [room, { ...room, id: crypto.randomUUID() }],
  ])
    expect(Layout.safeParse(layout(cards)).success, JSON.stringify(cards)).toBe(false);
});

it("writes cards with their fields in the same order as before", () => {
  const parsed = Layout.parse(layout([{ bounds, z: 2, reference: work.reference, id: work.id }]));
  expect(Object.keys(parsed.cards[0]!)).toEqual(["id", "reference", "z", "bounds"]);
});
