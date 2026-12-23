import { inkScene } from "@dohc/excalidraw-scene/canvas";
import { ArrangeCanvas, arrangeCanvas, canvasFolder } from "@dohc/workspace-contracts/canvas";
import { expect, it } from "vitest";
import { A, B, memberVersion, version } from "../server/testApps";
import {
  additions,
  aligned,
  alignments,
  appChoices,
  approvedNow,
  changes,
  fileChoices,
  fit,
  glideRange,
  magnify,
  place,
  placedKeys,
  shifted,
  penPoint,
  sampleStroke,
  penPath,
  tableChoices,
  webChoice,
  widgetKey,
} from "./arrangement";
import { shownCards } from "./connected/model";
import { sampleCanvases, sampleInk } from "./sample";

it("keeps the ends of a long pen stroke in canvas coordinates", () => {
  const camera = { x: 20, y: 100, zoom: 2 };
  const points = [penPoint(camera, 0, 0)];
  expect(points[0]).toEqual({ x: -10, y: -50 });
  sampleStroke(points, penPoint(camera, 0.1, 0), 2);
  expect(points).toHaveLength(1);
  for (let n = 1; n <= 5100; n++) sampleStroke(points, penPoint(camera, n, n * 2), 2);
  expect(points.length).toBeLessThanOrEqual(2000);
  expect(penPath(points)).toMatch(/^M-10 -50 .* L2540 5050$/);
});

const home = "https://home.example.com";
const { layout, markerFile } = sampleCanvases[0]!;
const cards = shownCards(layout);
it("fits large negative and positive coordinates and holds the zoom focus still", () => {
  const camera = fit(
    { width: 320, height: 480 },
    { x: -1000000, y: 20, width: 2000000, height: 640 },
  );
  expect(camera.x).toBe(160);
  expect(camera.x - 1000000 * camera.zoom).toBeCloseTo(24);
  const point = { x: 33, y: 289 };
  const next = magnify(camera, 2, point);
  expect(next.zoom).toBeCloseTo(camera.zoom * 2);
  for (const axis of ["x", "y"] as const)
    expect((point[axis] - next[axis]) / next.zoom).toBeCloseTo(
      (point[axis] - camera[axis]) / camera.zoom,
    );
  expect(fit({ width: 320, height: 480 })).toEqual({ x: 160, y: 240, zoom: 1 });
});

it("only sends changes to widgets the person moved or removed", () => {
  const first = cards[0]!,
    second = cards[1]!;
  const draft = shifted(cards.slice(1), second.id, -2e6, 2e6);
  expect(changes(cards, draft)).toEqual([
    { before: first, to: null },
    { before: second, to: { x: -1000000, y: 1000000 } },
  ]);
  expect(changes(cards, shifted(shifted(cards, first.id, 16, 0), first.id, -16, 0))).toEqual([]);
  const incoming = {
    ...layout,
    cards: [
      ...layout.cards,
      { ...first, id: crypto.randomUUID(), reference: "future", label: "Keep" },
    ],
  };
  const saved = arrangeCanvas(
    incoming,
    ArrangeCanvas.parse({
      requestId: crypto.randomUUID(),
      id: layout.id,
      objectId: markerFile.objectId,
      roomId: layout.roomId,
      channelName: layout.channelName,
      changes: changes(cards, draft),
    }),
  );
  expect(saved.cards.at(-1)).toEqual(incoming.cards.at(-1));
});

it("makes a movable addition with the desktop size and strips private data before display and save", () => {
  const choice = webChoice("example.org/maps?token=sample&city=Lisbon#section", home)!;
  const card = place(cards, choice, crypto.randomUUID());
  expect(card.bounds).toMatchObject({ width: 760, height: 580 });
  expect(card.bounds.y).toBeGreaterThan(cards.at(-1)!.bounds.y);
  const draft = shifted([...cards, card], card.id, 16, 0);
  expect(changes(cards, draft)).toEqual([]);
  expect(additions(draft)).toEqual([
    {
      id: card.id,
      bounds: { ...card.bounds, x: card.bounds.x + 16 },
      source: { kind: "browser", url: "https://example.org/maps?city=Lisbon" },
    },
  ]);
  expect(additions(draft.slice(0, -1))).toEqual([]);
  for (const url of [
    "localhost",
    "https://127.0.0.1",
    "http://example.org",
    "https://home.example.com",
    "https://person:password@example.org",
    "invalid",
  ])
    expect(webChoice(url, home)).toBeNull();
});

it("offers readable tables and leaves out a table that only takes submissions", () => {
  const table = {
    primaryFieldId: null,
    fields: [],
    createFields: [],
    canCreate: false,
    canDelete: false,
  };
  const choices = tableChoices({
    datasetId: "set",
    name: "Registration",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [
      { ...table, tableId: "people", name: "People", canRead: true },
      { ...table, tableId: "notes", name: "Notes", canRead: false },
    ],
  });
  expect(choices.map((c) => c.source)).toEqual([
    { kind: "table", datasetId: "set", tableId: "people" },
  ]);
});

it("offers each of the person's own Apps approved for their phones, and no other", () => {
  const offered = (apps: Parameters<typeof appChoices>[0]) =>
    appChoices(apps).map(({ source, display }) => [
      source.kind === "app" && source.publicationId,
      "name" in display && display.name,
    ]);
  const own = version(A, true, "events/signup", "owner");
  expect(
    offered([
      own,
      version(B, false, "events/rsvp", "owner"),
      version("c".repeat(64), true, "events/link", "link"),
      version("d".repeat(64), true, "shared-with-me/tracker", "owner"),
      memberVersion("e".repeat(64), "current", true),
    ]),
  ).toEqual([[A, "signup"]]);
  expect(offered([{ ...own, approved: false }])).toEqual([]);
  expect(offered(null)).toEqual([]);
});

it("after a refused save, takes each added App as the catalog has it now, and leaves out one no longer approved", () => {
  const signup = version(A, true, "events/signup", "owner");
  const rsvp = version(B, true, "events/rsvp", "owner");
  const [signupChoice, rsvpChoice] = appChoices([signup, rsvp]);
  const room = { id: "room", reference: "room", bounds: { x: 0, y: 0, width: 1, height: 1 }, z: 1 };
  const people = { kind: "table", datasetId: "set", tableId: "people" } as const;
  const note = place([room], { source: people, display: { kind: "list", name: "People" } }, "note");
  const draft = [
    room,
    note,
    place([room], signupChoice!, "signup"),
    place([room], rsvpChoice!, "rsvp"),
  ];
  // Every added App is approved as it was: the refusal was for something else.
  expect(approvedNow(draft, [signupChoice!, rsvpChoice!])).toBeNull();
  // rsvp was revoked, and signup approved again as a new version.
  const newer = { ...signup, publicationId: "c".repeat(64), authorityRevision: 2 };
  const now = approvedNow(draft, appChoices([newer]));
  expect(now?.left).toEqual(["rsvp"]);
  expect(now?.cards.map((card) => card.id)).toEqual(["room", "note", "signup"]);
  expect(now?.cards[2]?.choice?.source).toEqual({
    kind: "app",
    appRoot: "events/signup",
    publicationId: "c".repeat(64),
    authorityRevision: 2,
  });
  expect(now?.cards[2]?.bounds).toEqual(draft[2]!.bounds);
  // With the revoked App the only addition, nothing is left to save.
  const only = approvedNow([room, place([room], rsvpChoice!, "rsvp")], appChoices([newer]));
  expect(only?.left).toEqual(["rsvp"]);
  expect(additions(only!.cards)).toEqual([]);
});

it("hides the default placement and keeps other table views available", () => {
  const source = { kind: "collection" as const, datasetId: "set", tableId: "people" };
  const key = widgetKey(source);
  const card = cards[1]!;
  expect(placedKeys([cards[0]!, card], () => source)).toEqual(new Set(["room", key]));
  for (const view of [{ kind: "calendar" }, { kind: "board" }, { kind: "table", field: "other" }])
    expect(placedKeys([{ ...card, view }], () => source)).toEqual(new Set());
});

it("matches resolved work by identity across renames and keeps separate tables", () => {
  expect(widgetKey({ kind: "file", path: "old", objectId: "one" })).toBe(
    widgetKey({ kind: "file", path: "new", objectId: "one" }),
  );
  expect(widgetKey({ kind: "collection", datasetId: "set", tableId: "a" })).toBe(
    widgetKey({ kind: "table", datasetId: "set", tableId: "a" }),
  );
  expect(widgetKey({ kind: "table", datasetId: "set", tableId: "b" })).not.toBe(
    widgetKey({ kind: "table", datasetId: "set", tableId: "a" }),
  );
});

it("follows a widget with the bound end of a desktop arrow, even with a damaged point", () => {
  const weekend = sampleCanvases[1]!.layout;
  const before = shownCards(weekend);
  const moved = shifted(before, before[0]!.id, -16, 0);
  const raw = sampleInk.elements[0]!;
  const scene = [{ ...raw, points: [null, ...raw.points] }];
  const end = (items: typeof moved | typeof before) =>
    inkScene(scene, items, canvasFolder(weekend.id))[0]!.points.at(-1)!.x;
  expect(end(moved)).toBe(end(before) - 16);
});

it("offers each Document Collection, never its records or a Data Collection's engine files", () => {
  const file = (path: string) => ({ path, objectId: "id:" + path, page: path.endsWith(".md") });
  const files = [
    "Notes.md",
    "trip/Plan.md",
    "trip/Map.excalidraw",
    "trip/ticket.pdf",
    "Stops/collection.yaml",
    "Stops/Stop 1.md",
    "Stops/Stop 2.md",
    "Stops/photo.jpg",
    "work/Clients/collection.yaml",
    "work/Clients/Acme.md",
    "Inventory/dataset.json",
    "Inventory/schema.sql",
    "Inventory/operations.js",
    "Inventory/inventory.sqlite",
    "Inventory/notes/Readme.md",
    "draft/collection.yaml",
    "draft/Idea.md",
    "shared-with-me/Theirs.md",
  ].map(file);
  const choices = fileChoices(files, [
    { path: "Stops", name: "Delivery stops" },
    { path: "work/Clients", name: "Clients" },
  ]);
  expect(choices.map((c) => [c.source.kind === "file" && c.source.path, c.display])).toEqual([
    ["Notes.md", { kind: "page", name: "Notes" }],
    ["trip/Plan.md", { kind: "page", name: "Plan" }],
    ["trip/Map.excalidraw", { kind: "sketch", name: "Map" }],
    ["trip/ticket.pdf", { kind: "file", name: "ticket.pdf" }],
    ["Stops/collection.yaml", { kind: "list", name: "Delivery stops" }],
    ["Stops/photo.jpg", { kind: "file", name: "photo.jpg" }],
    ["work/Clients/collection.yaml", { kind: "list", name: "Clients" }],
    // Not a Document Collection the server reads, so it is not offered as one, and its Markdown stays pages.
    ["draft/Idea.md", { kind: "page", name: "Idea" }],
  ]);
  expect(choices[4]!.source).toEqual({
    kind: "file",
    path: "Stops/collection.yaml",
    objectId: "id:Stops/collection.yaml",
  });
  // Without the Document Collections, as after a failed read, records show as pages and no Collection is offered.
  expect(fileChoices(files, []).map((c) => c.source.kind === "file" && c.source.path)).toContain(
    "Stops/Stop 1.md",
  );
});

it("draws a carried card to a near edge or centre and meets it once through a wobble", () => {
  const starts = alignments(100, [{ start: 400, size: 301 }]);
  // Left to left, left to right, right to left, right to right, and centre to centre on a whole number.
  expect(starts).toEqual([400, 701, 300, 601, 501]);
  let held: number | null = null;
  let met = 0;
  const carry = (at: number, zoom: number) => {
    const next = aligned(at, starts, zoom, held);
    if (next !== null && next !== held) met++;
    held = next;
    return next;
  };
  expect(carry(380, 1)).toBeNull();
  for (const at of [393, 394, 393, 392, 394, 409]) carry(at, 1);
  expect(held).toBe(400);
  expect(met).toBe(1);
  expect(carry(411, 1)).toBeNull();
  // The reach is a distance on the screen: further on the canvas when zoomed out, nearer when zoomed in.
  expect(aligned(380, starts, 0.25, null)).toBe(400);
  expect(aligned(396, starts, 3, null)).toBeNull();
});

it("stops a glide while some of the canvas still shows, wherever it starts", () => {
  const content = { start: -100, size: 1000 };
  const [low, high] = glideRange(0, 400, content, 0.5);
  expect(low + 900 * 0.5).toBe(48);
  expect(high - 100 * 0.5).toBe(400 - 48);
  // Already dragged past the edge, it may stay there but not go further.
  expect(glideRange(900, 400, content, 0.5)).toEqual([low, 900]);
});
