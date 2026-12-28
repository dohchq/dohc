import { ArrangeCanvas, arrangeCanvas } from "@dohc/workspace-contracts/canvas";
import { expect, it } from "vitest";
import { A, B, version } from "../server/testApps";
import {
  additions,
  appChoices,
  approvedNow,
  changes,
  fileChoices,
  place,
  placedKeys,
  shifted,
  webChoice,
  widgetKey,
} from "./arrangement";
import { shownCards } from "./connected/model";
import { sampleCanvases } from "./sample";

const home = "https://home.example.com";
const { layout, markerFile } = sampleCanvases[0]!;
const cards = shownCards(layout);

it("distinguishes a table, a numeric key (including zero), and a text key in both drafts and saved widgets", () => {
  const table = { kind: "table", datasetId: "design", tableId: "decisions" } as const;
  const display = { kind: "record", table: "Decisions", name: "Keep the caption" } as const;
  const draft = place([], { source: { ...table, recordId: 0 }, display }, "draft");
  const saved = [0, 1].map((i) => ({
    bounds: draft.bounds,
    z: i,
    id: "saved-" + i,
    reference: "ref" + i,
  }));
  const keys = placedKeys([draft, ...saved], (ref) => ({
    ...table,
    kind: "record",
    name: display.table,
    recordId: ref === "ref0" ? 1 : "1",
  }));
  expect(keys.size).toBe(3);
  expect(keys.has(widgetKey(table)!)).toBe(false);
  for (const recordId of [0, 1, "1"])
    expect(keys.has(widgetKey({ ...table, recordId })!)).toBe(true);
  expect(additions([draft])[0]?.source).toEqual({ ...table, recordId: 0 });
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
