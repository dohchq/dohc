// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newCanvas, type Card } from "@dohc/workspace-contracts/canvas";
import type { BrowserCanvases } from "@dohc/workspace-contracts/canvas-view";
import "./OwnerCanvas";
import "./MemberLivePage";
import WorkspaceApp from "./WorkspaceApp";
import { liveSession } from "./liveTesting";
import { memberDocument, openMemberPage } from "./memberLive";
import { navigate } from "./navigate";
import { jsonResponse, setControlValue, settle, stubDialogs, stubLayout } from "./testing";
import { ownerCanvasPath, ownerPagePath, workspaceTarget } from "./workspaceTarget";

// A list change in the owner's own home, from the moment it's submitted until the server confirms it: what the open
// page keeps, what it sends again, and what it never shows or sends under another account.

vi.mock("./memberLive", () => ({
  openMemberPage: vi.fn(),
  memberPageReady: vi.fn(),
  memberDocument: vi.fn(),
}));

const HOME = "home-1",
  TRIP = "11111111-1111-4111-8111-111111111111",
  WORK = "22222222-2222-4222-8222-222222222222",
  BUDGET = "c".repeat(43),
  PLAN = "d".repeat(43),
  FIRST = "1".repeat(64),
  RESTORED = "2".repeat(64);
const LOST = "Kept only while this page stays open.";

const PLANS = {
  tableId: "plans",
  name: "Plans",
  primaryFieldId: "item",
  canCreate: true,
  canDelete: true,
  fields: [{ fieldId: "item", name: "Plan", type: "text", editable: true, reversible: true }],
  createFields: [{ fieldId: "item", name: "Plan", type: "text" }],
};

type Write = {
  operation: string;
  idempotencyKey: string;
  recordId?: string | number;
  fieldId?: string;
  value?: unknown;
  values?: Record<string, unknown>;
  expectedVersion?: number;
  history?: string;
};
type Row = { id: string | number; version: number; values: Record<string, unknown> };
/** How the server treats the next write: as usual, never reaching it, or saving it and losing the answer. */
type Fate = "lost-request" | "lost-answer" | "held" | "held-refusal" | "held-lost" | object;

let host: HTMLDivElement,
  root: Root,
  narrow: boolean,
  user: { id: string; name: string } | null,
  sessionFails: boolean,
  signOutFails: boolean,
  canvases: string[],
  rows: Row[],
  nextCursor: unknown,
  history_: string | undefined,
  /** What the rows' own answer names, when it differs from the rules. */
  rowsHistory: (() => string | undefined) | null,
  receipts: Map<string, object>,
  lookupStatus: number,
  writes: Write[],
  fates: Fate[],
  listFails: boolean | 404,
  /** Holds the next answer from this path until `letGo`. */
  heldPath: string | null,
  letGo: (() => void) | null,
  replaced: boolean,
  denyRows: boolean | 404,
  denyCreates: boolean,
  supportsDeletion: unknown,
  newRules: boolean,
  createField: "original" | "removed" | "renamed",
  labelField: "relation" | "attachment" | null,
  manyRelations: boolean,
  refreshedLabel: string | undefined,
  twoTables: boolean,
  otherList: boolean,
  plansOnly: boolean,
  itemOnly: boolean,
  /** Trip shows its list twice, and Work shows a page. */
  twoWidgets: boolean,
  withPage: boolean,
  release: (() => void) | null;

function apply(write: Write): object {
  // As the server does it: a change names the history it was made in, and a key answers once.
  if (write.history !== undefined && write.history !== history_) return { historyChanged: true };
  const before = receipts.get(write.idempotencyKey);
  if (before) return before;
  let answer: object;
  if (write.operation === "collectionCreate") {
    const id = `row-${rows.length + 1}`;
    rows = [...rows, { id, version: 1, values: write.values! }];
    answer = { saved: { id, version: 1 } };
  } else if (write.operation === "collectionDelete") {
    rows = rows.filter((row) => row.id !== write.recordId);
    answer = { saved: {} };
  } else {
    const row = rows.find((each) => each.id === write.recordId);
    if (!row) return { refused: { code: "not_found", message: "Gone." } };
    if (row.version !== write.expectedVersion)
      return { refused: { code: "stale_record", message: "Changed." } };
    const priorValue = row.values[write.fieldId!];
    const next = {
      ...row,
      version: row.version + 1,
      values: { ...row.values, [write.fieldId!]: write.value },
    };
    rows = rows.map((each) => (each === row ? next : each));
    answer = { saved: { version: next.version, priorValue } };
  }
  receipts.set(write.idempotencyKey, answer);
  return answer;
}

const never = (signal: AbortSignal | null | undefined) =>
  new Promise<Response>((_, reject) =>
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
  );

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (String(input).endsWith("/api/named/collection-attachment/upload"))
    return jsonResponse({ ok: true, result: { file: { fileId: "receipt-id" } } });
  const url = new URL(String(input), "https://share.test"),
    body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  const canvas = (id: string): NonNullable<BrowserCanvases["canvas"]> => ({
    layout: {
      ...newCanvas(id === TRIP ? "Trip" : "Work", id),
      cards:
        id === TRIP
          ? [
              {
                id: "00000000-0000-4000-8000-000000000001",
                reference: BUDGET,
                z: 1,
                bounds: { x: 0, y: 0, width: 600, height: 400 },
              } as Card,
              ...(twoWidgets
                ? [
                    {
                      id: "00000000-0000-4000-8000-000000000002",
                      reference: twoTables ? PLAN : BUDGET,
                      z: 2,
                      bounds: { x: 0, y: 500, width: 600, height: 400 },
                    } as Card,
                  ]
                : []),
            ]
          : withPage
            ? [
                {
                  id: "00000000-0000-4000-8000-000000000003",
                  reference: PLAN,
                  z: 1,
                  bounds: { x: 0, y: 0, width: 600, height: 400 },
                } as Card,
              ]
            : [],
    },
    objectId: "object-canvas",
    revision: "f".repeat(64),
    hasDrawing: false,
    room: null,
    references:
      id === TRIP
        ? {
            [BUDGET]: {
              kind: "collection",
              datasetId: "budget",
              tableId: "costs",
              name: "Trip budget",
            },
            [PLAN]: {
              kind: "collection",
              datasetId: otherList ? "other" : "budget",
              tableId: "plans",
              name: "Plans",
            },
          }
        : withPage
          ? {
              [PLAN]: {
                kind: "file",
                path: "trip/plan.md",
                objectId: "object-plan",
                blobSha256: "a".repeat(64),
                contentKind: "text",
              },
            }
          : {},
  });
  const reads = (body.operation as string | undefined) ?? url.pathname;
  if (heldPath === reads) {
    heldPath = null;
    // The server has decided by now, and only its answer is slow.
    const decided = await answer(input, init);
    await new Promise<void>((resolve) => (letGo = resolve));
    return decided;
  }
  switch (url.pathname) {
    case "/api/account/session":
      return sessionFails ? jsonResponse({ ok: false }, 503) : jsonResponse({ user });
    case "/api/account/sign-in":
      user = { id: "ana", name: "Ana" };
      return jsonResponse({ ok: true });
    case "/api/account/sign-out":
      if (signOutFails) return jsonResponse({ ok: false }, 503);
      user = null;
      return jsonResponse({ ok: true });
    case "/api/named/canvases": {
      if (user?.id !== "ana") return jsonResponse({ ok: false }, 404);
      const asked = body.canvasId as string | undefined,
        id = asked ? (canvases.includes(asked) ? asked : null) : (canvases[0] ?? null);
      return jsonResponse({
        ok: true,
        userId: "ana",
        workspaceId: HOME,
        cursor: 7,
        epochLogFloor: 0,
        canvases: canvases.map((each) => ({
          id: each,
          title: each === TRIP ? "Trip" : "Work",
          status: "ready" as const,
        })),
        canvas: id ? canvas(id) : null,
      } satisfies BrowserCanvases);
    }
    case "/api/view/current":
      return jsonResponse({
        ok: true,
        access: "edit",
        reach: "all",
        subjectName: "Trips",
        effectiveSelector: { paths: [], versionId: null, wholeWorkspace: true },
        lastSettledKnown: false,
        lastSettledAtMs: null,
        files: [],
        nextCursor: 7,
        epochLogFloor: 0,
      });
    case "/api/view/log":
      return url.searchParams.has("hold")
        ? never(init?.signal)
        : jsonResponse({ ops: [], nextCursor: 7, hasMore: false, epochLogFloor: 0 });
    case "/api/named-chat/channels":
      return jsonResponse({
        shareId: `owner:${HOME}`,
        userId: "ana",
        maxPostBytes: 9000,
        maxBodyBytes: 8000,
        moderates: true,
        channels: [],
      });
    case "/api/named-chat/wakes":
      return jsonResponse({ ...body, wakes: [] });
    case "/api/named/collections": {
      const { operation, args } = body as { operation: string; args: Record<string, unknown> };
      if (user?.id !== "ana") return jsonResponse({ ok: false }, 401);
      if (operation === "collections")
        return jsonResponse({
          ok: true,
          result: { collections: [{ datasetId: "budget", name: "Trip budget" }], nextCursor: null },
        });
      const named = (value: string | undefined) => (value === undefined ? {} : { history: value });
      if (operation === "collection") {
        if (listFails === 404) return jsonResponse({ ok: false }, 404);
        if (listFails) throw new TypeError("fetch failed");
        const replacement = itemOnly
          ? { ...PLANS, tableId: "costs" }
          : plansOnly || replaced
            ? PLANS
            : null;
        return jsonResponse({
          ok: true,
          result: {
            datasetId: args.datasetId,
            name: "Trip budget",
            supportsDeleteHistory: supportsDeletion,
            revision: replaced || newRules ? 2 : 1,
            revisionSha256: (replaced || newRules ? "b" : "a").repeat(64),
            ...named(history_),
            tables: replacement
              ? [replacement]
              : [
                  {
                    tableId: "costs",
                    name: "Costs",
                    primaryFieldId: "item",
                    canCreate: !denyCreates,
                    canDelete: true,
                    fields: [
                      ...(labelField
                        ? [
                            {
                              fieldId: "detail",
                              name: "Detail",
                              type: labelField,
                              ...(labelField === "relation"
                                ? { relation: { many: manyRelations } }
                                : {}),
                              editable: true,
                              reversible: false,
                            },
                          ]
                        : []),
                      {
                        fieldId: "item",
                        name: "Item",
                        type: "text",
                        editable: true,
                        reversible: true,
                      },
                      {
                        fieldId: "amount",
                        name: "Amount",
                        type: "number",
                        editable: true,
                        reversible: true,
                      },
                    ],
                    createFields: denyCreates
                      ? []
                      : createField === "removed"
                        ? [{ fieldId: "other", name: "Cost", type: "text" }]
                        : [
                            {
                              fieldId: "item",
                              name: createField === "renamed" ? "Price code" : "Item",
                              type: "text",
                            },
                            { fieldId: "amount", name: "Amount", type: "number" },
                            ...(labelField === "relation"
                              ? [
                                  {
                                    fieldId: "detail",
                                    name: "Detail",
                                    type: "relation",
                                    relation: { many: manyRelations },
                                  },
                                ]
                              : []),
                          ],
                  },
                  ...(twoTables ? [PLANS] : []),
                ],
          },
        });
      }
      if (operation === "collectionRelationOptions")
        return jsonResponse({
          ok: true,
          result: {
            options: [
              { value: "person-id", label: refreshedLabel ?? "Maya" },
              { value: "other-id", label: "Ana" },
            ],
            nextCursor: null,
          },
        });
      if (operation === "collectionRecords" && denyRows === 404)
        return jsonResponse({ ok: false }, 404);
      if (operation === "collectionRecords" && denyRows)
        return jsonResponse({ ok: true, result: { status: "refused", reason: "no-read" } });
      if (operation === "collectionRecords")
        return jsonResponse({
          ok: true,
          result: {
            status: "ready",
            ...named(rowsHistory ? rowsHistory() : history_),
            rows:
              args.recordId !== undefined ? rows.filter((row) => row.id === args.recordId) : rows,
            nextCursor: args.after ? null : nextCursor,
            files: {},
            ...(refreshedLabel
              ? { relations: { detail: { [JSON.stringify("person-id")]: refreshedLabel } } }
              : {}),
          },
        });
      if (operation === "collectionSaved")
        return lookupStatus === 200
          ? jsonResponse({ ok: true, result: { saved: receipts.has(String(args.idempotencyKey)) } })
          : jsonResponse({ ok: false }, lookupStatus);
      const write = { operation, ...args } as Write;
      writes.push(write);
      const fate = fates.shift();
      if (fate === "lost-request") throw new TypeError("fetch failed");
      if (fate === "held" || fate === "held-refusal" || fate === "held-lost")
        await new Promise<void>((resolve, reject) => {
          release = resolve;
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      if (fate === "held-refusal")
        return jsonResponse({
          ok: true,
          result: { refused: { code: "invalid", message: "Too much." } },
        });
      if (fate && typeof fate === "object") {
        if ("status" in fate) return jsonResponse({ ok: false }, fate.status as number);
        return jsonResponse({ ok: true, result: fate });
      }
      const result = apply(write);
      if (fate === "lost-answer" || fate === "held-lost") throw new TypeError("fetch failed");
      return jsonResponse({ ok: true, result });
    }
  }
  if (url.pathname.startsWith("/api/view/blob/"))
    return new Response("Leave at nine.", { headers: { "content-type": "text/plain" } });
  throw Error(`Unexpected ${url.pathname}`);
}

beforeEach(stubDialogs);
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  narrow = false;
  user = { id: "ana", name: "Ana" };
  sessionFails = signOutFails = listFails = false;
  canvases = [TRIP, WORK];
  rows = [
    { id: "hotel", version: 4, values: { item: "Hotel", amount: 960 } },
    { id: "train", version: 2, values: { item: "Train", amount: 80 } },
  ];
  nextCursor = null;
  history_ = FIRST;
  rowsHistory = null;
  receipts = new Map();
  lookupStatus = 200;
  writes = [];
  fates = [];
  release = letGo = heldPath = null;
  replaced = twoTables = otherList = twoWidgets = withPage = false;
  denyRows = denyCreates = false;
  supportsDeletion = true;
  newRules = false;
  createField = "original";
  labelField = null;
  manyRelations = false;
  refreshedLabel = undefined;
  itemOnly = plansOnly = false;
  visible("visible");
  stubLayout(() => narrow);
  vi.stubGlobal("fetch", vi.fn(answer));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function visible(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}
const sleep = async () => {
  visible("hidden");
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
};
const wake = async () => {
  visible("visible");
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
};
const focus = () => act(async () => void window.dispatchEvent(new Event("focus")));

const text = () => document.body.textContent!;
const shows = (words: string) => settle(() => text().includes(words));
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll("button")].find(
    (each) => each.getAttribute("aria-label") === name || each.textContent === name,
  );
const press = async (name: string, within?: ParentNode) => {
  await settle(() => button(name, within) !== undefined);
  await act(async () => button(name, within)!.click());
};
const dialog = () => document.querySelector("dialog");
const asked = () => settle(() => dialog() !== null);
const slot = () =>
  host.querySelector('[aria-label="Unsent list changes"], [aria-label="List changes"]');
const cards = () => host.querySelector("section.cv-card")!;

async function open(path: string) {
  history.replaceState(null, "", path);
  const target = workspaceTarget(location.pathname, location.search)!;
  await act(async () => root.render(<WorkspaceApp target={target} />));
}
const openTrip = async () => {
  await open(ownerCanvasPath(HOME, TRIP));
  await settle(() => button("Edit Amount: 960") !== undefined);
};
const goTo = async (name: "Trip" | "Work") => {
  await press(name, host.querySelector(".cv-tabs")!);
  await settle(() => host.querySelector("h1")?.textContent === name);
  if (name === "Trip") await settle(() => host.querySelector("table") !== null);
};
async function edit(value: string, cell = "Edit Amount: 960") {
  await press(cell);
  setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, value);
  await act(async () => host.querySelector<HTMLFormElement>(".named-cell-editor")!.requestSubmit());
}
async function fill(item: string) {
  setControlValue(host.querySelector<HTMLTextAreaElement>(".named-create-form textarea")!, item);
  await act(async () => host.querySelector<HTMLFormElement>(".named-create-form")!.requestSubmit());
}
async function add(item: string) {
  await press("New record");
  await fill(item);
}
const items = () => rows.map((row) => row.values.item);
const leaving = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

async function unconfirmedChange() {
  await openTrip();
  fates = ["lost-request"];
  await edit("1010");
  await shows("dohc could not confirm this change.");
}

describe("moving to another canvas and back", () => {
  it.each(["lost-request", "lost-answer"] as const)(
    "keeps an edit after a %s, and Try again saves it once",
    async (fate) => {
      await openTrip();
      fates = [fate];
      await edit("1010");
      await shows("dohc could not confirm this change.");
      expect(text()).toContain(LOST);
      await goTo("Work");
      expect(slot()!.textContent).toContain("Trip budget");
      expect(slot()!.textContent).toContain("1010");
      expect(slot()!.textContent).toContain(LOST);
      await goTo("Trip");
      await settle(() => slot() === null);
      await press("Try again");
      await settle(() => button("Edit Amount: 1010") !== undefined);
      expect(writes.map((write) => write.idempotencyKey)).toEqual([
        writes[0]!.idempotencyKey,
        writes[0]!.idempotencyKey,
      ]);
      expect(rows[0]).toMatchObject({ version: 5, values: { amount: 1010 } });
      expect(text()).not.toContain(LOST);
    },
  );

  it.each(["lost-request", "lost-answer"] as const)(
    "keeps a new record after a %s, and Try again adds it once",
    async (fate) => {
      await openTrip();
      fates = [fate];
      await add("Ferry");
      await shows("dohc could not confirm this change.");
      await goTo("Work");
      await press("Try again", slot()!);
      await settle(() => slot() === null);
      expect(items()).toEqual(["Hotel", "Train", "Ferry"]);
      expect(writes[1]).toEqual(writes[0]);
      await goTo("Trip");
      await settle(() => button("Edit Item: Ferry") !== undefined);
    },
  );

  it.each(["Try again", "Discard"])(
    "keeps the saved confirmation after %s until OK",
    async (action) => {
      await openTrip();
      fates = ["lost-answer", { rulesChanged: true }];
      await add("Ferry");
      await shows("dohc could not confirm this change.");
      await goTo("Work");
      await press(action, slot()!);
      if (action === "Discard") await press("Discard", dialog()!);
      await shows("This record had already saved. Removing this copy doesn't delete it.");
      expect(button("Add again", slot()!)).toBeUndefined();
      await press("OK", slot()!);
      await settle(() => slot() === null);
      expect(items()).toEqual(["Hotel", "Train", "Ferry"]);
    },
  );

  it.each([200, 503])("a delayed Discard (%s) leaves the next draft alone", async (status) => {
    twoTables = true;
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    fates = ["lost-request", { rulesChanged: true }];
    await add("Ferry");
    await press("Try again");
    await press("Add again");
    heldPath = "collectionSaved";
    lookupStatus = status;
    await press("Discard");
    await press("Discard", dialog()!);
    await shows("Checking whether this saved…");
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Table"]')!;
    await act(async () => {
      select.value = "plans";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await press("New record");
    const draft = () => host.querySelector<HTMLTextAreaElement>(".named-create-form textarea");
    setControlValue(draft()!, "Keep the tickets");
    await act(async () => letGo!());
    expect(draft()?.value).toBe("Keep the tickets");
    expect(writes).toHaveLength(2);
  });

  it.each(["Edit", "Delete", "Undo"])(
    "a receipt refresh never moves %s to the replacement table",
    async (action) => {
      await open(ownerPagePath(HOME));
      await press("Trip budget");
      fates = ["lost-answer"];
      await add("Ferry");
      heldPath = "collectionSaved";
      await press("Discard");
      await press("Discard", dialog()!);
      await shows("Checking whether this saved…");
      if (action === "Edit") {
        await press("Edit Amount: 960");
        setControlValue(
          host.querySelector<HTMLInputElement>(".named-cell-editor input")!,
          "001.60",
        );
      } else if (action === "Delete") {
        await press("Delete");
        expect(button("Confirm delete")).toBeDefined();
      } else {
        await edit("1010");
        await settle(() => !!button("Undo"));
      }
      replaced = true;
      await act(async () => letGo!());
      await shows("This record had already saved.");
      expect(button("Save")).toBeUndefined();
      expect(button("Confirm delete")).toBeUndefined();
      expect(button("Undo")).toBeUndefined();
      if (action === "Edit") expect(text()).toContain("001.60");
      expect(writes).toHaveLength(action === "Undo" ? 2 : 1);
    },
  );

  it("never redirects another draft when a receipt refresh removes its table", async () => {
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    fates = ["lost-answer"];
    await add("Ferry");
    heldPath = "collectionSaved";
    await press("Discard");
    await press("Discard", dialog()!);
    await shows("Checking whether this saved…");
    await press("New record");
    setControlValue(
      host.querySelector<HTMLTextAreaElement>(".named-create-form textarea")!,
      "Keep the tickets",
    );
    plansOnly = true;
    await act(async () => letGo!());
    expect(button("Save record")).toBeUndefined();
    expect(text()).toContain("Keep the tickets");
    expect(writes).toHaveLength(1);
    await press("Cancel");
    expect(host.querySelector(".named-create-form")).toBeNull();
  });

  it("keeps the saved message visible while another draft can only be copied", async () => {
    await openTrip();
    fates = ["lost-answer"];
    await add("Ferry");
    heldPath = "collectionSaved";
    await press("Discard");
    await press("Discard", dialog()!);
    await shows("Checking whether this saved…");
    await press("New record");
    setControlValue(
      host.querySelector<HTMLTextAreaElement>(".named-create-form textarea")!,
      "Keep the tickets",
    );
    itemOnly = true;
    await act(async () => letGo!());
    expect(text()).toContain("Keep the tickets");
    expect(text()).toContain("This record had already saved.");
    expect(button("Save record")).toBeUndefined();
    await press("OK");
    expect(text()).not.toContain("This record had already saved.");
    expect(text()).toContain("Keep the tickets");
    expect(writes).toHaveLength(1);
  });

  it("locks an open form while checking, then keeps the saved message through a failed refresh", async () => {
    await openTrip();
    fates = ["lost-request", { rulesChanged: true }];
    await add("Ferry");
    await press("Try again");
    await press("Add again");
    receipts.set(writes[0]!.idempotencyKey, {});
    heldPath = "collectionSaved";
    await press("Discard");
    await press("Discard", dialog()!);
    await shows("Checking whether this saved…");
    const form = host.querySelector<HTMLFormElement>(".named-create-form")!;
    expect(form.querySelector("textarea")!.disabled).toBe(true);
    await act(async () => form.requestSubmit());
    expect(writes).toHaveLength(2);
    listFails = true;
    await act(async () => letGo!());
    await shows("This record had already saved.");
    expect(form.querySelector("textarea")!.disabled).toBe(true);
    expect(text()).not.toContain("sent or discarded elsewhere");
    await press("OK");
    await settle(() => !host.querySelector(".named-create-form"));
  });

  it("keeps retry available when the server is busy, and supports a proxy without receipt reads", async () => {
    await openTrip();
    fates = ["lost-request", { rulesChanged: true }, { rulesChanged: true }];
    await add("Ferry");
    lookupStatus = 503;
    await press("Try again");
    await shows("dohc could not confirm this change.");
    expect(button("Add again")).toBeUndefined();
    const sessions = () =>
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/api/account/session"))
        .length;
    const before = sessions();
    lookupStatus = 404;
    await press("Try again");
    await shows("This may already be in the list.");
    expect(sessions()).toBe(before);
    lookupStatus = 503;
    await press("Discard");
    await press("Discard", dialog()!);
    await settle(() => !text().includes("Ferry"));
  });

  it("drops an old receipt answer when another account signs in while the page is hidden", async () => {
    await openTrip();
    fates = ["lost-answer", { historyChanged: true }];
    await add("Ferry");
    heldPath = "collectionSaved";
    await press("Try again");
    await shows("Checking whether this saved…");
    await sleep();
    user = { id: "lee", name: "Lee" };
    await wake();
    await shows("This browser is now signed in as Lee.");
    await act(async () => letGo!());
    expect(text()).not.toContain("Ferry");
    expect(text()).not.toContain("This record had already saved.");
  });

  it("keeps a change still being saved, and shows it saved on the way back", async () => {
    await openTrip();
    fates = ["held"];
    await edit("1010");
    await goTo("Work");
    expect(slot()!.textContent).toContain("Saving");
    await act(async () => release!());
    await settle(() => slot() === null);
    await goTo("Trip");
    await settle(() => button("Edit Amount: 1010") !== undefined);
    expect(writes).toHaveLength(1);
  });

  it("rereads a returning widget when an edit saves during its initial read", async () => {
    await openTrip();
    fates = ["held"];
    await edit("1010");
    await goTo("Work");
    heldPath = "collectionRecords";
    await press("Trip", host.querySelector(".cv-tabs")!);
    await settle(() => !!letGo);
    await act(async () => release!());
    await settle(() => slot() === null);
    await act(async () => letGo!());
    expect(button("Edit Amount: 1010")).toBeDefined();
    expect(button("Edit Amount: 960")).toBeUndefined();
    expect(writes).toHaveLength(1);
  });

  it("keeps a refused edit to change and send with a new key, never the same one again", async () => {
    await openTrip();
    fates = [{ refused: { code: "invalid", message: "Too much." } }];
    await edit("9999");
    await shows("Too much.");
    await goTo("Work");
    expect(slot()!.textContent).toContain("9999");
    expect(button("Try again", slot()!)).toBeUndefined();
    await goTo("Trip");
    await press("Edit");
    const input = host.querySelector<HTMLInputElement>(".named-cell-editor input")!;
    expect(input.value).toBe("9999");
    setControlValue(input, "1200");
    await press("Save");
    await settle(() => button("Edit Amount: 1200") !== undefined);
    expect(writes[1]!.idempotencyKey).not.toBe(writes[0]!.idempotencyKey);
  });

  it("asks only about typing that wasn't submitted", async () => {
    await unconfirmedChange();
    await press("Edit Amount: 80");
    setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, "90");
    await press("Work", host.querySelector(".cv-tabs")!);
    await asked();
    expect(dialog()!.textContent).toContain("Discard your unsaved changes?");
    await press("Discard", dialog()!);
    await settle(() => slot() !== null);
    expect(slot()!.textContent).toContain("1010");
    expect(slot()!.textContent).not.toContain("90");
  });

  it("stays on the canvas page when the last canvas goes away elsewhere, until nothing is kept", async () => {
    const moved = vi.spyOn(navigate, "replace").mockReturnValue();
    await unconfirmedChange();
    canvases = [];
    await act(async () => void window.dispatchEvent(new Event("online")));
    await settle(() => slot() !== null);
    expect(slot()!.textContent).toContain("1010");
    expect(moved).not.toHaveBeenCalled();
    await press("Discard", slot()!);
    await asked();
    await press("Discard", dialog()!);
    await settle(() => moved.mock.calls.length > 0);
    expect(moved).toHaveBeenCalledWith(ownerPagePath(HOME));
  });

  it("shows a change beside the canvas while its list is a closed preview on a phone", async () => {
    narrow = true;
    await open(ownerCanvasPath(HOME, TRIP));
    await press("Open Trip budget");
    fates = ["lost-request"];
    await edit("1010");
    await shows("dohc could not confirm this change.");
    expect(slot()).toBeNull();
    await act(async () => {
      history.replaceState(null, "");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await settle(() => slot() !== null);
    expect(button("Try again", slot()!)).toBeDefined();
  });
});

describe("one record at a time", () => {
  const pick = async (table: string) => {
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Table"]')!;
    await act(async () => {
      select.value = table;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };

  it("never opens a refused record in another table of the same list", async () => {
    twoTables = true;
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    await settle(() => button("Edit Amount: 960") !== undefined);
    fates = ["held-refusal"];
    await add("Ferry");
    await settle(() => release !== null);
    await pick("plans");
    await settle(() => button("Edit Plan: Hotel") !== undefined);
    await act(async () => release!());
    expect(host.querySelector(".named-create-form")).toBeNull();
    expect(button("Edit Plan: Hotel")).toBeDefined();
    await pick("costs");
    await shows("Too much.");
    expect(text()).toContain("Ferry");
  });

  it("opens no refused record in another table when reading its own then fails", async () => {
    twoTables = true;
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    await settle(() => button("Edit Amount: 960") !== undefined);
    fates = ["held-refusal"];
    await add("Ferry");
    await settle(() => release !== null);
    await pick("plans");
    await settle(() => button("Edit Plan: Hotel") !== undefined);
    heldPath = "collectionRecords";
    rowsHistory = () => RESTORED;
    await pick("costs");
    await settle(() => letGo !== null);
    await act(async () => release!());
    await act(async () => letGo!());
    rowsHistory = null;
    await press("Try again");
    await settle(() => button("Edit Plan: Hotel") !== undefined);
    expect(host.querySelector(".named-create-form")).toBeNull();
    await pick("costs");
    await shows("Too much.");
    expect(text()).toContain("Ferry");
  });

  it("lets a table choice stand when an earlier Load current row answers", async () => {
    twoTables = true;
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    await settle(() => button("Edit Amount: 960") !== undefined);
    rows[0] = { id: "hotel", version: 7, values: { item: "Hotel", amount: 500 } };
    await edit("1010");
    await shows("This row changed since it loaded.");
    history_ = RESTORED;
    heldPath = "collectionRecords";
    await press("Load current row");
    await settle(() => letGo !== null);
    const row = letGo!;
    letGo = null;
    heldPath = "collectionRecords";
    await pick("plans");
    await settle(() => letGo !== null);
    await act(async () => row());
    await act(async () => letGo!());
    await settle(() => button("Edit Plan: Hotel") !== undefined);
  });

  it("deletes no record from a question another widget's edit overtook", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await settle(() => button("Edit Amount: 960", second) !== undefined);
    await press("Delete", first);
    fates = ["lost-request"];
    await press("Edit Amount: 960", second);
    setControlValue(second!.querySelector<HTMLInputElement>(".named-cell-editor input")!, "1010");
    await act(async () =>
      second!.querySelector<HTMLFormElement>(".named-cell-editor")!.requestSubmit(),
    );
    await shows("dohc could not confirm this change.");
    expect(button("Confirm delete", first)!.disabled).toBe(true);
    expect(rows).toHaveLength(2);
  });

  it("closes an editor whose change was discarded beside the closed preview", async () => {
    narrow = true;
    await open(ownerCanvasPath(HOME, TRIP));
    await press("Open Trip budget");
    fates = [{ refused: { code: "invalid", message: "Too much." } }];
    await edit("9999");
    await settle(() => host.querySelector(".named-cell-editor") !== null);
    await act(async () => {
      history.replaceState(null, "");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await press("Discard", slot()!);
    await settle(() => slot() === null);
    await press("Open Trip budget");
    await settle(() => button("Edit Amount: 960") !== undefined);
    expect(text()).not.toContain("9999");
  });

  it("sends nothing for an edit discarded while the account was still being checked", async () => {
    await openTrip();
    heldPath = "/api/account/session";
    fates = ["lost-request"];
    await edit("1010");
    await shows("dohc could not confirm this change.");
    writes = [];
    await press("Edit Amount: 80");
    setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, "90");
    await focus();
    await press("Save");
    await press("Work", host.querySelector(".cv-tabs")!);
    await asked();
    await press("Discard", dialog()!);
    await settle(() => host.querySelector("h1")?.textContent === "Work");
    await act(async () => letGo!());
    await settle(() => slot() !== null);
    expect(slot()!.textContent).not.toContain("90");
    expect(writes).toEqual([]);
  });

  it("blocks another edit or a delete of a record whose change isn't settled, and no other record", async () => {
    await unconfirmedChange();
    expect(button("Edit Item: Hotel")!.disabled).toBe(true);
    expect(button("Edit Item: Train")!.disabled).toBe(false);
    const deletes = [...host.querySelectorAll("button")].filter(
      (each) => each.textContent === "Delete",
    );
    expect(deletes.map((each) => each.disabled)).toEqual([true, false]);
  });

  it("sends once however fast Try again is pressed", async () => {
    await openTrip();
    fates = ["lost-request", "held"];
    await edit("1010");
    await shows("dohc could not confirm this change.");
    const again = button("Try again")!;
    await act(async () => {
      again.click();
      again.click();
    });
    await settle(() => release !== null);
    await act(async () => release!());
    await settle(() => button("Edit Amount: 1010") !== undefined);
    expect(writes).toHaveLength(2);
  });

  it("asks to check the list before a record without a receipt is added again", async () => {
    await openTrip();
    fates = ["lost-request", { refused: { code: "invalid", message: "No." } }];
    await add("Ferry");
    await press("Try again");
    await shows("This may already be in the list. Check before adding it again.");
    expect(button("Try again")).toBeUndefined();
    await press("Add again");
    expect(host.querySelector<HTMLTextAreaElement>(".named-create-form textarea")!.value).toBe(
      "Ferry",
    );
    await press("Save record");
    await settle(() => writes.length === 3 && !text().includes(LOST));
    expect(writes[2]!.idempotencyKey).not.toBe(writes[0]!.idempotencyKey);
  });

  it("keeps today's words and Load current row when someone else changed the row first", async () => {
    await openTrip();
    rows[0] = { id: "hotel", version: 7, values: { item: "Hotel", amount: 500 } };
    await edit("1010");
    await shows("This row changed since it loaded.");
    await press("Load current row");
    await shows("It now says: 500");
    await press("Save");
    await settle(() => rows[0]!.values.amount === 1010);
    expect(writes[1]).toMatchObject({ expectedVersion: 7, value: 1010 });
  });
});

describe("the account", () => {
  const locked = () => host.querySelector("[inert] .cv-root") !== null;

  async function kept() {
    await unconfirmedChange();
    writes = [];
  }

  it.each(["comes back to the tab", "uses Back"])(
    "never shows or sends one account's change after another signs in and someone %s",
    async (how) => {
      await kept();
      if (how === "uses Back")
        await act(async () => void window.dispatchEvent(new Event("pagehide")));
      else await sleep();
      expect(text()).not.toContain("1010");
      user = { id: "lee", name: "Lee" };
      visible("visible");
      await act(async () => {
        if (how === "uses Back") window.dispatchEvent(new Event("pageshow"));
        else document.dispatchEvent(new Event("visibilitychange"));
      });
      await shows("This browser is now signed in as Lee.");
      expect(text()).not.toContain("1010");
      expect(text()).not.toContain("list changes");
      expect(leaving()).toBe(false);
      await press("Switch account");
      await settle(() => host.querySelector('input[type="password"]') !== null);
      expect(dialog()).toBeNull();
      expect(writes).toEqual([]);
    },
  );

  it.each(["Try again", "Sign out"])(
    "with two windows side by side, %s checks the account before it does anything",
    async (action) => {
      await kept();
      user = { id: "lee", name: "Lee" };
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        button(action)!.click();
      });
      await shows("This browser is now signed in as Lee.");
      expect(writes).toEqual([]);
      expect(dialog()).toBeNull();
      expect(user).toEqual({ id: "lee", name: "Lee" });
    },
  );

  it.each(["Save", "Save record"])("%s waits for the same check", async (name) => {
    await openTrip();
    await press(name === "Save" ? "Edit Amount: 960" : "New record");
    const input = host.querySelector<HTMLInputElement>(
      ".named-cell-editor input, .named-create-form textarea",
    )!;
    setControlValue(input, "1010");
    user = { id: "lee", name: "Lee" };
    await focus();
    await press(name);
    await shows("This browser is now signed in as Lee.");
    expect(writes).toEqual([]);
  });

  it("stays hidden when a check from before the page went out of view answers late", async () => {
    await kept();
    heldPath = "/api/account/session";
    await focus();
    await sleep();
    await act(async () => letGo!());
    expect(text()).not.toContain("1010");
    sessionFails = true;
    await wake();
    await shows("still in this tab");
    expect(text()).not.toContain("1010");
  });

  it("stays hidden, and sends nothing, when the page goes out of view during Try again", async () => {
    await kept();
    heldPath = "collection";
    await press("Try again");
    await settle(() => letGo !== null);
    await sleep();
    await act(async () => letGo!());
    expect(text()).not.toContain("1010");
    expect(writes).toEqual([]);
    await wake();
    await settle(() => button("Try again") !== undefined);
  });

  it("hides a change once a check in a visible window gets no answer", async () => {
    await kept();
    sessionFails = true;
    await focus();
    await shows("still in this tab");
    expect(text()).not.toContain("1010");
  });

  it.each(["comes back to the tab", "uses the window beside it"])(
    "takes an open question away when another account signed in and someone %s",
    async (how) => {
      await kept();
      await press("Sign out");
      await asked();
      if (how === "comes back to the tab") await sleep();
      user = { id: "lee", name: "Lee" };
      if (how === "comes back to the tab") await wake();
      else await focus();
      await shows("This browser is now signed in as Lee.");
      expect(dialog()).toBeNull();
      expect(user).toEqual({ id: "lee", name: "Lee" });
    },
  );

  it("checks the account again after a page's own question, before it signs out", async () => {
    withPage = true;
    const session = liveSession();
    vi.mocked(openMemberPage).mockImplementation(async (_target, _path, _signal, objectId) => ({
      kind: "owner",
      objectId: objectId!,
      lineageClaimId: "c".repeat(64),
      token: "ab".repeat(32),
      limits: {},
    }));
    vi.mocked(memberDocument).mockReturnValue({ session: session as never, close: vi.fn() });
    await kept();
    await goTo("Work");
    await press("Edit plan");
    await settle(
      () => host.querySelector('.named-body-editor:not([hidden]) [role="textbox"]') !== null,
    );
    await act(async () => session.type("Leave at ten."));
    await act(async () => session.drop("disconnected"));
    await press("Sign out");
    await asked();
    await press("Sign out", dialog()!);
    await settle(() => button("Discard", dialog() ?? host) !== undefined && dialog() !== null);
    user = { id: "lee", name: "Lee" };
    heldPath = "/api/account/session";
    await focus();
    expect(dialog()!.closest("[inert]")).toBeNull();
    await press("Discard", dialog()!);
    expect(locked()).toBe(true);
    await act(async () => letGo!());
    await shows("This browser is now signed in as Lee.");
    expect(host.querySelector("[inert]")).toBeNull();
    expect(user).toEqual({ id: "lee", name: "Lee" });
  });

  it("takes no typing or changes from the yes to signing out until it's done", async () => {
    await kept();
    await press("Sign out");
    await asked();
    expect(locked()).toBe(false);
    heldPath = "/api/account/session";
    await focus();
    await press("Sign out", dialog()!);
    expect(locked()).toBe(true);
    expect(button("Signing out…")).toBeDefined();
    signOutFails = true;
    await act(async () => letGo!());
    await shows("dohc could not sign you out.");
    expect(locked()).toBe(false);
    signOutFails = false;
    heldPath = "/api/account/sign-out";
    letGo = null;
    await press("Sign out");
    await asked();
    await press("Sign out", dialog()!);
    await settle(() => letGo !== null);
    expect(locked()).toBe(true);
    await act(async () => letGo!());
    await settle(() => host.querySelector('input[type="password"]') !== null);
    expect(host.querySelector("[inert]")).toBeNull();
  });

  it("can be used again when the check after the yes gets no answer", async () => {
    await kept();
    await press("Sign out");
    await asked();
    sessionFails = true;
    heldPath = "/api/account/session";
    await focus();
    await press("Sign out", dialog()!);
    expect(locked()).toBe(true);
    await act(async () => letGo!());
    await shows("dohc could not sign you out.");
    expect(locked()).toBe(false);
  });

  it("asks again when an edit already on its way joins what the person agreed to lose", async () => {
    await kept();
    await press("Edit Amount: 80");
    setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, "90");
    await press("Sign out");
    await asked();
    expect(dialog()!.textContent).toContain("A list also has a change you haven't submitted.");
    heldPath = "/api/account/session";
    await focus();
    await press("Sign out", dialog()!);
    // Saved in the same moment, before the page stopped taking any.
    await act(async () =>
      host.querySelector<HTMLFormElement>(".named-cell-editor")!.requestSubmit(),
    );
    await act(async () => letGo!());
    await settle(() => dialog()?.textContent?.includes("2 list changes") === true);
    expect(user).toEqual({ id: "ana", name: "Ana" });
  });

  it("deletes a change the canvas's own read of the account ended, though the next one fails", async () => {
    await kept();
    const real = vi.mocked(fetch).getMockImplementation()!;
    let checks = 0;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes("/api/account/session") && ++checks > 1)
        return jsonResponse({ ok: false }, 503);
      return real(input, init);
    });
    user = null;
    await act(async () => void window.dispatchEvent(new Event("online")));
    await shows("Unsent list changes in this tab were deleted");
    expect(leaving()).toBe(false);
  });

  it("takes an open question away when a check gets no answer", async () => {
    await kept();
    await press("Discard");
    await asked();
    sessionFails = true;
    await focus();
    await shows("still in this tab");
    expect(dialog()).toBeNull();
    // Whoever comes back next isn't told of it before the server answers.
    await sleep();
    expect(text()).not.toContain("still in this tab");
  });

  it("never signs out another account on a yes given before the check answered", async () => {
    await kept();
    await press("Sign out");
    await asked();
    user = { id: "lee", name: "Lee" };
    heldPath = "/api/account/session";
    await focus();
    await press("Sign out", dialog()!);
    await act(async () => letGo!());
    await shows("This browser is now signed in as Lee.");
    expect(user).toEqual({ id: "lee", name: "Lee" });
  });

  it("deletes nothing when the account can't be checked, and says the change is still here", async () => {
    await kept();
    sessionFails = true;
    await sleep();
    await wake();
    await shows("still in this tab");
    expect(text()).not.toContain("1010");
    expect(leaving()).toBe(true);
    sessionFails = false;
    await press("Try again", slot()!);
    await shows("dohc could not confirm this change.");
    expect(text()).toContain("1010");
    expect(writes).toEqual([]);
  });

  it("keeps typing in an editor across a switch to another tab", async () => {
    await openTrip();
    fates = [{ refused: { code: "invalid", message: "Too much." } }];
    await edit("9999");
    await shows("Too much.");
    if (!host.querySelector(".named-cell-editor")) await press("Edit");
    setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, "1200");
    await sleep();
    // Out of sight but still there, since a phone's file picker hides the page too.
    const editor = host.querySelector<HTMLElement>(".named-cell-editor")!;
    expect(editor.style.display).toBe("none");
    await wake();
    await settle(() => editor.style.display === "");
    expect(host.querySelector(".named-cell-editor")).toBe(editor);
    expect(host.querySelector<HTMLInputElement>(".named-cell-editor input")!.value).toBe("1200");
  });

  it("deletes a change once the session ended, and says so without naming the list or the value", async () => {
    await kept();
    await sleep();
    user = null;
    await wake();
    await shows(
      "Unsent list changes in this tab were deleted because this browser is no longer signed in.",
    );
    expect(text()).not.toContain("1010");
    expect(text()).not.toContain("Trip budget");
    expect(leaving()).toBe(false);
    setControlValue(host.querySelector<HTMLInputElement>('input[type="email"]')!, "ana@home.test");
    setControlValue(host.querySelector<HTMLInputElement>('input[type="password"]')!, "password");
    await act(async () => host.querySelector("form")!.requestSubmit());
    await settle(() => host.querySelector("table") !== null);
    expect(text()).not.toContain("were deleted because");
    expect(slot()).toBeNull();
    expect(button("Edit Amount: 960")!.disabled).toBe(false);
  });

  it("checks the account when only reading the list is refused", async () => {
    nextCursor = "next";
    await kept();
    user = { id: "lee", name: "Lee" };
    await press("Load more");
    await shows("This browser is now signed in as Lee.");
    expect(text()).not.toContain("1010");
  });

  it("keeps a change after a refused request while the same account is signed in", async () => {
    await openTrip();
    fates = [{ status: 404 }];
    await edit("1010");
    await shows("dohc could not confirm this change.");
    await settle(() => button("Try again") !== undefined);
    await press("Try again");
    await settle(() => rows[0]!.values.amount === 1010);
    expect(writes[1]!.idempotencyKey).toBe(writes[0]!.idempotencyKey);
  });
});

describe("signing out", () => {
  async function savedNotice() {
    await openTrip();
    fates = ["lost-answer", { rulesChanged: true }];
    await add("Ferry");
    await shows("dohc could not confirm this change.");
    await goTo("Work");
    await press("Try again", slot()!);
    await shows("This record had already saved.");
  }

  it("doesn't warn about losing a confirmed record before OK", async () => {
    const moved = vi.spyOn(navigate, "to").mockReturnValue();
    await savedNotice();
    expect(leaving()).toBe(false);
    const files = [...host.querySelectorAll("a")].find((each) => each.textContent === "Files")!;
    await act(async () => files.click());
    expect(moved).toHaveBeenCalled();
    await press("Sign out");
    expect(dialog()).toBeNull();
    await settle(() => host.querySelector('input[type="password"]') !== null);
  });

  it("counts only the unconfirmed change alongside a saved notice", async () => {
    await savedNotice();
    await goTo("Trip");
    fates = ["lost-request"];
    await edit("1010");
    await shows("dohc could not confirm this change.");
    expect(leaving()).toBe(true);
    const files = [...host.querySelectorAll("a")].find((each) => each.textContent === "Files")!;
    await act(async () => files.click());
    await asked();
    expect(dialog()!.textContent).toContain("1 list change in this tab hasn't been confirmed.");
    await press("Cancel", dialog()!);
    await press("Sign out");
    await asked();
    expect(dialog()!.textContent).toContain("1 list change in this tab hasn't been confirmed.");
  });

  it("keeps a saved notice private during a failed account check", async () => {
    await savedNotice();
    sessionFails = true;
    await sleep();
    await wake();
    await shows("dohc could not check your account.");
    expect(text()).not.toContain("Ferry");
    expect(text()).not.toContain("unsent list");
    expect(leaving()).toBe(false);
    sessionFails = false;
    await press("Try again", slot()!);
    await shows("This record had already saved.");
  });

  it("clears a saved notice without reporting lost work on session expiry", async () => {
    await savedNotice();
    await sleep();
    user = null;
    await wake();
    await settle(() => host.querySelector('input[type="password"]') !== null);
    expect(text()).not.toContain("were deleted");
    expect(text()).not.toContain("Ferry");
  });

  it("asks nothing when this tab keeps no change", async () => {
    await openTrip();
    await press("Sign out");
    await settle(() => host.querySelector('input[type="password"]') !== null);
    expect(dialog()).toBeNull();
    expect(text()).not.toContain("list change");
  });

  it("says what this tab holds, in one question with an open editor, and deletes only after it worked", async () => {
    await unconfirmedChange();
    await press("Edit Amount: 80");
    setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, "90");
    await press("Sign out");
    await asked();
    expect(dialog()!.textContent).toContain(
      "1 list change in this tab hasn't been confirmed. Signing out deletes this tab's copy. It may already be saved. Other tabs aren't checked.",
    );
    await press("Cancel", dialog()!);
    expect(user).not.toBeNull();
    expect(text()).toContain("1010");

    signOutFails = true;
    await press("Sign out");
    await asked();
    await press("Sign out", dialog()!);
    await shows("dohc could not sign you out.");
    expect(dialog()).toBeNull();
    expect(text()).toContain("1010");
    expect(host.querySelector<HTMLInputElement>(".named-cell-editor input")!.value).toBe("90");

    signOutFails = false;
    await press("Sign out");
    await asked();
    await press("Sign out", dialog()!);
    await settle(() => host.querySelector('input[type="password"]') !== null);
    expect(text()).not.toContain("were deleted");
    expect(leaving()).toBe(false);
  });

  it("ignores an answer that arrives after signing out", async () => {
    await openTrip();
    fates = ["held"];
    await edit("1010");
    await settle(() => release !== null);
    await press("Sign out");
    await asked();
    await press("Sign out", dialog()!);
    await settle(() => host.querySelector('input[type="password"]') !== null);
    await act(async () => release!());
    expect(slot()).toBeNull();
    expect(leaving()).toBe(false);
  });
});

describe("leaving the page", () => {
  it("has the browser warn while a change is kept, and asks once before a link", async () => {
    const moved = vi.spyOn(navigate, "to").mockReturnValue();
    await openTrip();
    expect(leaving()).toBe(false);
    fates = ["lost-request"];
    await edit("1010");
    await shows("dohc could not confirm this change.");
    expect(leaving()).toBe(true);
    const files = [...host.querySelectorAll("a")].find((each) => each.textContent === "Files")!;
    await act(async () => files.click());
    await asked();
    expect(dialog()!.textContent).toContain("Leaving this page loses");
    await press("Cancel", dialog()!);
    expect(moved).not.toHaveBeenCalled();
    expect(leaving()).toBe(true);
    await act(async () => files.click());
    await asked();
    await press("Leave", dialog()!);
    // The browser doesn't ask what the person just answered.
    expect(moved).toHaveBeenCalledWith(expect.stringContaining(ownerPagePath(HOME)));
    expect(leaving()).toBe(false);
  });

  it("opens no question about a link once the page went out of view", async () => {
    const moved = vi.spyOn(navigate, "to").mockReturnValue();
    await unconfirmedChange();
    heldPath = "/api/account/session";
    await focus();
    const files = [...host.querySelectorAll("a")].find((each) => each.textContent === "Files")!;
    await act(async () => files.click());
    await sleep();
    await act(async () => letGo!());
    expect(dialog()).toBeNull();
    await wake();
    await shows("dohc could not confirm this change.");
    expect(dialog()).toBeNull();
    expect(moved).not.toHaveBeenCalled();
  });

  it("doesn't ask another account about what this one kept", async () => {
    const moved = vi.spyOn(navigate, "to").mockReturnValue();
    await unconfirmedChange();
    user = { id: "lee", name: "Lee" };
    heldPath = "/api/account/session";
    await focus();
    const files = [...host.querySelectorAll("a")].find((each) => each.textContent === "Files")!;
    await act(async () => files.click());
    expect(dialog()).toBeNull();
    await act(async () => letGo!());
    await shows("This browser is now signed in as Lee.");
    expect(dialog()).toBeNull();
    expect(moved).not.toHaveBeenCalled();
  });
});

describe("a list restored meanwhile", () => {
  const restore = () => {
    history_ = RESTORED;
    receipts.clear();
  };

  it("never sends a change into a restored list, and lets the person check first", async () => {
    await openTrip();
    fates = ["lost-answer"];
    await add("Ferry");
    await shows("dohc could not confirm this change.");
    restore();
    await press("Try again");
    await shows("This Collection was restored");
    expect(items()).toEqual(["Hotel", "Train", "Ferry"]);
    await settle(() => button("Edit Item: Ferry") !== undefined);
    await press("Add again");
    await press("Save record");
    await asked();
    expect(dialog()!.textContent).toContain("Add this record?");
    const sent = writes.length;
    await press("Cancel", dialog()!);
    expect(writes).toHaveLength(sent);
    await press("Save record");
    await asked();
    await press("Create", dialog()!);
    await settle(() => writes.length === sent + 1);
    expect(writes.at(-1)).toMatchObject({ history: RESTORED });
    expect(writes.at(-1)!.idempotencyKey).not.toBe(writes[0]!.idempotencyKey);
  });

  it("has an edit load the restored row before it can be saved again", async () => {
    await unconfirmedChange();
    restore();
    rows[0] = { id: "hotel", version: 4, values: { item: "Hotel", amount: 300 } };
    await press("Try again");
    await shows("This Collection was restored");
    expect(rows[0]!.values.amount).toBe(300);
    await press("Load current row");
    await shows("It now says: 300");
    await press("Save");
    await settle(() => rows[0]!.values.amount === 1010);
    expect(writes.at(-1)).toMatchObject({ history: RESTORED });
  });

  it("waits for the restored table before the loaded row can be saved", async () => {
    await openTrip();
    rows[0] = { id: "hotel", version: 7, values: { item: "Hotel", amount: 500 } };
    await edit("1010");
    await shows("This row changed since it loaded.");
    restore();
    heldPath = "collectionRecords";
    await press("Load current row");
    await settle(() => letGo !== null);
    // The row's own read answers. The table's is the slow one.
    const first = letGo!;
    letGo = null;
    heldPath = "collectionRecords";
    await act(async () => first());
    await settle(() => letGo !== null);
    expect(text()).not.toContain("It now says");
    await act(async () => letGo!());
    await shows("It now says: 500");
    await press("Save");
    await settle(() => rows[0]!.values.amount === 1010);
    expect(writes.at(-1)).toMatchObject({ history: RESTORED });
  });

  it("asks before a form opened under the earlier history adds its record", async () => {
    await openTrip();
    await press("New record");
    fates = [{ historyChanged: true }];
    restore();
    await fill("Ferry");
    await shows("This Collection was restored");
    await press("Discard");
    await asked();
    await press("Discard", dialog()!);
    await settle(() => !text().includes(LOST));
    // A new form starts under the restored list, so it doesn't ask.
    await add("Bus");
    await settle(() => items().includes("Bus"));
    expect(dialog()).toBeNull();
    expect(items()).not.toContain("Ferry");
  });

  it("asks about Try again when the change names no history", async () => {
    history_ = undefined;
    await openTrip();
    fates = ["lost-answer"];
    await add("Ferry");
    await shows("dohc could not confirm this change.");
    expect(writes[0]).not.toHaveProperty("history");
    restore();
    await press("Try again");
    await asked();
    expect(dialog()!.textContent).toContain("Send this change again?");
    await press("Cancel", dialog()!);
    await settle(() => button("Try again") !== undefined);
    expect(writes).toHaveLength(1);
  });

  it("sends nothing once the server stops naming histories", async () => {
    await unconfirmedChange();
    history_ = undefined;
    await press("Try again");
    await shows("It may have saved.");
    expect(writes).toHaveLength(1);
  });

  it("sends nothing when the list's description can't be read", async () => {
    await unconfirmedChange();
    await goTo("Work");
    listFails = true;
    await press("Try again", slot()!);
    await settle(() => button("Try again", slot()!) !== undefined);
    expect(writes).toHaveLength(1);
    listFails = false;
    await press("Try again", slot()!);
    await settle(() => slot() === null);
    expect(rows[0]!.values.amount).toBe(1010);
  });

  it("starts the table again when Load more meets another history, and takes Undo away", async () => {
    nextCursor = "next";
    await openTrip();
    await edit("1010");
    await settle(() => button("Undo") !== undefined);
    restore();
    rows = [{ id: "bus", version: 1, values: { item: "Bus", amount: 12 } }];
    nextCursor = null;
    await press("Load more");
    await settle(() => button("Edit Item: Bus") !== undefined);
    expect(button("Edit Item: Hotel")).toBeUndefined();
    expect(button("Undo")).toBeUndefined();
  });

  it("fails a read whose rules and rows are of different histories", async () => {
    rowsHistory = () => RESTORED;
    await open(ownerCanvasPath(HOME, TRIP));
    await settle(() => cards()?.textContent?.includes("dohc could not load") === true);
    rowsHistory = null;
    await press("Try again");
    await settle(() => button("Edit Amount: 960") !== undefined);
  });
});

it("keeps a change between a list and the files in Files", async () => {
  await open(ownerPagePath(HOME));
  await press("Trip budget");
  await settle(() => button("Edit Amount: 960") !== undefined);
  fates = ["lost-request"];
  await edit("1010");
  await shows("dohc could not confirm this change.");
  expect(slot()).toBeNull();
  await press("Sign out");
  await asked();
  expect(dialog()!.textContent).toContain("1 list change in this tab hasn't been confirmed.");
  await press("Cancel", dialog()!);
  await act(async () => host.querySelector<HTMLAnchorElement>("a.workspace-canvas")!.click());
  await asked();
  expect(dialog()!.textContent).toContain("Leaving this page loses");
  await press("Cancel", dialog()!);
  await press("Try again");
  await settle(() => button("Edit Amount: 1010") !== undefined);
});

describe("an open New record when another widget refreshes", () => {
  const typed = "  Ferry\nboarding  ";
  const draft = async (reopen = false) => {
    twoWidgets = true;
    labelField = "relation";
    manyRelations = true;
    await openTrip();
    const [a, b] = host.querySelectorAll("section.cv-card");
    const first = a!,
      second = b!;
    await settle(() => !!button("Edit Amount: 960", second));
    if (reopen) {
      fates = [{ refused: { code: "invalid", message: "Try another." } }];
      await add("Original");
      await shows("Try another.");
      if (!first.querySelector(".named-create-form")) await press("Edit", first);
    } else await press("New record", first);
    const form = first.querySelector<HTMLFormElement>(".named-create-form")!;
    setControlValue(form.querySelector("textarea")!, typed);
    setControlValue(form.querySelector<HTMLInputElement>('input[aria-label="Amount"]')!, "001.50");
    const toggle = () => form.querySelector<HTMLInputElement>('input[type="checkbox"]');
    await settle(() => !!toggle());
    await act(async () => toggle()!.click());
    return { first, second, form };
  };
  async function expectCopy(first: Element) {
    const expected = "Item: " + typed + "\nAmount: 001.50\nDetail: Maya";
    expect(first.querySelector(".named-kept-value")?.textContent).toBe(expected);
    expect(button("Save record", first)).toBeUndefined();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await press("Copy unsent change", first);
    expect(writeText).toHaveBeenCalledWith(expected);
    await press("Cancel", first);
    expect(first.textContent).not.toContain(typed);
  }

  it.each([
    "missing table",
    "removed fields",
    "renamed field",
    "lost Create",
    "only Create changed",
    "only fields changed",
  ])("keeps the original values for Copy and Cancel after %s", async (change) => {
    const { first, second } = await draft();
    newRules = !change.startsWith("only");
    replaced = change === "missing table";
    denyCreates = change.includes("Create");
    if (change === "removed fields") createField = "removed";
    if (change === "renamed field" || change === "only fields changed") createField = "renamed";
    await press("Refresh", second);
    expect(leaving()).toBe(true);
    await expectCopy(first);
    expect(leaving()).toBe(false);
    expect(writes).toEqual([]);
    if (denyCreates) expect(button("New record", first)).toBeUndefined();
  });

  it("keeps the new record for copying without claiming rules changed after a sibling 404", async () => {
    const { first, second } = await draft();
    denyRows = 404;
    heldPath = "/api/account/session";
    await press("Refresh", second);
    expect(first.textContent).not.toContain(typed);
    await act(async () => letGo!());
    expect(first.textContent).toContain("dohc could not confirm this change.");
    expect(first.textContent).not.toContain("rules changed");
    await expectCopy(first);
    expect(writes).toHaveLength(0);
  });

  it("does not reveal unsent typing to a different account after a sibling denial", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await press("Edit Amount: 960", first);
    setControlValue(first!.querySelector<HTMLInputElement>(".named-cell-editor input")!, "001.50");
    user = { id: "lee", name: "Lee" };
    await press("Refresh", second);
    expect(text()).not.toContain("001.50");
    expect(button("Copy unsent change")).toBeUndefined();
    expect(text()).toContain("This browser is now signed in as Lee.");
    expect(writes).toEqual([]);
  });

  it.each([
    ["other", "old first"],
    ["other", "fresh first"],
    ["other without a draft", "fresh first"],
    ["failed", "fresh first"],
    ["failed", "immediate failure"],
    ["same", "old first"],
  ])(
    "checks again after a sibling denial when the last save just settled (%s, %s)",
    async (outcome, order) => {
      twoWidgets = true;
      await openTrip();
      fates = ["held"];
      await edit("95", "Edit Amount: 80");
      const [first, second] = host.querySelectorAll("section.cv-card");
      const checks = () =>
        vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/api/account/session"))
          .length;
      heldPath = "/api/account/session";
      await focus();
      await settle(() => !!letGo);
      const old = letGo!;
      letGo = null;
      await act(async () => release!());
      if (outcome !== "other without a draft") {
        await press("Edit Amount: 960", first);
        setControlValue(
          first!.querySelector<HTMLInputElement>(".named-cell-editor input")!,
          "001.50",
        );
      }
      const before = checks();
      if (outcome.startsWith("other")) user = { id: "lee", name: "Lee" };
      sessionFails = outcome === "failed";
      denyRows = 404;
      if (order !== "immediate failure") heldPath = "/api/account/session";
      await press("Refresh", second);
      const concealed = () => {
        expect(text()).not.toContain("001.50");
        expect(button("Copy unsent change")).toBeUndefined();
        expect(button("Delete")).toBeUndefined();
      };
      concealed();
      if (order === "old first") {
        await act(async () => old());
        concealed();
      }
      expect(checks()).toBe(before + 1);
      if (order !== "immediate failure") await act(async () => letGo!());
      if (order !== "old first") await act(async () => old());
      if (outcome === "failed") {
        concealed();
        sessionFails = false;
        await press("Try again", first);
      }
      if (outcome.startsWith("other")) {
        concealed();
        expect(text()).toContain("This browser is now signed in as Lee.");
      } else {
        expect(first!.querySelector(".named-kept-value")?.textContent).toBe("001.50");
        expect(button("Copy unsent change", first)).toBeDefined();
      }
      expect(checks()).toBe(before + (outcome === "failed" ? 2 : 1));
      expect(writes).toHaveLength(1);
    },
  );

  it.each(["compatible", "read denied"])(
    "keeps a permitted form editable on a %s refresh",
    async (change) => {
      const { first, second } = await draft();
      denyRows = change === "read denied";
      await press("Refresh", second);
      expect(first.querySelector("textarea")?.value).toBe(typed);
      await press("Save record", first);
      expect(writes).toEqual([
        expect.objectContaining({
          revision: 1,
          history: FIRST,
          values: { item: typed, amount: 1.5, detail: ["person-id"] },
        }),
      ]);
    },
  );

  it("keeps new typing independent of the earlier kept record", async () => {
    const { first, second } = await draft(true);
    replaced = true;
    await press("Refresh", second);
    await expectCopy(first);
    expect(slot()?.textContent).toContain("Original");
    expect(writes).toHaveLength(1);
  });

  it.each([false, true])(
    "keeps the exact text and selected name from a reopened create (reselect %s)",
    async (reselect) => {
      const { first, second } = await draft();
      fates = [{ refused: { code: "invalid", message: "Try another." } }];
      await press("Save record", first);
      await shows("Try another.");
      if (button("Cancel", first)) await press("Cancel", first);
      refreshedLabel = "Mia";
      await press("Edit", first);
      await settle(
        () => first.querySelector(".named-create-form")?.textContent?.includes("Mia") === true,
      );
      if (reselect) {
        const toggle = () =>
          first.querySelector<HTMLInputElement>('.named-create-form input[type="checkbox"]')!;
        await act(async () => toggle().click());
        await act(async () => toggle().click());
      }
      denyCreates = true;
      await press("Refresh", second);
      const copies = [...first.querySelectorAll(".named-kept-value")].map(
        (item) => item.textContent,
      );
      const original = "Item: " + typed + "\nAmount: 001.50\nDetail: Maya";
      expect(copies).toEqual(reselect ? [original.replace("Maya", "Mia"), original] : [original]);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.values).toEqual({ item: typed, amount: 1.5, detail: ["person-id"] });
      if (reselect) await press("Cancel", first);
      expect(button("Refresh", first)?.disabled).toBe(false);
      expect(button("Delete", first)?.disabled).toBe(false);
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      await press("Copy unsent change", first);
      expect(writeText).toHaveBeenCalledWith(original);
    },
  );
  it("can recover a later edit copy after leaving a hidden New record copy", async () => {
    const { first, second } = await draft();
    denyCreates = true;
    await press("Refresh", second);
    expect(first.textContent).toContain(typed);
    sessionFails = true;
    await focus();
    expect(first.textContent).not.toContain(typed);
    await press("Work", host.querySelector(".cv-tabs")!);
    await asked();
    await press("Discard", dialog()!);
    await settle(() => !host.querySelector(".named-collection"));
    denyCreates = false;
    await goTo("Trip");
    const [a, b] = host.querySelectorAll("section.cv-card");
    await press("Edit Amount: 960", a);
    setControlValue(a!.querySelector<HTMLInputElement>(".named-cell-editor input")!, "001.60");
    replaced = true;
    await press("Refresh", b);
    expect(a!.textContent).not.toContain("001.60");
    expect(button("Try again", a)).toBeDefined();
    sessionFails = false;
    await press("Try again", a);
    await shows("001.60");
    expect(button("Copy unsent change", a)).toBeDefined();
    await press("Cancel", a);
    expect(leaving()).toBe(false);
    expect(writes).toEqual([]);
  });

  it("revokes a Save waiting for an account check", async () => {
    const { first, second } = await draft();
    heldPath = "/api/account/session";
    await focus();
    await press("Save record", first);
    await settle(() => !!letGo);
    replaced = true;
    await press("Refresh", second);
    await act(async () => letGo!());
    await expectCopy(first);
    expect(writes).toEqual([]);
  });

  it("does not expose a preserved draft to a different account", async () => {
    const { first, second } = await draft();
    replaced = true;
    await press("Refresh", second);
    expect(first.textContent).toContain(typed);
    await sleep();
    expect(text()).not.toContain(typed);
    user = { id: "lee", name: "Lee" };
    heldPath = "/api/named/canvases";
    await wake();
    expect(letGo).not.toBeNull();
    expect(text()).not.toContain(typed);
    expect(button("Copy unsent change")).toBeUndefined();
    await act(async () => letGo!());
    expect(text()).not.toContain(typed);
    expect(writes).toEqual([]);
  });

  it.each(["wake", "focus"])(
    "hides the copy until the same account is verified after %s",
    async (event) => {
      const { first, second } = await draft();
      replaced = true;
      await press("Refresh", second);
      expect(first.textContent).toContain(typed);
      if (event === "wake") await sleep();
      heldPath = "/api/account/session";
      sessionFails = true;
      await (event === "wake" ? wake() : focus());
      expect(text()).not.toContain(typed);
      expect(button("Copy unsent change")).toBeUndefined();
      expect(letGo).not.toBeNull();
      await act(async () => letGo!());
      expect(text()).not.toContain(typed);
      expect(button("Copy unsent change")).toBeUndefined();
      sessionFails = false;
      await press("Try again", first);
      await expectCopy(first);
      expect(writes).toEqual([]);
    },
  );

  it.each(["untouched", "kept"])(
    "avoids an extra copy and leaves permitted actions available for an %s form",
    async (mode) => {
      twoWidgets = true;
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      await settle(() => !!button("Edit Amount: 960", second));
      if (mode === "kept") {
        fates = [{ refused: { code: "invalid", message: "Try another." } }];
        await add("Original");
        await shows("Try another.");
        if (!first!.querySelector(".named-create-form")) await press("Edit", first);
      } else await press("New record", first);
      expect(first!.querySelector(".named-create-form")).not.toBeNull();
      denyCreates = true;
      await press("Refresh", second);
      expect(first!.querySelector(".named-create-form")).toBeNull();
      expect(first!.querySelectorAll(".named-kept-value")).toHaveLength(mode === "kept" ? 1 : 0);
      if (mode === "kept") expect(first!.textContent).toContain("Original");
      else expect(leaving()).toBe(false);
      expect(button("Refresh", first)?.disabled).toBe(false);
      expect(button("Delete", first)?.disabled).toBe(false);
    },
  );

  it("retains the exact sent record when the response is lost during a refresh", async () => {
    const { first, second } = await draft();
    fates = ["held-lost"];
    await press("Save record", first);
    await settle(() => !!release);
    replaced = true;
    await press("Refresh", second);
    await act(async () => release!());
    await shows(LOST);
    expect(writes).toHaveLength(1);
    expect(slot()?.textContent).toContain(typed);
    expect(slot()?.textContent).toContain("Maya");
    expect(button("Try again", slot()!)).toBeDefined();
  });

  it.each(["Edit", "Delete", "Undo"])(
    "keeps %s available when only Create is lost",
    async (action) => {
      twoWidgets = true;
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      await settle(() => !!button("Edit Amount: 960", second));
      if (action === "Delete") await press("Delete", first);
      else if (action === "Edit") await press("Edit Amount: 960", first);
      else {
        await edit("1010");
        await settle(() => !!button("Undo", first));
      }
      denyCreates = true;
      await press("Refresh", second);
      expect(button("New record", first)).toBeUndefined();
      expect(
        button(action === "Delete" ? "Confirm delete" : action === "Edit" ? "Save" : "Undo", first)
          ?.disabled,
      ).toBe(false);
    },
  );

  it("ignores a delayed answer to the existing Add question after the rules change", async () => {
    const { first, second } = await draft();
    history_ = RESTORED;
    await press("Refresh", second);
    await press("Save record", first);
    await asked();
    replaced = true;
    await press("Refresh", second);
    await press("Create", dialog()!);
    await expectCopy(first);
    expect(writes).toEqual([]);
  });
});

describe("Delete in the original Collection history", () => {
  it("keeps numeric zero distinct from the string zero on the first delete and retry", async () => {
    rows[0]!.id = 0;
    rows[1]!.id = "0";
    await openTrip();
    fates = ["lost-request"];
    const row = button("Edit Amount: 960")!.closest("tr")!;
    expect(button("Delete", row)).toBeDefined();
    await press("Delete", row);
    await press("Confirm delete");
    await press("Confirm delete");
    expect(writes.map((each) => each.recordId)).toEqual([0, 0]);
    expect(items()).toEqual(["Train"]);
    expect(button("Edit Amount: 80")).toBeDefined();
  });
  it.each([undefined, false, "true", 1])(
    "requires explicit support instead of %s",
    async (flag) => {
      supportsDeletion = flag;
      await openTrip();
      expect(button("Delete")).toBeUndefined();
      expect(text()).toContain("This server needs an update before you can delete records.");
      expect(button("Edit Amount: 960")).toBeDefined();
      expect(button("New record")).toBeDefined();
    },
  );
  it("does not enable delete on a historyless server", async () => {
    history_ = undefined;
    await openTrip();
    expect(button("Delete")).toBeUndefined();
    expect(button("Edit Amount: 960")).toBeDefined();
  });
  it("invalidates a sibling question even if only support changes", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await press("Delete", first);
    supportsDeletion = false;
    await press("Refresh", second);
    expect(button("Confirm delete", first)).toBeUndefined();
    expect(button("Delete", first)).toBeUndefined();
    expect(writes).toEqual([]);
  });
  it("keeps an edit usable when a sibling sees only a change in delete support", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await press("Edit Amount: 960", first);
    setControlValue(first!.querySelector<HTMLInputElement>(".named-cell-editor input")!, "1010");
    supportsDeletion = false;
    await press("Refresh", second);
    expect(button("Save", first)?.disabled).toBe(false);
    expect(button("Delete", first)).toBeUndefined();
    await press("Save", first);
    expect(writes).toMatchObject([{ operation: "collectionEdit", value: 1010 }]);
  });
  it("requires a fresh page after a denied retry read even when the account is unchanged", async () => {
    twoWidgets = true;
    await openTrip();
    fates = ["lost-request"];
    await press("Delete");
    await press("Confirm delete");
    denyRows = 404;
    await press("Confirm delete");
    await shows("dohc could not confirm this change.");
    expect(button("Confirm delete")).toBeUndefined();
    expect(button("Delete")).toBeUndefined();
    expect(text()).not.toContain("Hotel");
    expect(text()).not.toContain("The owner has not shared");
    expect(button("New record")).toBeUndefined();
    denyRows = false;
    await press("Try again");
    expect(button("Delete")?.disabled).toBe(false);
    expect(button("Confirm delete")).toBeUndefined();
    expect(writes).toHaveLength(1);
  });
  it("withdraws both tables after a denied Collection description", async () => {
    twoWidgets = twoTables = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await press("Delete", second);
    listFails = 404;
    await press("Refresh", first);
    expect(button("Confirm delete")).toBeUndefined();
    expect(text()).not.toContain("Hotel");
  });
  it("retires a retry when a sibling without loaded rows receives a denial", async () => {
    twoWidgets = true;
    denyRows = true;
    await open(ownerCanvasPath(HOME, TRIP));
    await shows("The owner has not shared");
    const [first, second] = host.querySelectorAll("section.cv-card");
    denyRows = false;
    await press("Refresh", first);
    fates = ["lost-request"];
    await press("Delete", first);
    await press("Confirm delete", first);
    denyRows = 404;
    await press("Refresh", second);
    expect(button("Confirm delete", first)).toBeUndefined();
    expect(text()).not.toContain("Hotel");
    expect(writes).toHaveLength(1);
  });
  it("preserves an unrelated kept edit's exact retry when a read is denied", async () => {
    await unconfirmedChange();
    denyRows = 404;
    await press("Refresh");
    expect(slot()?.textContent).toContain("Try again");
    denyRows = false;
    await press("Try again", slot()!);
    expect(writes).toEqual([writes[0], writes[0]]);
  });
  it("withdraws a delete when a kept edit's description read is denied", async () => {
    await unconfirmedChange();
    await press("Delete", button("Edit Amount: 80")!.closest("tr")!);
    listFails = 404;
    await press("Try again");
    expect(button("Confirm delete")).toBeUndefined();
    expect(button("Delete")).toBeUndefined();
    expect(slot()?.textContent).toContain("Try again");
    expect(writes).toHaveLength(1);
  });
  it("keeps both widgets hidden when Delete finishes during a failed account check", async () => {
    twoWidgets = true;
    await openTrip();
    fates = ["held"];
    await press("Delete");
    await press("Confirm delete");
    sessionFails = true;
    heldPath = "/api/account/session";
    await focus();
    await settle(() => !!letGo);
    await act(async () => release!());
    expect(text()).not.toContain("Hotel");
    await act(async () => letGo!());
    expect(text()).not.toContain("Hotel");
    expect(text()).toContain("dohc could not check your account");
    sessionFails = false;
    await press("Try again");
    expect(text()).toContain("Train");
    expect(writes).toHaveLength(1);
  });
  it("withdraws Delete after the quiet read following a new record is denied", async () => {
    await openTrip();
    denyRows = 404;
    await add("Ferry");
    expect(items()).toContain("Ferry");
    expect(button("Delete")).toBeUndefined();
    denyRows = false;
    await press("Try again");
    expect(button("Delete")?.disabled).toBe(false);
    expect(writes).toHaveLength(1);
  });
  it.each(["lost-answer", "404", "malformed"])(
    "reuses the exact original delete after %s only on request",
    async (outcome) => {
      await openTrip();
      fates = [
        outcome === "lost-answer"
          ? "lost-answer"
          : outcome === "404"
            ? { status: 404 }
            : { saved: {}, historyChanged: true },
      ];
      await press("Delete");
      await press("Confirm delete");
      await shows("dohc could not confirm");
      expect(writes).toHaveLength(1);
      expect(writes[0]?.history).toBe(FIRST);
      await press("Confirm delete");
      await settle(() => writes.length === 2);
      expect(writes[1]).toEqual(writes[0]);
      expect(button("Edit Amount: 960")).toBeUndefined();
    },
  );
  it.each(["support", "version", "denial", "rules"])(
    "retires a delete after observing changed %s even if the original returns",
    async (reason) => {
      await openTrip();
      fates = ["lost-request"];
      await press("Delete");
      await press("Confirm delete");
      await shows("dohc could not confirm");
      if (reason === "support") supportsDeletion = false;
      if (reason === "version") rows[0]!.version++;
      if (reason === "denial") denyRows = true;
      if (reason === "rules") newRules = true;
      await press("Confirm delete");
      expect(writes).toHaveLength(1);
      expect(text()).toContain("dohc could not confirm this change.");
      expect(button("Confirm delete")).toBeUndefined();
      supportsDeletion = true;
      rows[0]!.version = 4;
      denyRows = newRules = false;
      await press("Refresh");
      expect(button("Confirm delete")).toBeUndefined();
      expect(writes).toHaveLength(1);
    },
  );
  it("requires an authorized page even on retry with an absent row", async () => {
    await openTrip();
    fates = ["lost-answer"];
    await press("Delete");
    await press("Confirm delete");
    expect(items()).toEqual(["Train"]);
    listFails = true;
    await press("Confirm delete");
    expect(writes).toHaveLength(1);
    expect(text()).toContain("dohc could not confirm");
    listFails = false;
    await press("Confirm delete");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
  });
  it("never presents a retry refusal as proof that the first delete did not save", async () => {
    await openTrip();
    fates = [
      "lost-answer",
      { refused: { code: "rules_disallow", message: "The operation did not save." } },
    ];
    await press("Delete");
    await press("Confirm delete");
    await press("Confirm delete");
    expect(text()).not.toContain("The operation did not save.");
    expect(text()).toContain("dohc could not confirm this change.");
    expect(button("Confirm delete")).toBeUndefined();
    expect(writes).toHaveLength(2);
  });
  it("recovers a failed account check with no held edits and never automatically retries", async () => {
    twoWidgets = true;
    await openTrip();
    fates = [{ status: 404 }];
    await press("Delete");
    sessionFails = true;
    await press("Confirm delete");
    await shows("dohc could not check your account");
    expect(button("Confirm delete")).toBeUndefined();
    expect(text()).not.toContain("Hotel");
    expect(text()).not.toContain("dohc could not confirm");
    sessionFails = false;
    await press("Try again");
    await shows("dohc could not confirm");
    expect(writes).toHaveLength(1);
    await press("Confirm delete");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
  });
  it("retains uncertainty when the server changes before a delete retry", async () => {
    await openTrip();
    fates = [{ status: 404 }];
    await press("Delete");
    await press("Confirm delete");
    await shows("dohc could not confirm");
    history_ = RESTORED;
    await press("Confirm delete");
    await shows("This Collection was restored");
    expect(text()).toContain("dohc could not confirm");
    expect(button("Confirm delete")).toBeUndefined();
    expect(writes).toHaveLength(1);
  });
});

describe("record actions across a refresh", () => {
  async function select(file: HTMLInputElement, name: string) {
    Object.defineProperty(file, "files", {
      configurable: true,
      value: [new File(["receipt"], name)],
    });
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  const uploads = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) =>
        String(url).endsWith("/api/named/collection-attachment/upload"),
      );

  it.each([
    "same",
    "other",
    "reloaded",
    "sibling delete",
    "sibling delete, other",
    "sibling delete, retry",
  ])(
    "protects a file draft when a sibling restore finishes in one render (%s)",
    async (outcome) => {
      twoWidgets = true;
      labelField = "attachment";
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      await settle(() => !!button("Edit Amount: 960", second));
      await press("Edit Detail: empty", first);
      const input = () =>
        first!.querySelector<HTMLInputElement>('.named-cell-editor input[type="file"]')!;
      await select(input(), "Original.pdf");
      await shows("Original.pdf");
      history_ = RESTORED;
      await press("Refresh", second);
      await settle(() => !!button("Load current row", first));
      if (outcome === "reloaded") await press("Load current row", first);
      const file = input();
      const confirming = outcome.startsWith("sibling delete");
      if (confirming) await press("Delete", second);
      await sleep();
      expect(input()).toBe(file);
      if (confirming) {
        expect(text()).not.toContain("Hotel");
        expect(text()).not.toContain("Original.pdf");
        expect(button("Confirm delete")).toBeUndefined();
        expect(button("Delete")).toBeUndefined();
        expect(file.closest("form")!.style.display).toBe("none");
        expect(file.getAttribute("aria-label")).toBeNull();
      }
      await select(file, "Second.pdf");
      expect(uploads()).toHaveLength(1);
      expect(file.closest("form")!.textContent).toBe("");
      if (outcome.endsWith("other")) user = { id: "lee", name: "Lee" };
      sessionFails = outcome.endsWith("retry");
      heldPath = "/api/account/session";
      await wake();
      await settle(() => !!letGo);
      expect(uploads()).toHaveLength(1);
      await act(async () => letGo!());
      if (sessionFails) {
        expect(input()).toBe(file);
        expect(uploads()).toHaveLength(1);
        expect(text()).not.toContain("Hotel");
        sessionFails = false;
        await press("Try again", second);
      }
      if (outcome.endsWith("other")) {
        expect(file.isConnected).toBe(false);
        expect(host.querySelector('.named-cell-editor input[type="file"]')).toBeNull();
        expect(uploads()).toHaveLength(1);
      } else {
        await shows("Second.pdf");
        expect(input()).toBe(file);
        expect(uploads()).toHaveLength(2);
        if (confirming) expect(button("Confirm delete", second)?.disabled).toBe(false);
      }
      expect(writes).toEqual([]);
    },
  );

  it.each(["named", "unnamed"])(
    "rejects a late selection after a second restore at the same row version (%s)",
    async (history) => {
      twoWidgets = true;
      labelField = "attachment";
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      await settle(() => !!button("Edit Amount: 960", second));
      await press("Edit Detail: empty", first);
      const input = () =>
        first!.querySelector<HTMLInputElement>('.named-cell-editor input[type="file"]')!;
      await select(input(), "Original.pdf");
      await shows("Original.pdf");
      history_ = RESTORED;
      await press("Refresh", second);
      await settle(() => !!button("Load current row", first));
      const file = input();
      history_ = history === "named" ? "3".repeat(64) : undefined;
      heldPath = "collection";
      await press("Refresh", second);
      await settle(() => !!letGo);
      await sleep();
      await act(async () => letGo!());
      await select(file, "Late.pdf");
      await wake();
      await settle(() => !!button("Save", first));
      expect(uploads()).toHaveLength(1);
      expect(file.isConnected).toBe(false);
      expect(first!.textContent).toContain("Original.pdf");
      await select(input(), "Current.pdf");
      await shows("Current.pdf");
      expect(uploads()).toHaveLength(2);
      expect(writes).toEqual([]);
    },
  );

  it.each(["before", "during"])(
    "keeps unsent numbers private when a sibling restores the list %s an account check",
    async (timing) => {
      twoWidgets = true;
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      await settle(() => !!button("Edit Amount: 960", second));
      await press("Edit Amount: 960", first);
      const input = () => first!.querySelector<HTMLInputElement>(".named-cell-editor input");
      setControlValue(input()!, "001.60");
      if (timing === "during") await sleep();
      history_ = RESTORED;
      await press("Refresh", second);
      if (timing === "before") {
        await settle(() => !!button("Load current row", first));
        await sleep();
      }
      expect(slot()).toBeNull();
      expect(input()).toBeNull();
      expect(text()).not.toContain("001.60");
      sessionFails = true;
      await wake();
      await settle(() => !!button("Try again", first));
      expect(input()).toBeNull();
      expect(button("Save", first)).toBeUndefined();
      sessionFails = false;
      await press("Try again", first);
      await settle(() => input()?.value === "001.60");
      expect(button("Load current row", first)).toBeDefined();
      expect(writes).toEqual([]);
    },
  );

  async function delayedAdd() {
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    await settle(() => !!button("Edit Amount: 960"));
    heldPath = "collectionCreate";
    await add("Ferry");
    await settle(() => letGo !== null);
    const finish = letGo!;
    letGo = null;
    return finish;
  }
  it.each(["held", "failed"])(
    "keeps a restored editor hidden through a %s account check",
    async (outcome) => {
      const finish = await delayedAdd();
      await press("Edit Amount: 960");
      const input = () => host.querySelector<HTMLInputElement>(".named-cell-editor input");
      setControlValue(input()!, "001.60");
      history_ = RESTORED;
      heldPath = "collectionRecords";
      await act(async () => finish());
      await settle(() => !!letGo);
      const records = letGo!;
      letGo = null;
      await shows("001.60");
      if (outcome === "held") heldPath = "/api/account/session";
      else sessionFails = true;
      await focus();
      expect(text()).not.toContain("001.60");
      await act(async () => records());
      expect(input()).toBeNull();
      expect(button("Save")).toBeUndefined();
      if (outcome === "held") await act(async () => letGo!());
      else {
        sessionFails = false;
        await press("Try again");
      }
      await settle(() => input()?.value === "001.60");
      expect(writes).toHaveLength(1);
    },
  );

  it.each([
    "same",
    "other",
    "failed",
    "checking",
    "verified",
    "cancelled",
    "late",
    "off page",
    "same row",
    "new version",
    "gone",
    "quiet refresh",
    "leaves page",
    "joins page",
    "gone before selection",
    "gone after selection",
  ])("keeps a restored file picker mounted and waits for verification (%s)", async (outcome) => {
    labelField = "attachment";
    const finish = await delayedAdd();
    let finishOther: (() => void) | undefined;
    if (["quiet refresh", "leaves page", "joins page"].includes(outcome)) {
      heldPath = "collectionCreate";
      await add("Bus");
      await settle(() => !!letGo);
      finishOther = letGo!;
      letGo = null;
    }
    await press("Edit Detail: empty");
    const input = () =>
      host.querySelector<HTMLInputElement>('.named-cell-editor input[type="file"]')!;
    await select(input(), "Original.pdf");
    await shows("Original.pdf");
    history_ = RESTORED;
    const hotel = rows[0]!;
    if (outcome === "off page" || outcome === "joins page") rows = rows.slice(1);
    heldPath = "collectionRecords";
    await act(async () => finish());
    await settle(() => !!letGo);
    expect([...host.querySelectorAll(".named-kept-value")].map((el) => el.textContent)).toContain(
      "Original.pdf",
    );
    await act(async () => letGo!());
    await settle(() => !!input());
    const file = input();
    const filename = () =>
      file.closest("form")!.querySelector(".named-attachment-current span")?.textContent;
    expect(filename()).toBe("Original.pdf");
    expect(file.closest("form")!.textContent).toContain("Detail, Hotel");
    if (outcome === "off page") {
      expect(file.closest("tr")).toBeNull();
      rows.unshift(hotel);
      await press("Load current row");
      expect(button("Load current row")).toBeUndefined();
    }
    const missingDuringPick =
      outcome === "gone before selection" || outcome === "gone after selection";
    if (missingDuringPick) {
      rows = rows.slice(1);
      heldPath = "collectionRecords";
      letGo = null;
      await press("Load current row");
      await settle(() => !!letGo);
    }
    await sleep();
    expect(input()).toBe(file);
    expect(file.closest("form")!.style.display).toBe("none");
    expect(text()).not.toContain("Original.pdf");
    expect(file.closest("form")!.textContent).toBe("");
    expect(file.hasAttribute("aria-label")).toBe(false);
    expect(button("Save")).toBeUndefined();
    if (finishOther) {
      // A separate save refreshes the table, leaving the open draft on its original version.
      if (outcome === "leaves page") rows = rows.slice(1);
      else if (outcome === "joins page") rows.unshift(hotel);
      else
        rows[0] = {
          ...hotel,
          version: hotel.version + 1,
          values: { ...hotel.values, amount: 982 },
        };
      await act(async () => finishOther());
      if (outcome === "quiet refresh") await settle(() => !!button("Edit Amount: 982"));
      else await settle(() => !!button("Edit Amount: 960") === (outcome === "joins page"));
      expect(input()).toBe(file);
    }
    if (missingDuringPick) {
      if (outcome === "gone before selection") await act(async () => letGo!());
      await select(file, "Second.pdf");
      if (outcome === "gone after selection") await act(async () => letGo!());
    } else if (outcome === "cancelled")
      await act(async () => {
        file.dispatchEvent(new Event("cancel", { bubbles: true }));
      });
    else if (finishOther || ["same", "other", "failed", "off page"].includes(outcome))
      await select(file, "Second.pdf");
    expect(uploads()).toHaveLength(1);
    if (outcome === "other") user = { id: "lee", name: "Lee" };
    sessionFails = outcome === "failed";
    heldPath = "/api/account/session";
    letGo = null;
    await wake();
    await settle(() => !!letGo);
    expect(uploads()).toHaveLength(1);
    expect(file.closest("form")!.style.display).toBe("none");
    if (outcome === "checking") await select(file, "Second.pdf");
    expect(uploads()).toHaveLength(1);
    await act(async () => letGo!());
    if (outcome === "cancelled" || missingDuringPick) {
      if (missingDuringPick) {
        expect(file.disabled).toBe(true);
        expect(text()).toContain("This row is gone.");
      }
      expect(input()).toBe(file);
      expect(filename()).toBe("Original.pdf");
      expect(file.closest("form")!.style.display).toBe("");
      expect(uploads()).toHaveLength(1);
      expect(writes).toHaveLength(1);
      return;
    }
    if (outcome === "verified") await select(file, "Second.pdf");
    if (["late", "same row", "new version", "gone"].includes(outcome)) {
      const reply = Promise.withResolvers<Response>();
      vi.mocked(fetch).mockImplementationOnce(() => reply.promise);
      await select(file, "Second.pdf");
      expect(uploads()).toHaveLength(2);
      if (outcome === "late") {
        await press("Cancel", file.closest("form")!);
        await press("Edit Detail: empty");
      } else {
        if (outcome === "new version") rows[0] = { ...hotel, version: hotel.version + 1 };
        if (outcome === "gone") rows = rows.slice(1);
        await press("Load current row");
        expect(button("Load current row")).toBeUndefined();
        if (outcome === "new version") expect(input().disabled).toBe(false);
      }
      await act(async () =>
        reply.resolve(jsonResponse({ ok: true, result: { file: { fileId: "second" } } })),
      );
      if (outcome !== "same row") {
        expect(text()).not.toContain("Second.pdf");
        if (outcome === "gone") {
          expect(text()).toContain("This row is gone.");
          expect(filename()).toBe("Original.pdf");
        } else expect(input()).not.toBe(file);
        expect(writes).toHaveLength(1);
        return;
      }
    }
    if (outcome === "other") {
      expect(uploads()).toHaveLength(1);
      expect(input()).toBeNull();
      return;
    }
    if (outcome === "failed") {
      expect(uploads()).toHaveLength(1);
      sessionFails = false;
      await press("Try again");
    }
    await settle(() => uploads().length === 2);
    await shows("Second.pdf");
    expect(input()).toBe(file);
    expect(host.querySelectorAll('.named-cell-editor input[type="file"]')).toHaveLength(1);
    expect(file.closest("form")!.style.display).toBe("");
    expect(writes).toHaveLength(finishOther ? 2 : 1);
    if (outcome === "same row") {
      await press("Save", file.closest("form")!);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toMatchObject({
        recordId: "hotel",
        fieldId: "detail",
        value: "second",
        expectedVersion: hotel.version,
        history: RESTORED,
      });
    }
    if (finishOther) {
      await press("Save", file.closest("form")!);
      expect(button("Load current row")).toBeDefined();
      expect(writes).toHaveLength(2);
    }
  });

  function replace() {
    replaced = true;
    rows = [{ id: "hotel", version: 4, values: { item: "Another", amount: 88 } }];
  }

  async function staleEdit() {
    rows[0] = { id: "hotel", version: 7, values: { item: "Hotel", amount: 500 } };
    await edit("1010");
    await shows("This row changed since it loaded.");
  }

  it.each(["page", "row", "unrelated", "table only"])(
    "limits a denied record read to the affected Collection (%s)",
    async (via) => {
      twoWidgets = twoTables = true;
      otherList = via === "unrelated";
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      if (via === "row") await staleEdit();
      await press("Delete", second);
      denyRows = via === "table only" ? true : 404;
      await press(via === "row" ? "Load current row" : "Refresh", first);
      if (otherList || via === "table only") {
        expect(button("Confirm delete", second)?.disabled).toBe(false);
        await press("Cancel", second);
        expect(button("New record", second)?.disabled).toBe(false);
      } else {
        expect(button("Confirm delete", second)).toBeUndefined();
        expect(button("New record", second)).toBeUndefined();
        expect(second!.textContent).not.toContain("Hotel");
      }
      expect(writes.filter((write) => write.operation === "collectionDelete")).toEqual([]);
    },
  );

  it("preserves a restored attachment draft for the owner after a sibling 404", async () => {
    twoWidgets = true;
    labelField = "attachment";
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await press("Edit Detail: empty", first);
    const file = () =>
      first!.querySelector<HTMLInputElement>('.named-cell-editor input[type="file"]')!;
    const select = async (name: string) => {
      const input = file();
      Object.defineProperty(input, "files", {
        configurable: true,
        value: [new File(["receipt"], name)],
      });
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    await select("Original.pdf");
    history_ = RESTORED;
    await press("Refresh", second);
    await settle(() => !!file());
    expect(first!.textContent).toContain("This Collection was restored");
    await sleep();
    expect(file().closest("form")!.style.display).toBe("none");
    await select("Late.pdf");
    denyRows = 404;
    await press("Refresh", second);
    expect(text()).not.toContain("Original.pdf");
    await wake();
    expect(first!.querySelector(".named-kept-value")?.textContent).toBe("Original.pdf");
    expect(first!.textContent).toContain("dohc could not confirm this change.");
    expect(first!.textContent).not.toContain("rules changed");
    expect(
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) =>
          String(url).endsWith("/api/named/collection-attachment/upload"),
        ),
    ).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  it("revokes a new sibling confirmation when crossed records reject its history", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await settle(() => !!button("Edit Amount: 960", second));
    heldPath = "collectionRecords";
    rowsHistory = () => RESTORED;
    await press("Refresh", first);
    await settle(() => !!letGo);
    rowsHistory = null;
    denyRows = true;
    await press("Refresh", second);
    denyRows = false;
    await press("Refresh", second);
    await press("Delete", second);
    expect(button("Confirm delete", second)?.disabled).toBe(false);
    listFails = true;
    await act(async () => letGo!());
    await act(async () => button("Confirm delete", second)?.click());
    expect(writes).toEqual([]);
    expect(button("Confirm delete", second)).toBeUndefined();
  });

  it("restarts a crossed denial without hiding a newly readable table", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await settle(() => !!button("Edit Amount: 960", second));
    heldPath = "collectionRecords";
    denyRows = true;
    await press("Refresh", first);
    await settle(() => !!letGo);
    denyRows = false;
    history_ = RESTORED;
    await press("Refresh", second);
    await act(async () => letGo!());
    expect(button("Edit Amount: 960", first)).toBeDefined();
    expect(button("Edit Amount: 960", second)).toBeDefined();
  });

  it("revokes Delete when a delayed page shows a third history", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await settle(() => !!button("Edit Amount: 960", second));
    heldPath = "collectionRecords";
    rowsHistory = () => "3".repeat(64);
    await press("Refresh", first);
    await settle(() => !!letGo);
    rowsHistory = null;
    history_ = RESTORED;
    await press("Refresh", second);
    await press("Delete", second);
    expect(button("Confirm delete", second)?.disabled).toBe(false);
    listFails = true;
    await act(async () => letGo!());
    await act(async () => button("Confirm delete", second)?.click());
    expect(writes).toEqual([]);
    expect(button("Confirm delete", second)).toBeUndefined();
  });

  it("reopens a refused create without read access to the table", async () => {
    denyRows = true;
    await open(ownerCanvasPath(HOME, TRIP));
    await shows("The owner has not shared");
    fates = [{ refused: { code: "invalid", message: "Too much." } }];
    await add("Ferry");
    await shows("Too much.");
    if (host.querySelector(".named-create-form")) await press("Cancel", cards());
    await press("Edit", cards());
    expect(slot()).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".named-create-form textarea")?.value).toBe(
      "Ferry",
    );
    expect(button("Delete")).toBeUndefined();
    await fill("Train");
    expect(writes).toHaveLength(2);
    expect(writes[1]!.idempotencyKey).not.toBe(writes[0]!.idempotencyKey);
  });

  it("does not install a crossed row denial during recovery", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await settle(() => !!button("Edit Amount: 960", second));
    await staleEdit();
    history_ = RESTORED;
    denyRows = true;
    heldPath = "collectionRecords";
    await press("Load current row", first);
    await settle(() => !!letGo);
    history_ = FIRST;
    denyRows = false;
    await press("Refresh", second);
    await act(async () => letGo!());
    expect(first!.textContent).not.toContain("The owner has not shared");
    expect(button("Try again", first)).toBeDefined();
    expect(button("Edit Amount: 80", second)).toBeDefined();
    expect(text()).toContain("1010");
  });

  it("keeps table choice and create controls accurate on denied reads", async () => {
    twoTables = denyRows = denyCreates = true;
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    await shows("The owner has not shared");
    const selector = () => host.querySelector<HTMLSelectElement>('select[aria-label="Table"]');
    const pick = async (table: string) => {
      const select = selector()!;
      await act(async () => {
        select.value = table;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    expect(selector()?.value).toBe("costs");
    expect(button("New record")).toBeUndefined();
    denyRows = false;
    await pick("plans");
    expect(button("Edit Plan: Hotel")).toBeDefined();
    expect(button("New record")).toBeDefined();
    denyRows = true;
    await pick("costs");
    expect(selector()?.value).toBe("costs");
    expect(button("New record")).toBeUndefined();
    expect(button("Delete")).toBeUndefined();
  });

  async function staleUndo() {
    await openTrip();
    await edit("1010");
    await settle(() => !!button("Undo"));
    rows[0] = { id: "hotel", version: 7, values: { item: "Hotel", amount: 500 } };
    await press("Undo");
    await shows("This row changed since it loaded.");
  }

  it("finishes reloading after a failed Undo meets a restore", async () => {
    await staleUndo();
    history_ = RESTORED;
    await press("Load current row");
    expect(button("Edit Amount: 500")).toBeDefined();
    expect(button("Undo")).toBeUndefined();
    expect(writes).toHaveLength(2);
  });

  it("keeps typing after a failed Undo when a sibling sees new rules", async () => {
    twoWidgets = true;
    await staleUndo();
    setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, "1234");
    replace();
    await press("Refresh", host.querySelectorAll("section.cv-card")[1]);
    expect(host.querySelector(".named-kept-value")?.textContent).toBe("1234");
    expect(writes).toHaveLength(2);
  });

  it("keeps a sibling's unsent change visible behind an independent editor", async () => {
    twoWidgets = true;
    await openTrip();
    const [first, second] = host.querySelectorAll("section.cv-card");
    await press("Edit Amount: 960", first);
    await press("Edit Amount: 960", second);
    setControlValue(second!.querySelector<HTMLInputElement>(".named-cell-editor input")!, "1010");
    fates = ["lost-request"];
    await press("Save", second);
    await shows(LOST);
    listFails = true;
    await press("Refresh", second);
    expect(slot()?.textContent).toContain("1010");
    expect(first!.querySelector(".named-cell-editor")).not.toBeNull();
    await press("Cancel", first);
    expect(slot()).toBeNull();
    expect(first!.textContent).toContain("1010");
  });

  it.each(["page", "row"])(
    "revokes a sibling confirmation before restarting a crossed %s read",
    async (via) => {
      twoWidgets = true;
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      await settle(() => !!button("Edit Amount: 960", second));
      if (via === "row") await staleEdit();
      heldPath = "collection";
      history_ = RESTORED;
      await press(via === "row" ? "Load current row" : "Refresh", first);
      await settle(() => !!letGo);
      history_ = FIRST;
      await press("Refresh", second);
      const train = button("Edit Amount: 80", second)!.closest("tr")!;
      await press("Delete", train);
      expect(button("Confirm delete", second)?.disabled).toBe(false);
      history_ = RESTORED;
      listFails = true;
      await act(async () => letGo!());
      await act(async () => button("Confirm delete", second)?.click());
      expect(writes.filter((write) => write.operation === "collectionDelete")).toEqual([]);
      expect(button("Confirm delete", second)).toBeUndefined();
    },
  );

  it.each(["page", "row", "row 404"])(
    "stops both views when a %s read loses access",
    async (via) => {
      twoWidgets = true;
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      await settle(() => !!button("Edit Amount: 960", second));
      if (via !== "page") await staleEdit();
      await press("Delete", button("Edit Amount: 80", second)!.closest("tr")!);
      denyRows = via === "row 404" ? 404 : true;
      await press(via !== "page" ? "Load current row" : "Refresh", first);
      await act(async () => button("Confirm delete", second)?.click());
      expect(writes.filter((write) => write.operation === "collectionDelete")).toEqual([]);
      expect(button("Edit Amount: 80")).toBeUndefined();
      if (via !== "page") expect(slot()?.textContent).toContain("1010");
    },
  );

  it("uses the latest value and version from the required full recovery read", async () => {
    await openTrip();
    await staleEdit();
    history_ = RESTORED;
    heldPath = "collectionRecords";
    await press("Load current row");
    await settle(() => !!letGo);
    rows[0] = { id: "hotel", version: 8, values: { item: "Hotel", amount: 600 } };
    await act(async () => letGo!());
    expect(text()).toContain("It now says: 600");
    await press("Save");
    expect(writes.at(-1)).toMatchObject({ expectedVersion: 8, history: RESTORED });
  });

  it("finishes loading when rules change during the required recovery read", async () => {
    await open(ownerPagePath(HOME));
    await press("Trip budget");
    await settle(() => !!button("Edit Amount: 960"));
    await staleEdit();
    history_ = RESTORED;
    heldPath = "collectionRecords";
    await press("Load current row");
    await settle(() => !!letGo);
    replace();
    await act(async () => letGo!());
    expect(button("Edit Plan: Another")).toBeDefined();
    expect(slot()?.textContent).toContain("1010");
    expect(button("Save")).toBeUndefined();
  });

  it("copies an existing selection named only by the picker after a lost answer", async () => {
    labelField = "relation";
    manyRelations = true;
    rows[0]!.values.detail = ["person-id"];
    await openTrip();
    await press("Edit Detail: person-id");
    await shows("Maya");
    const options = host.querySelectorAll<HTMLInputElement>(
      '.named-cell-editor input[type="checkbox"]',
    );
    expect(options[0]!.checked).toBe(true);
    await act(async () => options[1]!.click());
    fates = ["lost-answer"];
    await press("Save");
    await shows(LOST);
    expect(host.querySelector(".named-kept-value")?.textContent).toBe("Maya, Ana");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await press("Copy unsent change");
    expect(writeText).toHaveBeenCalledWith("Maya, Ana");
    expect(writes[0]?.value).toEqual(["person-id", "other-id"]);
    await press("Try again");
    await settle(() => !!button("Edit Detail: Maya, Ana"));
    expect(writes[1]).toEqual(writes[0]);
  });

  it.each([false, true])(
    "keeps the selected name through reopening until deselected (reselect %s)",
    async (reselect) => {
      labelField = "relation";
      manyRelations = true;
      await openTrip();
      await press("Edit Detail: empty");
      await shows("Maya");
      const choose = async (index: number) =>
        act(async () =>
          host
            .querySelectorAll<HTMLInputElement>('.named-cell-editor input[type="checkbox"]')
            [index]!.click(),
        );
      await choose(0);
      fates = [{ refused: { code: "invalid", message: "Try another." } }];
      await press("Save");
      await shows("Try another.");
      if (button("Cancel", cards())) await press("Cancel", cards());
      refreshedLabel = "Mia";
      await press("Edit", cards());
      await shows("Mia");
      if (reselect) {
        await choose(0);
        await choose(0);
      }
      await choose(1);
      fates = ["lost-request"];
      await press("Save");
      await shows("dohc could not confirm this change.");
      expect(host.querySelector(".named-kept-value")?.textContent).toBe(
        reselect ? "Mia, Ana" : "Maya, Ana",
      );
      expect(writes[1]?.value).toEqual(["person-id", "other-id"]);
      expect(writes[1]).not.toHaveProperty("relationLabels");
    },
  );

  it.each([
    [undefined, "lost"],
    ["Mia", "lost"],
    [undefined, "saved"],
    ["Mia", "saved"],
    [undefined, "retried"],
    ["Mia", "retried"],
  ] as const)(
    "keeps both selected names when a refresh supplies %s and the answer is %s",
    async (label, outcome) => {
      labelField = "relation";
      manyRelations = true;
      const finish = await delayedAdd();
      heldPath = "collection";
      await act(async () => finish());
      await settle(() => !!letGo);
      await press("Edit Detail: empty");
      await shows("Maya");
      const options = () =>
        host.querySelectorAll<HTMLInputElement>('.named-cell-editor input[type="checkbox"]');
      await act(async () => options()[0]!.click());
      refreshedLabel = label;
      await act(async () => letGo!());
      await act(async () => options()[1]!.click());
      if (outcome !== "saved") fates = ["lost-answer"];
      await press("Save");
      if (outcome !== "saved") {
        await shows(LOST);
        expect(host.querySelector(".named-kept-value")?.textContent).toBe("Maya, Ana");
        if (outcome === "retried") {
          await press("Try again");
          expect(writes[2]).toEqual(writes[1]);
        }
      }
      if (outcome !== "lost") expect(button(`Edit Detail: ${label ?? "Maya"}, Ana`)).toBeDefined();
      expect(writes[1]?.value).toEqual(["person-id", "other-id"]);
    },
  );

  it.each(["before", "after"])(
    "keeps Add's selected name separate when the picker answers %s the table refresh",
    async (order) => {
      labelField = "relation";
      manyRelations = true;
      rows[1]!.values.detail = ["person-id"];
      refreshedLabel = "Maya";
      const finish = await delayedAdd();
      heldPath = "collection";
      await act(async () => finish());
      await settle(() => !!letGo);
      const refresh = letGo!;
      letGo = null;
      heldPath = "collectionRelationOptions";
      await press("New record");
      await settle(() => !!letGo);
      const toggle = () =>
        host.querySelector<HTMLInputElement>('.named-create-form input[type="checkbox"]')!;
      if (order === "before") {
        await act(async () => letGo!());
        await act(async () => toggle().click());
      }
      refreshedLabel = "Mia";
      await act(async () => refresh());
      expect(button("Edit Detail: Mia")).toBeDefined();
      if (order === "after") {
        await act(async () => letGo!());
        expect(button("Edit Detail: Mia")).toBeDefined();
        await act(async () => toggle().click());
      }
      await act(async () => toggle().click());
      expect(toggle().checked).toBe(false);
      await act(async () => toggle().click());
      expect(button("Edit Detail: Mia")).toBeDefined();
      // A request that never reached the server can still be re-entered.
      fates = ["lost-request", { refused: { code: "invalid", message: "No." } }];
      await fill("Bus");
      await shows(LOST);
      const summary = "Item: Bus\nDetail: Maya";
      expect(host.querySelector(".named-kept-value")?.textContent).toBe(summary);
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      await press("Copy unsent change");
      expect(writeText).toHaveBeenCalledWith(summary);
      const request = writes.at(-1)!;
      expect(request.values?.detail).toEqual(["person-id"]);
      await press("Try again");
      await press("Add again");
      expect(writes.at(-1)).toEqual(request);
      await settle(() => !!toggle());
      expect(toggle().checked).toBe(true);
      fates = ["lost-request"];
      await press("Save record");
      await shows(LOST);
      expect(host.querySelector(".named-kept-value")?.textContent).toBe(summary);
      expect(writes.at(-1)!.values).toEqual(request.values);
      expect(writes.at(-1)!.idempotencyKey).not.toBe(request.idempotencyKey);
    },
  );

  it("never replaces a refreshed row name when toggling an older picker option", async () => {
    labelField = "relation";
    manyRelations = true;
    rows[1]!.values.detail = ["person-id"];
    refreshedLabel = "Maya";
    const finish = await delayedAdd();
    heldPath = "collection";
    await act(async () => finish());
    await settle(() => !!letGo);
    await press("Edit Detail: empty");
    const toggle = () =>
      host.querySelector<HTMLInputElement>('.named-cell-editor input[type="checkbox"]')!;
    await settle(() => !!toggle());
    await act(async () => toggle().click());
    refreshedLabel = "Mia";
    await act(async () => letGo!());
    expect(button("Edit Detail: Mia")).toBeDefined();
    await act(async () => toggle().click());
    expect(button("Edit Detail: Mia")).toBeDefined();
    await act(async () => toggle().click());
    expect(button("Edit Detail: Mia")).toBeDefined();
    fates = ["lost-request"];
    await press("Save");
    await shows(LOST);
    expect(host.querySelector(".named-kept-value")?.textContent).toBe("Maya");
  });

  it.each([
    ["relation", "replacement"],
    ["attachment", "replacement"],
    ["relation", "compatible"],
    ["relation", "before selection"],
    ["attachment", "compatible"],
  ] as const)("keeps the selected %s label across a refresh (%s)", async (kind, refresh) => {
    labelField = kind;
    const finish = await delayedAdd();
    if (refresh === "replacement") replace();
    heldPath = "collection";
    await act(async () => finish());
    await settle(() => !!letGo);
    await press("Edit Detail: empty");
    const label = kind === "relation" ? "Maya" : "Receipt.pdf";
    if (kind === "relation") {
      await shows(label);
      if (refresh === "before selection") await act(async () => letGo!());
      await act(async () =>
        host.querySelector<HTMLInputElement>('.named-cell-editor input[type="radio"]')!.click(),
      );
    } else {
      const file = host.querySelector<HTMLInputElement>('.named-cell-editor input[type="file"]')!;
      Object.defineProperty(file, "files", { value: [new File(["receipt"], label)] });
      await act(async () => {
        file.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await shows(label);
    }
    if (refresh !== "before selection") await act(async () => letGo!());
    if (refresh !== "replacement") {
      fates = ["lost-answer"];
      await press("Save");
      await shows(LOST);
    }
    expect(host.querySelector(".named-kept-value")?.textContent).toBe(label);
    expect(writes).toHaveLength(refresh === "replacement" ? 1 : 2);
  });

  it.each(["Delete", "Edit", "Undo"])(
    "does not move %s to another table with matching IDs",
    async (action) => {
      const finish = await delayedAdd();
      if (action === "Delete") await press("Delete");
      else {
        await press("Edit Item: Hotel");
        setControlValue(
          host.querySelector<HTMLTextAreaElement>(".named-cell-editor textarea")!,
          "Draft",
        );
        if (action === "Undo") {
          await press("Save");
          await settle(() => !!button("Undo"));
        }
      }
      replace();
      if (action === "Undo") rows[0]!.version = 5;
      heldPath = "collectionRecords";
      await act(async () => finish());
      await settle(() => letGo !== null);
      const submit = action === "Delete" ? "Confirm delete" : action === "Edit" ? "Save" : "Undo";
      expect(button(submit)).toBeUndefined();
      if (action === "Edit") expect(text()).toContain("Draft");
      await act(async () => letGo!());
      await settle(() => !!button("Edit Plan: Another"));
      expect(button(submit)).toBeUndefined();
      if (action === "Edit") expect(button("Copy unsent change")).toBeDefined();
      expect(writes).toHaveLength(action === "Undo" ? 2 : 1);
      expect(items()).toEqual(["Another"]);
    },
  );

  it("keeps partial numbers and the original change when a single-row read finishes late", async () => {
    const finish = await delayedAdd();
    rows[0] = { id: "hotel", version: 7, values: { item: "Hotel", amount: 80 } };
    await edit("1010");
    await shows("This row changed since it loaded.");
    heldPath = "collectionRecords";
    await press("Load current row");
    await settle(() => !!letGo);
    setControlValue(host.querySelector<HTMLInputElement>(".named-cell-editor input")!, "1,2.");
    replace();
    await act(async () => finish());
    await act(async () => letGo!());
    expect(text()).toContain("1,2.");
    expect(slot()?.textContent).toContain("1010");
    expect(button("Save")).toBeUndefined();
    expect(writes).toHaveLength(2);
  });

  it.each(["widget", "retry", "missing history"])(
    "revokes a sibling delete when %s observes a restore",
    async (via) => {
      twoWidgets = via === "widget";
      await openTrip();
      const [first, second] = host.querySelectorAll("section.cv-card");
      if (twoWidgets) await settle(() => !!button("Edit Amount: 960", second));
      else {
        fates = ["lost-request"];
        await edit("95", "Edit Amount: 80");
        await shows("dohc could not confirm this change.");
      }
      await press("Delete", first);
      expect(button("Confirm delete", first)?.disabled).toBe(false);
      history_ = via === "missing history" ? undefined : RESTORED;
      rows[0] = { id: "hotel", version: 4, values: { item: "Another person", amount: 88 } };
      heldPath = "collectionRecords";
      if (twoWidgets) {
        await press("Refresh", second);
        await settle(() => !!letGo);
      } else {
        await press("Try again");
        await shows("It may have saved.");
      }
      await act(async () => button("Confirm delete", first)?.click());
      if (letGo) await act(async () => letGo!());
      expect(button("Confirm delete", first)).toBeUndefined();
      expect(writes.filter((w) => w.operation === "collectionDelete")).toEqual([]);
      expect(rows[0]?.values.amount).toBe(88);
    },
  );

  it.each([true, false])(
    "does not install a late first page after an incompatible observation (restored %s)",
    async (restored) => {
      twoWidgets = true;
      heldPath = "collectionRecords";
      await open(ownerCanvasPath(HOME, TRIP));
      await settle(() => !!letGo && !!button("Edit Item: Hotel"));
      const widgets = [...host.querySelectorAll("section.cv-card")];
      const early = widgets.find((each) => button("Edit Item: Hotel", each))!;
      const late = widgets.find((each) => each !== early)!;
      if (restored) {
        history_ = RESTORED;
        rows = [{ id: "hotel", version: 4, values: { item: "Another person", amount: 88 } }];
      }
      await press("Refresh", early);
      await settle(
        () => !!button(restored ? "Edit Item: Another person" : "Edit Item: Hotel", early),
      );
      await act(async () => letGo!());
      expect(!!button("Edit Item: Hotel", late)).toBe(!restored);
    },
  );

  it.each(["refresh", "dialog", "preflight", "late success"])(
    "protects a historyless edit across %s",
    async (via) => {
      history_ = undefined;
      await openTrip();
      if (via === "late success") heldPath = "collectionEdit";
      else fates = ["lost-request"];
      await edit("1010");
      if (via === "late success") await settle(() => !!letGo);
      else await shows("dohc could not confirm this change.");
      if (via === "dialog" || via === "preflight") {
        await press("Try again");
        await asked();
      }
      history_ = RESTORED;
      rows = [{ id: "hotel", version: 4, values: { item: "Another person", amount: 88 } }];
      if (via !== "preflight") await press("Refresh");
      if (dialog()) await press("Try again", dialog()!);
      if (letGo) await act(async () => letGo!());
      expect(rows[0]!.values.amount).toBe(88);
      expect(writes).toHaveLength(1);
      await shows("It may have saved.");
      expect(text()).toContain("1010");
      await press("Load current row");
      await shows("It now says: 88");
      expect(writes).toHaveLength(1);
      await press("Save");
      await settle(() => writes.length === 2);
      expect(writes[1]?.history).toBe(RESTORED);
      expect(writes[1]?.idempotencyKey).not.toBe(writes[0]!.idempotencyKey);
    },
  );
});
