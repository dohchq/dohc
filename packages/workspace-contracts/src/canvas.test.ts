import { expect, it } from "vitest";
import {
  ArrangeCanvas,
  CreateCanvas,
  starterTitle,
  arrangeCanvas,
  LayoutConflict,
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  Layout,
  workReferences,
} from "./canvas";

it("chooses the first free canvas name and reserves automatic titles for placeholders", () => {
  expect(starterTitle([])).toBe("Canvas");
  expect(starterTitle(["CANVAS", "Canvas 3"])).toBe("Canvas 2");
  expect(starterTitle(["Trip copy"], "Trip")).toBe("Trip copy 2");
  expect(starterTitle([], "a".repeat(58) + "🎨")).toBe("a".repeat(58) + "\uFFFD copy");
  const input = { requestId: crypto.randomUUID(), autoTitle: "available" };
  expect(CreateCanvas.safeParse({ ...input, title: "Canvas 2" }).success).toBe(true);
  expect(CreateCanvas.safeParse({ ...input, title: "Porto" }).success).toBe(false);
  expect(
    CreateCanvas.safeParse({ ...input, title: "Canvas", autoTitle: "generated" }).success,
  ).toBe(false);
});

const bounds = { x: 0, y: 0, width: 400, height: 300 };
const room = { id: crypto.randomUUID(), reference: "room", z: 1, bounds };
const work = { id: crypto.randomUUID(), reference: "A".repeat(43), z: 2, bounds };
const newer = {
  id: crypto.randomUUID(),
  reference: "map",
  z: 3,
  bounds,
  map: { center: [1, 2] },
  pinned: [1, { deep: null }],
};
const browser = {
  id: crypto.randomUUID(),
  reference: "browser",
  z: 4,
  bounds,
  browser: { url: "https://example.com/docs?q=1", title: "Docs", profile: "incognito" },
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
  const parsed = Layout.parse(layout([room, work, newer, browser]));
  expect(parsed.cards).toEqual([room, work, newer, browser]);
  expect(parsed.cards.map(isKnownCard)).toEqual([true, true, false, true]);
  expect(parsed.cards.map(isWorkCard)).toEqual([true, true, false, false]);
  expect(parsed.cards.map(isBrowserCard)).toEqual([false, false, false, true]);
  expect(workReferences(parsed.cards)).toEqual([work.reference]);
});

it("still rejects malformed Room and work cards", () => {
  const { bounds: _, ...unplaced } = work;
  for (const cards of [
    [{ ...work, view: { kind: "gallery" } }],
    [{ ...work, color: "red" }],
    [{ ...room, sticky: false }],
    [unplaced],
    [{ ...newer, bounds: undefined }],
    [{ ...newer, bounds: { ...bounds, width: 10 } }],
    [{ ...newer, id: "browser-1" }],
    [{ ...newer, z: -1 }],
    [{ ...newer, reference: "" }],
    [{ ...newer, reference: "x".repeat(129) }],
    [work, { ...newer, id: work.id }],
    [room, { ...room, id: crypto.randomUUID() }],
  ])
    expect(Layout.safeParse(layout(cards)).success, JSON.stringify(cards)).toBe(false);
});

it("writes cards with their fields in the same order as before", () => {
  const parsed = Layout.parse(layout([{ bounds, z: 2, reference: work.reference, id: work.id }]));
  expect(Object.keys(parsed.cards[0]!)).toEqual(["id", "reference", "z", "bounds"]);
});

it("rejects a browser card it can't open safely instead of keeping it as a newer card", () => {
  const at = (url: string) => ({ ...browser, browser: { url } });
  const { browser: _, ...bare } = browser;
  for (const card of [
    at("javascript:alert(1)"),
    at("file:///C:/Users/me/secret.txt"),
    at("mailto:me@example.com"),
    at("https://me:hunter2@example.com/"),
    at("https://me@example.com/"),
    at("http://"),
    at("example.com"),
    at("https://example.com/" + "a".repeat(2048)),
    bare,
    { ...browser, browser: { ...browser.browser, cookies: "a=b" } },
    { ...browser, browser: { ...browser.browser, profile: "work" } },
    { ...browser, browser: { ...browser.browser, title: " " } },
    { ...browser, view: { kind: "table" } },
  ])
    expect(Layout.safeParse(layout([card])).success, JSON.stringify(card)).toBe(false);
  const twin = { ...browser, id: crypto.randomUUID() };
  expect(Layout.parse(layout([browser, twin])).cards).toEqual([browser, twin]);
  expect(Layout.parse(layout([at("http://localhost:5173/")])).cards).toHaveLength(1);
});

it("moves and removes only the original widgets, preserving other desktop edits", () => {
  const saved = Layout.parse(layout([newer, work, browser, room]));
  const to = { x: 200, y: 300 };
  const input = {
    requestId: crypto.randomUUID(),
    id: saved.id,
    roomId: saved.roomId,
    channelName: saved.channelName,
    objectId: "file",
    changes: [
      { before: browser, to },
      { before: work, to: null },
    ],
  };
  const edit = ArrangeCanvas.parse(input);
  const next = arrangeCanvas(saved, edit);
  expect(next.cards).toEqual([newer, { ...browser, bounds: { ...bounds, ...to } }, room]);
  expect(arrangeCanvas(next, edit)).toEqual(next);
  for (const disk of [
    { ...saved, deleted: true as const },
    { ...saved, roomId: "changed" },
    { ...saved, channelName: "changed" },
    { ...saved, cards: [room] },
    Layout.parse({ ...saved, cards: [browser, { ...work, sticky: true }] }),
    Layout.parse({ ...saved, cards: [{ ...browser, browser: { url: "https://other.example/" } }] }),
  ])
    expect(() => arrangeCanvas(disk, edit)).toThrow(LayoutConflict);
  for (const changes of [
    [],
    [input.changes[0], input.changes[0]],
    [{ before: newer, to }],
    [{ before: room, to: { ...to, x: 1_000_001 } }],
    [{ before: room, to: { ...to, width: 500 } }],
    [{ before: room, to, reference: work.reference }],
  ])
    expect(ArrangeCanvas.safeParse({ ...input, changes }).success).toBe(false);
});
