import { expect, it } from "vitest";
import { AccessShareRow } from "@dohc/workspace-contracts/access";
import { readStoredRoster } from "@dohc/automation-executor/roster-listing";
import { createAccessIndex, createAccessQuery } from "./accessQuery";
import { parseReceivedInventory } from "../workspaces/receivedShareStore";
import { shareSubject } from "../renderer/workbench/shareSubject";

const grant = (id: string, patch: object = {}) => ({
  shareId: id,
  grantId: id,
  granterUserId: "owner",
  granterEmail: "owner@test.dev",
  recipientUserId: "friend",
  recipientEmail: "friend@test.dev",
  subjectName: "Notes",
  sharerName: null,
  generation: 1,
  status: "active" as const,
  selector: { paths: ["Notes"], versionId: null },
  access: "view" as const,
  ...patch,
});
const row = (id: string, patch: object = {}) =>
  AccessShareRow.parse({ ...grant(id, patch), kind: "share", via: "named" });
const listing = (grants = [grant("g")]) =>
  readStoredRoster({ grants, links: [], formerGrants: [], endedGrants: [] })!;
const ref = { kind: "path" as const, path: "Notes/a.md", versionId: null };
const input = (source = listing()) => ({
  observation: { listing: source, checkedAtMs: 100, freshness: "fresh" as const },
  recipientUserId: "owner",
  cursorScope: "account-attachment-1",
  ref,
  coverage: "granted" as const,
});

it("matches exact paths and slash-delimited ancestors once despite overlapping roots", () => {
  const index = createAccessIndex([
    row("a", { selector: { paths: ["Notes", "Notes/a.md"], versionId: null } }),
    row("b", { selector: { paths: ["Note"], versionId: null } }),
  ]);
  expect(index.forPath(ref).map((row) => row.grantId)).toEqual(["a"]);
  expect(index.forPath({ ...ref, path: "Notes-old/a.md" })).toEqual([]);
  expect(index.forPath({ ...ref, path: "Notes" }).map((row) => row.grantId)).toEqual(["a"]);
});
it.each([
  "Notes/.env",
  "Notes/.dohc/state",
  "Notes/node_modules/x",
  "Notes/../.env",
  ".git/config",
])("excludes secret or untracked path %s", (path) => {
  expect(
    createAccessIndex([row("whole", { selector: { paths: [], versionId: "main" } })]).forPath({
      ...ref,
      path,
    }),
  ).toEqual([]);
});
it("pages more than 1,000 grants in immutable order and rejects damaged or foreign cursors", () => {
  const query = createAccessQuery(),
    source = listing(Array.from({ length: 1001 }, (_, n) => grant(String(n).padStart(4, "0"))));
  const base = input(source);
  let cursor: string | undefined;
  const ids: string[] = [];
  do {
    const page = query.answer({ ...base, cursor });
    ids.push(...page.rows.map((row) => (row.kind === "share" ? row.shareId : "")));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(ids).toEqual(Array.from({ length: 1001 }, (_, n) => String(n).padStart(4, "0")));
  const first = query.answer(base);
  for (const changed of [
    { cursorScope: "new-account" },
    { ref: { ...ref, path: "Notes/b.md" } },
    { observation: { ...base.observation, listing: listing() } },
  ]) {
    expect(query.answer({ ...base, ...changed, cursor: first.nextCursor! })).toMatchObject({
      freshness: "unknown",
      unknownReason: "changed",
      coverage: { complete: false },
      rows: [],
    });
  }
  expect(query.answer({ ...base, cursor: "broken" })).toMatchObject({
    freshness: "unknown",
    unknownReason: "changed",
  });
});
it("labels historical coverage and never turns missing observations into an absence claim", () => {
  const query = createAccessQuery();
  expect(
    query.answer({
      ...input(),
      observation: { listing: null, checkedAtMs: null, freshness: "unknown" },
    }),
  ).toMatchObject({
    rows: [],
    freshness: "unknown",
    unknownReason: "not-listed-yet",
    coverage: { complete: false },
  });
  expect(
    query.answer({
      ...input(),
      observation: { listing: listing(), checkedAtMs: 100, freshness: "stale" },
    }),
  ).toMatchObject({
    rows: [{ shareId: "g" }],
    checkedAtMs: 100,
    freshness: "stale",
    coverage: { complete: true, observation: "interval" },
  });
  expect(query.answer({ ...input(), ref: { ...ref, path: "Other/file" } })).toMatchObject({
    rows: [],
    coverage: { kind: "granted", complete: true },
    freshness: "fresh",
  });
});
it("retains received Group validity and excludes secrets from the recipient's own answer", () => {
  const inventory = parseReceivedInventory({
    received: [
      {
        ...grant("received"),
        createdAtMs: 1,
        genericChatWritable: false,
        selector: { kind: "group", channelWireId: "group", paths: ["Notes"], versionId: null },
        access: "read-only",
        fileScope: "not-served",
        bearerUrl: "secret",
        credentials: "secret",
        shareCode: "secret",
        browserInvitationUrl: "secret",
      },
    ],
    removed: [],
  })!;
  expect(inventory.received[0]).toHaveProperty("fileScope", "not-served");
  const query = createAccessQuery(),
    base = {
      ...input(),
      observation: { inventory, checkedAtMs: 100, freshness: "fresh" as const },
      recipientUserId: "recipient",
      coverage: "received-own-grant" as const,
      shareId: "received",
    };
  expect(query.answer(base).rows).toEqual([]);
  const answer = query.answer({ ...base, ref: { kind: "chat", channelWireId: "group" } });
  expect(answer.rows[0]).toMatchObject({ recipientUserId: "recipient", via: "received" });
  expect(JSON.stringify(answer)).not.toMatch(/secret|bearer|credential|Invitation|shareCode/);
});
it("pages the account's full received inventory but confines an object's answer to its own share", () => {
  const inventory = parseReceivedInventory({
    received: Array.from({ length: 1001 }, (_, n) => ({
      ...grant(String(n).padStart(4, "0")),
      createdAtMs: 1,
      genericChatWritable: false,
    })),
    removed: [],
  })!;
  const query = createAccessQuery(),
    base = {
      ...input(),
      observation: { inventory, checkedAtMs: 100, freshness: "fresh" as const },
      recipientUserId: "recipient",
      ref: null,
      coverage: "received-account" as const,
    };
  let cursor: string | undefined;
  const ids: string[] = [];
  do {
    const page = query.answer({ ...base, cursor });
    ids.push(...page.rows.map((row) => (row.kind === "share" ? row.shareId : "")));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(ids).toHaveLength(1001);
  expect(new Set(ids).size).toBe(1001);
  expect(
    query.answer({ ...base, ref, coverage: "received-own-grant", shareId: "0002" }).rows,
  ).toMatchObject([{ shareId: "0002" }]);
  const first = query.answer(base);
  expect(
    query.answer({ ...base, recipientUserId: "other-account", cursor: first.nextCursor! })
      .freshness,
  ).toBe("unknown");
});
it("lists a received canvas once, by its title, with its Room folded in", () => {
  const folder = "canvas-11111111-2222-4333-8444-555555555555";
  const inventory = parseReceivedInventory({
    received: [
      {
        ...grant("canvas"),
        subjectName: "Print fair",
        selector: { paths: [folder], versionId: null },
        access: "comment",
        roomShareId: "room",
        createdAtMs: 1,
        genericChatWritable: false,
      },
      {
        ...grant("room"),
        subjectName: "Print fair",
        selector: { kind: "chat", channelWireId: "room-wire" },
        access: "read-write",
        createdAtMs: 1,
        genericChatWritable: false,
      },
      { ...grant("notes"), createdAtMs: 1, genericChatWritable: false },
    ],
    removed: [],
  })!;
  const rows = createAccessQuery()
    .answer({
      ...input(),
      observation: { inventory, checkedAtMs: 100, freshness: "fresh" as const },
      recipientUserId: "recipient",
      ref: null,
      coverage: "received-account" as const,
    })
    .rows.filter((row): row is AccessShareRow => row.kind === "share");
  const shown = rows;
  expect(shown.map((row) => row.shareId)).toEqual(["canvas", "notes"]);
  expect(shareSubject(shown[0]!)).toMatchObject({ name: "Print fair", path: folder });
  expect(shareSubject(shown[1]!).name).toBe("Notes");
});
it("folds a received canvas's Room into it before paging, wherever each falls", () => {
  const folder = "canvas-11111111-2222-4333-8444-555555555555";
  const inventory = parseReceivedInventory({
    received: [
      // The Room sorts first and its canvas last, a page apart.
      {
        ...grant("a-room"),
        selector: { kind: "chat", channelWireId: "room-wire" },
        access: "read-write",
        createdAtMs: 1,
        genericChatWritable: false,
      },
      ...Array.from({ length: 100 }, (_, n) => ({
        ...grant(`b-${String(n).padStart(3, "0")}`),
        createdAtMs: 1,
        genericChatWritable: false,
      })),
      {
        ...grant("z-canvas"),
        selector: { paths: [folder], versionId: null },
        access: "comment",
        roomShareId: "a-room",
        createdAtMs: 1,
        genericChatWritable: false,
      },
    ],
    removed: [],
  })!;
  const query = createAccessQuery(),
    base = {
      ...input(),
      observation: { inventory, checkedAtMs: 100, freshness: "fresh" as const },
      recipientUserId: "recipient",
      ref: null,
      coverage: "received-account" as const,
    };
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = query.answer({ ...base, cursor });
    pages.push(page.rows.map((row) => (row.kind === "share" ? row.shareId : "")));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(pages.map((page) => page.length)).toEqual([100, 1]);
  expect(pages.flat()).not.toContain("a-room");
  expect(pages.at(-1)).toEqual(["z-canvas"]);
  // The Room's own row still answers a question about the Room.
  expect(
    query.answer({ ...base, coverage: "received-own-grant", shareId: "a-room" }).rows,
  ).toMatchObject([{ shareId: "a-room" }]);
});
it("excludes revoked named grants, former automation writers and ended links from object matching", () => {
  const revoked = grant("former", { status: "revoked", access: "edit" });
  const plain = grant("plain", { status: "revoked" });
  const { selector: _selector, access: _access, ...ended } = plain;
  const source = readStoredRoster({
    grants: [grant("active")],
    formerGrants: [{ grant: revoked, automationsGeneration: 1 }],
    endedGrants: [ended],
    links: [
      {
        grant: grant("ended-link", { recipientUserId: null, recipientEmail: null }),
        ended: true,
        automationsGeneration: 1,
      },
    ],
  })!;
  const query = createAccessQuery();
  expect(query.answer(input(source)).rows).toMatchObject([{ shareId: "active" }]);
  const sharing = query.answer({ ...input(source), ref: null });
  expect(
    sharing.rows.map((row) => (row.kind === "share" ? [row.shareId, row.status] : [])),
  ).toEqual([
    ["active", "active"],
    ["ended-link", "revoked"],
    ["former", "revoked"],
    ["plain", "revoked"],
  ]);
  const index = createAccessIndex([
    row("active", { selector: { kind: "chat", channelWireId: "channel" }, access: "read-only" }),
    row("revoked", {
      status: "revoked",
      selector: { kind: "chat", channelWireId: "channel" },
      access: "read-only",
    }),
  ]);
  expect(index.forChat("channel").map((row) => row.shareId)).toEqual(["active"]);
});

it("reports unreadable when a stored roster cannot establish grants", () => {
  const source = { ...listing(), grants: null, problem: { kind: "unusable-listing" as const } };
  expect(createAccessQuery().answer(input(source))).toMatchObject({
    unknownReason: "unreadable",
    rows: [],
  });
});

it("names the canvas share that brings a received list's records", () => {
  const selector = { paths: ["canvas-1"], versionId: null, collections: ["Tasks"] };
  const inventory = parseReceivedInventory({
    received: [{ ...grant("canvas", { selector }), createdAtMs: 1, genericChatWritable: false }],
    removed: [],
  })!;
  const reached = (path: string) =>
    createAccessQuery().answer({
      ...input(),
      observation: { inventory, checkedAtMs: 100, freshness: "fresh" },
      recipientUserId: "recipient",
      coverage: "received-own-grant",
      ref: { ...ref, path },
    }).rows.length;
  expect(reached("Tasks/a.md")).toBe(1);
  expect(reached("Tasks/automations.yaml")).toBe(0);
});

it("names who a canvas share brings a list's records to, until the list leaves its folder", () => {
  const selector = { paths: ["canvas-1"], versionId: null, collections: ["Tasks", "Contacts"] };
  const { rows } = createAccessQuery().answer({
    ...input(listing([grant("g", { selector, endedCollections: ["Contacts"] })])),
    ref: { ...ref, path: "Tasks/a.md" },
  });
  expect(rows).toEqual([expect.objectContaining({ selector, endedCollections: ["Contacts"] })]);
  const index = createAccessIndex([row("g", { selector, endedCollections: ["Contacts"] })]);
  const reached = (path: string) => index.forPath({ ...ref, path }).length;
  expect(reached("Tasks/collection.yaml")).toBe(1);
  expect(reached("canvas-1/Plan.md")).toBe(1);
  for (const path of ["Tasks/automations.yaml", "Tasks/photo.png", "Contacts/a.md", "Notes/a.md"])
    expect(reached(path), path).toBe(0);
});

it("counts an ended list inside the canvas's own folder as out of reach", () => {
  const selector = {
    paths: ["canvas-1"],
    versionId: null,
    collections: ["canvas-1/Log", "canvas-1/Log/Open"],
  };
  const index = createAccessIndex([row("g", { selector, endedCollections: ["canvas-1/Log"] })]);
  const reached = (path: string) => index.forPath({ ...ref, path }).length;
  expect(reached("canvas-1/Log/a.md")).toBe(0);
  expect(reached("canvas-1/Log/Open/a.md")).toBe(1);
  expect(reached("canvas-1/Logbook.md")).toBe(1);
});
