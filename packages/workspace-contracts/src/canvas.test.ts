import { expect, it } from "vitest";
import {
  ArrangeCanvas,
  bindDecision,
  decisionImages,
  placeDecision,
  isDecisionCard,
  newCanvas,
  canvasBackground,
  CreateCanvas,
  isCanvasBackground,
  starterTitle,
  arrangeCanvas,
  combineLayouts,
  LayoutConflict,
  print,
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  Layout,
  widgetSize,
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
    [{ ...work, bounds: { ...bounds, depth: 1 } }],
    [{ ...work, view: { kind: "board", color: "red" } }],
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

it("keeps settings from a newer dohc on the layout and its cards", () => {
  const saved = {
    ...layout([
      { ...room, tint: "blue" },
      { ...work, tint: { hue: 4 } },
      { ...browser, pinned: 1 },
    ]),
    grid: { size: 8, on: [true, null] },
  };
  const parsed = Layout.parse(saved);
  expect(parsed).toEqual(saved);
  expect(parsed.cards.map(isWorkCard)).toEqual([true, true, false]);
  expect(JSON.parse(print(parsed))).toEqual(saved);
});

it("moves a widget with a newer setting from the phone and keeps the setting", () => {
  const tinted = { ...work, tint: "blue" };
  const saved = Layout.parse({ ...layout([room, tinted]), grid: 8 });
  const edit = (before: unknown) =>
    ArrangeCanvas.parse({
      requestId: crypto.randomUUID(),
      id: saved.id,
      roomId: saved.roomId,
      channelName: saved.channelName,
      objectId: "file",
      changes: [{ before, to: { x: 200, y: 300 } }],
    });
  const moved = { ...tinted, bounds: { ...bounds, x: 200, y: 300 } };
  expect(arrangeCanvas(saved, edit(tinted))).toEqual({ ...saved, cards: [room, moved] });
  // What the phone sends says what it saw. It never adds a setting.
  for (const before of [work, { ...tinted, tint: "red" }, { ...tinted, extra: 1 }])
    expect(() => arrangeCanvas(saved, edit(before))).toThrow(LayoutConflict);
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

it("places single records beside a screenshot using only opaque references", () => {
  const saved = Layout.parse(layout([work]));
  const table = { kind: "table", datasetId: "design", tableId: "decisions" } as const;
  expect(widgetSize(table)).toEqual({ width: 748, height: 470 });
  const additions = [0, 1, "1"].map((recordId, i) => {
    const source = { ...table, recordId };
    expect(widgetSize(source)).toEqual({ width: 360, height: 280 });
    return {
      id: crypto.randomUUID(),
      source,
      bounds: { ...widgetSize(source), x: 440, y: i * 300 },
    };
  });
  const edit = ArrangeCanvas.parse({
    id: saved.id,
    objectId: "file",
    roomId: saved.roomId,
    channelName: saved.channelName,
    requestId: crypto.randomUUID(),
    changes: [],
    additions,
  });
  expect(edit.additions).toEqual(additions);
  const refs = new Map(additions.map(({ id }, i) => [id, String(i).repeat(43)]));
  const next = arrangeCanvas(saved, edit, refs);
  expect(JSON.parse(print(next))).toEqual({
    ...saved,
    cards: [
      work,
      ...additions.map(({ id, bounds }, i) => ({ id, bounds, reference: refs.get(id), z: 3 + i })),
    ],
  });
  expect(arrangeCanvas(next, edit, refs)).toBe(next);
  for (const extra of [
    { recordId: null },
    { recordId: "" },
    { recordId: 0.1 },
    { recordId: 0, view: { kind: "table" } },
  ])
    expect(
      ArrangeCanvas.safeParse({
        ...edit,
        additions: [{ ...additions[0], source: { ...table, ...extra } }],
      }).success,
    ).toBe(false);
});

it("restores the Room and matches desktop's duplicate rule for work and web pages", () => {
  const saved = Layout.parse(layout([newer, work]));
  const add = (source: unknown) => ({ id: crypto.randomUUID(), source, bounds });
  const table = add({ kind: "table", datasetId: "dataset", tableId: "table" });
  const web = { kind: "browser", url: "https://example.com/map?city=Porto" };
  const additions = [add({ kind: "room" }), table, add(web), add(web)];
  const input = {
    id: saved.id,
    objectId: "file",
    roomId: saved.roomId,
    channelName: saved.channelName,
    requestId: crypto.randomUUID(),
    changes: [],
    additions,
  };
  const edit = ArrangeCanvas.parse(input);
  const refs = new Map([[table.id, work.reference]]);
  const next = arrangeCanvas(saved, edit, refs);
  expect(next.cards).toEqual([
    newer,
    work,
    { id: additions[0]!.id, reference: "room", bounds, z: 4 },
    ...additions.slice(2).map(({ id }, index) => ({
      id,
      reference: "browser",
      browser: { url: web.url },
      bounds,
      z: 5 + index,
    })),
  ]);
  expect(arrangeCanvas(next, edit, refs)).toBe(next);
  const board = Layout.parse(layout([{ ...work, view: { kind: "board" } }]));
  expect(arrangeCanvas({ ...saved, cards: board.cards }, edit, refs).cards[2]).toMatchObject({
    id: table.id,
    reference: work.reference,
  });
  expect(() => arrangeCanvas(saved, edit)).toThrow(LayoutConflict);
  expect(() =>
    arrangeCanvas({ ...saved, cards: [{ ...newer, id: table.id }] }, edit, refs),
  ).toThrow(LayoutConflict);
  for (const invalid of [
    [table, table],
    [{ ...table, reference: work.reference }],
    [{ ...table, z: 100 }],
    [add({ kind: "file", path: "Plan.md" })],
    [add({ kind: "thread", threadId: "any" })],
    [add({ ...web, url: web.url + "&access_token=secret" })],
    [add({ ...web, url: web.url + "#signIn" })],
    [add({ ...web, profile: "incognito" })],
    Array.from({ length: 33 }, () => add(web)),
  ])
    expect(ArrangeCanvas.safeParse({ ...input, additions: invalid }).success).toBe(false);
  expect(
    ArrangeCanvas.safeParse({
      ...input,
      changes: [{ before: { ...work, id: table.id }, to: null }],
    }).success,
  ).toBe(false);
});

it("combines two layouts into the same text from either side, and leaves a shared widget to the person", () => {
  const base = Layout.parse(layout([room, work, newer]));
  const change = (id: string, x: number, title = base.title) =>
    print({
      ...base,
      title,
      cards: base.cards.map((c) => (c.id === id ? { ...c, bounds: { ...c.bounds, x } } : c)),
    });
  const mine = change(work.id, 40, "Winter shop");
  const theirs = change(room.id, 900);
  const combined = combineLayouts(print(base), mine, theirs);
  expect(combineLayouts(print(base), theirs, mine)).toBe(combined);
  const result = Layout.parse(JSON.parse(combined));
  expect(result.title).toBe("Winter shop");
  expect(result.cards.map((c) => [c.id, c.bounds.x])).toEqual([
    [room.id, 900],
    [work.id, 40],
    [newer.id, 0],
  ]);
  expect(() => combineLayouts(print(base), mine, change(work.id, 41))).toThrow(LayoutConflict);
  expect(() => combineLayouts(print(base), mine, "{")).toThrow();

  // A name a person gave beats a generated one, whichever computer has it.
  const untitled = print({ ...base, title: "Canvas", autoTitle: "available" });
  for (const title of ["Aardvark", "Zebra"]) {
    const named = print({ ...base, title });
    const generated = print({ ...base, title: "Porto", autoTitle: "generated" });
    expect(JSON.parse(combineLayouts(untitled, named, generated)).title).toBe(title);
  }
});

it("finds a canvas's background page and its first picture by their reserved names", () => {
  const folder = "canvas-" + crypto.randomUUID();
  const files = (...names: string[]) => new Set(names.map((name) => `${folder}/${name}`));
  expect(canvasBackground(folder, files("canvas.dohc.json", "beach.png"))).toBeUndefined();
  expect(canvasBackground(folder, files("canvas.background.png"))).toEqual({
    picture: `${folder}/canvas.background.png`,
  });
  expect(
    canvasBackground(
      folder,
      files("canvas.background.jpg", "canvas.background.svg", "canvas.background.html"),
    ),
  ).toEqual({
    page: `${folder}/canvas.background.html`,
    picture: `${folder}/canvas.background.svg`,
  });
});

it("reserves background names only directly inside a canvas folder", () => {
  const folder = "canvas-" + crypto.randomUUID();
  expect(isCanvasBackground(`${folder}/canvas.background.html`)).toBe(true);
  expect(isCanvasBackground(`${folder}/canvas.background.jpeg`)).toBe(true);
  expect(isCanvasBackground(`${folder}/canvas.background.md`)).toBe(false);
  expect(isCanvasBackground(`${folder}/art/canvas.background.png`)).toBe(false);
  expect(isCanvasBackground("Trips/canvas.background.png")).toBe(false);
  expect(isCanvasBackground("canvas.background.png")).toBe(false);
});

it("combines newer settings one by one, and leaves one that both changed to the person", () => {
  const base = { ...layout([room, work]), grid: 8, tint: "blue", old: true };
  const { old: _, ...rest } = base;
  const text = (value: object) => JSON.stringify(value);
  const combine = (one: object, other: object) => {
    const combined = combineLayouts(text(base), text(one), text(other));
    expect(combineLayouts(text(base), text(other), text(one))).toBe(combined);
    return JSON.parse(combined);
  };
  expect(
    combine({ ...rest, grid: 16 }, { ...base, title: "Winter", tint: "red", snap: 1 }),
  ).toEqual({ ...rest, title: "Winter", grid: 16, tint: "red", snap: 1 });
  expect(() => combine({ ...base, grid: 16 }, { ...base, grid: 32 })).toThrow(LayoutConflict);

  // The three ways a title settles all keep them.
  const untitled = { ...base, title: "Canvas", autoTitle: "available" };
  const { autoTitle: __, ...named } = { ...untitled, title: "Porto", grid: 16 };
  const generated = { ...untitled, title: "Lisbon", autoTitle: "generated", tint: "red" };
  const settled = { title: "Porto", grid: 16, tint: "red" };
  for (const [one, other] of [
    [named, generated],
    [generated, named],
  ])
    expect(JSON.parse(combineLayouts(text(untitled), text(one!), text(other!)))).toMatchObject(
      settled,
    );
});

it("drops a widget placed twice only when a newer dohc saved nothing more on it", () => {
  const base = layout([room]);
  const place = (card: object) =>
    JSON.stringify({ ...base, cards: [room, { ...work, id: crypto.randomUUID(), ...card }] });
  const count = (one: object, other: object) =>
    JSON.parse(combineLayouts(JSON.stringify(base), place(one), place(other))).cards.length;
  expect(count({}, { view: { kind: "table" } })).toBe(2);
  expect(count({ tint: "red" }, { tint: "red" })).toBe(2);
  expect(count({}, { tint: "red" })).toBe(3);
  expect(count({ tint: "blue" }, { tint: "red" })).toBe(3);
});

it("links choices to tracked pictures regardless of sort order and keeps one placement per question", () => {
  const key = { threadId: "thread", messageId: "message" };
  const message = {
    id: key.messageId,
    threadId: key.threadId,
    attachments: [
      { ...key, pathHint: "a.png", attachmentId: "first", objectId: "a" },
      { ...key, pathHint: "z.png", attachmentId: "last", objectId: "z" },
    ],
  };
  const poll = { ...key, options: ["Light", "Dark"], state: "open" };
  const input = {
    ...key,
    images: [
      { option: "Dark", path: "a.png" },
      { option: "Light", path: "z.png" },
    ],
  };
  const decision = bindDecision(input, message, poll)!;
  const untracked = {
    ...message,
    attachments: message.attachments.map((a) => ({ ...a, objectId: undefined })),
  };
  expect(bindDecision(input, untracked, poll)).toBeUndefined();
  expect(decisionImages(decision, untracked, poll)).toBeUndefined();
  expect(decision.images.map((i) => i.attachmentId)).toEqual(["last", "first"]);
  expect(
    bindDecision({ ...input, images: [input.images[0]!, input.images[0]!] }, message, poll),
  ).toBeUndefined();
  expect(bindDecision(input, message, { ...poll, messageId: "other" })).toBeUndefined();
  expect(
    decisionImages(decision, message, { ...poll, state: "resolved" })?.map((i) => i.path),
  ).toEqual(["z.png", "a.png"]);
  expect(
    decisionImages(decision, { ...message, attachments: message.attachments.slice(1) }, poll),
  ).toBeUndefined();
  const { layout, card } = placeDecision({ ...newCanvas("Film"), cards: [room] }, decision);
  const saved = Layout.parse(JSON.parse(print(layout)));
  expect(saved.cards.filter(isDecisionCard)).toEqual([card]);
  expect(print(layout)).not.toContain("z.png");
  expect(placeDecision(saved, decision, bounds).card).toEqual(card);
  const base = { ...saved, cards: [room] };
  const second = placeDecision(base, decision).layout;
  expect(JSON.parse(combineLayouts(print(base), print(saved), print(second))).cards).toHaveLength(
    2,
  );
  const reversed = placeDecision(base, {
    ...decision,
    images: decision.images.map((image, i) => ({
      ...image,
      attachmentId: decision.images[1 - i]!.attachmentId,
    })),
  }).layout;
  expect(() => combineLayouts(print(base), print(saved), print(reversed))).toThrow(LayoutConflict);
  expect(workReferences(saved.cards)).toEqual([]);
});
