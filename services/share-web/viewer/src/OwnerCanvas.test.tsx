// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newCanvas, type Card } from "@dohc/workspace-contracts/canvas";
import type {
  BrowserCanvasDestination,
  BrowserCanvases,
} from "@dohc/workspace-contracts/canvas-view";
import "./OwnerCanvas";
import WorkspaceApp from "./WorkspaceApp";
import { writeDraft } from "./drafts";
import { landingHome, lastCanvas, rememberCanvas } from "./lastCanvas";
import { liveSession } from "./liveTesting";
import { memberDocument, openMemberPage } from "./memberLive";
import "./MemberLivePage";
import { jsonResponse, setControlValue, settle } from "./testing";
import { ownerCanvasPath, workspaceTarget } from "./workspaceTarget";

// An owner's canvases in a browser: what each widget shows, opening one, and what happens when a read fails,
// the account signs out or a list has an unsaved change.

vi.mock("./memberLive", () => ({
  openMemberPage: vi.fn(),
  memberPageReady: vi.fn(),
  memberDocument: vi.fn(),
}));

const HOME = "home-1",
  TRIP = "11111111-1111-4111-8111-111111111111",
  WORK = "22222222-2222-4222-8222-222222222222",
  BROKEN = "33333333-3333-4333-8333-333333333333",
  AMOUNT = "44444444-4444-4444-8444-444444444444",
  ROOM = "wire-room",
  LIMIT = "A browser opens a home with up to 256 canvases. This home has at least 257.";
const ref = (letter: string) => letter.repeat(43);
const PLAN = {
  kind: "file" as const,
  path: "trip/plan.md",
  objectId: "object-plan",
  blobSha256: "a".repeat(64),
  contentKind: "text" as const,
};
const LIST = {
  kind: "collection" as const,
  datasetId: "budget",
  tableId: "costs",
  name: "Trip budget",
};

let cardCount = 0;
const card = (reference: string, extra: object = {}): Card =>
  ({
    id: `00000000-0000-4000-8000-${String(++cardCount).padStart(12, "0")}`,
    reference,
    z: cardCount,
    bounds: { x: 0, y: cardCount * 400, width: 400, height: 300 },
    ...extra,
  }) as Card;

function trip(
  cards: Card[],
  references: Record<string, BrowserCanvasDestination> = {},
): NonNullable<BrowserCanvases["canvas"]> {
  return {
    layout: { ...newCanvas("Trip", TRIP), roomId: ROOM, cards },
    objectId: "object-canvas",
    revision: "f".repeat(64),
    hasDrawing: false,
    room: { channelWireId: ROOM },
    references,
  };
}

let host: HTMLDivElement,
  root: Root,
  narrow: boolean,
  canvases: Record<string, NonNullable<BrowserCanvases["canvas"]>>,
  // Each canvas read's body, in order.
  reads: Array<{ workspaceId: string; canvasId?: string }>,
  // The status canvas reads fail with, while set.
  failing: number | null,
  user: { id: string; name: string } | null,
  accountFails: boolean,
  listingFails: number,
  // Answers a session read that is held, while set.
  holdAccount: ((answer: () => void) => void) | null,
  blobsMissing: boolean,
  records: Array<Record<string, unknown>>,
  // How a server answers a list's saved filters, when it won't run them.
  refuseQuery: "unsupported" | 400 | 503 | null,
  signOutFails: boolean,
  posts: Array<Record<string, unknown>>,
  logs: Array<(page: object) => void>,
  texts: Record<string, string>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  narrow = false;
  cardCount = 0;
  canvases = {};
  reads = [];
  failing = null;
  user = { id: "ana", name: "Ana" };
  records = [];
  refuseQuery = null;
  signOutFails = accountFails = blobsMissing = false;
  holdAccount = null;
  listingFails = 0;
  posts = [];
  logs = [];
  texts = { ["a".repeat(64)]: "# Plan\n\nLeave at nine." };
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width") ? narrow : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
  vi.stubGlobal("fetch", vi.fn(answer));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  sessionStorage.clear();
  writeDraft("unsent-edits", "");
  vi.resetAllMocks();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

const held = <T,>(
  signal: AbortSignal | null | undefined,
  hold: (done: (value: T) => void) => void,
) =>
  new Promise<T>((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    hold(resolve);
  });

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "https://share.test"),
    body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  switch (url.pathname) {
    case "/api/account/session":
      if (holdAccount) await held<void>(init?.signal, holdAccount);
      if (accountFails) return jsonResponse({ ok: false }, 503);
      return jsonResponse({ user });
    case "/api/account/sign-in":
      user = { id: "ana", name: "Ana" };
      return jsonResponse({ ok: true });
    case "/api/workspaces":
      return jsonResponse({ ok: true, owned: [{ workspaceId: HOME, name: "Trips" }], joined: [] });
    case "/api/account/sign-out":
      if (signOutFails) return jsonResponse({ ok: false }, 503);
      user = null;
      return jsonResponse({ ok: true });
    case "/api/named/canvases": {
      const { canvasId } = body as { canvasId?: string };
      reads.push(body as (typeof reads)[number]);
      if (failing)
        return jsonResponse({ ok: false, error: failing === 413 ? LIMIT : "unavailable" }, failing);
      return jsonResponse({
        ok: true,
        userId: user?.id ?? "nobody",
        workspaceId: HOME,
        cursor: 7,
        epochLogFloor: 0,
        canvases: [
          ...Object.values(canvases).map(({ layout }) => ({
            id: layout.id,
            title: layout.title,
            status: "ready" as const,
          })),
          { id: BROKEN, status: "unreadable" },
        ],
        canvas: canvasId ? (canvases[canvasId] ?? null) : (Object.values(canvases)[0] ?? null),
      } satisfies BrowserCanvases);
    }
    case "/api/view/current":
      if (listingFails-- > 0) return jsonResponse({ ok: false }, 503);
      return jsonResponse({
        ok: true,
        access: "view",
        subjectName: null,
        effectiveSelector: { paths: [], versionId: null },
        lastSettledKnown: false,
        lastSettledAtMs: null,
        files: [{ path: "trip/map.png", blobSha256: "c".repeat(64), contentKind: "binary" }],
        nextCursor: 7,
        epochLogFloor: 0,
      });
    case "/api/workspaces/search":
      return jsonResponse({
        ok: true,
        userId: user?.id ?? "nobody",
        workspaceId: HOME,
        result: {
          status: "ready",
          results: [PLAN.path, "trip/far.md"].map((path) => ({
            path,
            title: path === PLAN.path ? "Plan" : "Far",
            snippet: "",
          })),
          indexBuilding: false,
          truncated: false,
          complete: true,
        },
      });
    case "/api/view/log":
      return held(init?.signal, (done) =>
        logs.push((page) =>
          done(jsonResponse({ ops: [], hasMore: false, epochLogFloor: 0, ...page })),
        ),
      );
    case "/api/named/collections": {
      const { operation, args } = body as {
        operation: string;
        args: Record<string, unknown>;
      };
      if (operation === "collection")
        return jsonResponse({
          ok: true,
          result: {
            datasetId: "budget",
            name: "Trip budget",
            revision: 1,
            revisionSha256: "a".repeat(64),
            tables: ["people", "costs"].map((tableId) => ({
              tableId,
              name: tableId,
              primaryFieldId: null,
              canCreate: false,
              canDelete: false,
              fields: [
                {
                  fieldId: AMOUNT,
                  name: "Amount",
                  type: "number",
                  editable: true,
                  reversible: false,
                },
              ],
            })),
          },
        });
      records.push(args);
      if (typeof refuseQuery === "number" && (args.search || args.filters || args.sort))
        return jsonResponse({ ok: false, code: "bad_request" }, refuseQuery);
      if (refuseQuery && (args.search || args.filters || args.sort))
        return jsonResponse({
          ok: true,
          result: { status: "unavailable", reason: "unsupported-query" },
        });
      return jsonResponse({
        ok: true,
        result: {
          status: "ready",
          rows: [{ id: "hotel", version: 4, values: { [AMOUNT]: 960 } }],
          nextCursor: null,
          files: {},
        },
      });
    }
    case "/api/named-chat/channels":
      return jsonResponse({
        shareId: `owner:${HOME}`,
        userId: "ana",
        maxPostBytes: 9000,
        maxBodyBytes: 8000,
        moderates: true,
        channels: [
          { channelWireId: "wire-food", name: "food" },
          { channelWireId: ROOM, name: "room" },
        ].map((group) => ({ ...group, kind: "channel", type: "both", access: "read-write" })),
      });
    case "/api/named-chat/messages": {
      const message = (relaySeq: number, text: string) => ({
        relaySeq,
        messageId: `m${relaySeq}`,
        threadId: `t${relaySeq}`,
        authorUserId: "ana",
        authorDisplayName: "Ana",
        authorKind: "human",
        linkAgent: false,
        authorOwnerDisplayName: null,
        createdAtMs: relaySeq * 1000,
        body: text,
        bodyTooLarge: false,
        lane: "posts",
        parentMessageId: null,
        startsPost: true,
      });
      const shareId = `owner:${HOME}`;
      if (init?.method === "POST") {
        posts.push(body);
        return jsonResponse({
          shareId,
          channelWireId: body.channelWireId,
          message: message(30, String(body.body)),
        });
      }
      if (url.searchParams.has("since")) return held(init?.signal, () => {});
      return jsonResponse({
        shareId,
        channelWireId: url.searchParams.get("channelWireId"),
        nextCursor: 20,
        olderCursor: null,
        messages: [
          message(3, url.searchParams.get("channelWireId") === ROOM ? "Room news" : "Snacks"),
        ],
      });
    }
    case "/api/named-chat/wakes":
      return jsonResponse({ ...body, wakes: [] });
  }
  if (url.pathname.startsWith("/api/view/blob/") && blobsMissing)
    return jsonResponse({ ok: false, error: "not_found" }, 404);
  if (url.pathname.startsWith("/api/view/blob/"))
    return new Response(texts[url.pathname.slice("/api/view/blob/".length)] ?? "", {
      headers: { "content-type": "text/plain" },
    });
  throw Error(`Unexpected ${url.pathname}`);
}

async function open(canvasId = "") {
  history.replaceState(null, "", ownerCanvasPath(HOME, canvasId));
  const target = workspaceTarget(location.pathname, location.search)!;
  await act(async () => root.render(<WorkspaceApp target={target} />));
}
const shows = (text: string) => settle(() => host.textContent!.includes(text));
const widget = (name: string) =>
  host.querySelector<HTMLElement>(`section.cv-card[aria-label="${name}"]`)!;
const button = (name: string, within: ParentNode = host) =>
  [...within.querySelectorAll("button")].find(
    (each) => each.getAttribute("aria-label") === name || each.textContent === name,
  )!;
const press = (name: string, within?: ParentNode) => act(async () => button(name, within).click());
const link = (within: Element) => {
  const found = within.querySelector("a")!;
  return [found.textContent, found.getAttribute("href")];
};

it("opens the last canvas used here, names it in the address and says what every widget is", async () => {
  canvases = {
    [WORK]: { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } },
    [TRIP]: trip(
      [
        card(ref("a")),
        card(ref("b")),
        card("room"),
        card("browser", { browser: { url: "https://trains.example/times" } }),
        card(ref("c")),
        card(ref("d")),
        card(ref("e")),
        card(ref("f")),
        card("spacewarp"),
      ],
      {
        [ref("a")]: PLAN,
        [ref("b")]: LIST,
        [ref("c")]: { kind: "documentCollection", path: "trip/Notes & more" },
        [ref("d")]: { kind: "app", name: "Packing", url: `/s/apps/pub-1/${"0".repeat(64)}` },
        [ref("e")]: { kind: "app", name: "Private app", url: null },
        [ref("f")]: { kind: "unavailable" },
      },
    ),
  };
  rememberCanvas("ana", HOME, TRIP);
  await open();
  await shows("Leave at nine.");
  await shows("Room news");
  await settle(() => host.querySelector("table") !== null);
  expect(host.querySelector("h1")!.textContent).toBe("Trip");
  expect(new URLSearchParams(location.search).get("canvas")).toBe(TRIP);
  expect(host.querySelector('[aria-current="page"]')!.textContent).toBe("Trip");
  expect(link(widget("trains.example"))).toEqual(["Open page", "https://trains.example/times"]);
  expect(link(widget("Notes & more"))).toEqual([
    "Open in Files",
    `/s/workspace/owner/${HOME}?file=trip%2FNotes%20%26%20more`,
  ]);
  expect(link(widget("Packing"))).toEqual(["Open app", `/s/apps/pub-1/${"0".repeat(64)}`]);
  for (const [name, says] of [
    ["Private app", "Open this app in the dohc app."],
    ["Widget", "This can't open in a browser. Open it in the dohc app."],
    ["Newer widget", "This widget needs a newer dohc. Open this canvas in the dohc app."],
  ] as const)
    expect(widget(name).querySelector(".cv-body")!.textContent).toBe(says);
  // The Room is one Group. The home's other Groups stay in Files.
  expect(widget("Room").textContent).not.toContain("food");
  expect(widget("Room").textContent).not.toContain("Snacks");
});

it("posts in the Room from the canvas", async () => {
  canvases = { [TRIP]: trip([card("room")]) };
  await open(TRIP);
  await shows("Room news");
  const box = widget("Room").querySelector("textarea")!;
  setControlValue(box, "Tickets are booked.");
  await press("Send", widget("Room"));
  await settle(() => posts.length > 0);
  expect(posts[0]).toMatchObject({ channelWireId: ROOM, body: "Tickets are booked." });
});

it("opens a list at its own table with its saved filters, and shows every record when they can't run", async () => {
  const view = {
    kind: "board",
    search: "",
    filters: [{ fieldId: AMOUNT, value: 960 }],
    sort: { fieldId: AMOUNT, direction: "desc" },
  };
  canvases = { [TRIP]: trip([card(ref("b"), { view })], { [ref("b")]: LIST }) };
  await open(TRIP);
  await settle(() => host.querySelector("table") !== null);
  expect(records).toEqual([
    { datasetId: "budget", tableId: "costs", filters: view.filters, sort: view.sort },
  ]);
  expect(host.textContent).toContain("Saved as a board. A browser shows it as a table.");
  expect(host.querySelector('select[aria-label="Table"]')).toBeNull();

  // A filter on a field that has since gone is refused with 400.
  for (const refusal of ["unsupported", 400] as const) {
    refuseQuery = null;
    await press("Refresh");
    await settle(() => !host.textContent!.includes("aren't applied here"));
    refuseQuery = refusal;
    await press("Refresh");
    await shows("This widget's saved filters and sort aren't applied here.");
    expect(records.at(-1)).toEqual({ datasetId: "budget", tableId: "costs" });
    expect(button("Edit Amount: 960")).toBeDefined();
  }
  // A passing failure never shows other records in place of the filtered ones.
  refuseQuery = 503;
  const asked = records.length;
  await press("Refresh");
  await settle(() => button("Try again") !== undefined);
  expect(records).toHaveLength(asked + 1);
});

it("on a phone, a tap opens a widget to fill the view and Back returns to the list", async () => {
  narrow = true;
  canvases = {
    [TRIP]: trip([card(ref("a")), card(ref("f"))], {
      [ref("a")]: PLAN,
      [ref("f")]: { kind: "unavailable" },
    }),
  };
  await open(TRIP);
  await shows("Leave at nine.");
  const plan = widget("plan");
  expect(plan.querySelector(".cv-body")!.hasAttribute("inert")).toBe(true);
  await act(async () => plan.querySelector<HTMLElement>(".cv-frame")!.click());
  expect(plan.hasAttribute("data-open")).toBe(true);
  expect(plan.querySelector(".cv-body")!.hasAttribute("inert")).toBe(false);
  await act(async () => history.back());
  await settle(() => !plan.hasAttribute("data-open"));
  // One that can't work here has nothing more to open.
  await act(async () => widget("Widget").querySelector<HTMLElement>(".cv-frame")!.click());
  expect(widget("Widget").hasAttribute("data-open")).toBe(false);
});

it("asks before another canvas or signing out discards an unsaved list change", async () => {
  canvases = {
    [TRIP]: trip([card(ref("b"))], { [ref("b")]: LIST }),
    [WORK]: { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } },
  };
  await open(TRIP);
  await settle(() => host.querySelector("table") !== null);
  await press("Edit Amount: 960");
  setControlValue(host.querySelector<HTMLInputElement>("form input")!, "1010");
  await press("Work");
  await settle(() => host.querySelector("dialog") !== null);
  await press("Cancel", host.querySelector("dialog")!);
  expect(host.querySelector("h1")!.textContent).toBe("Trip");
  expect(host.querySelector<HTMLInputElement>("form input")!.value).toBe("1010");
  await press("Sign out");
  await settle(() => host.querySelector("dialog") !== null);
  expect(user).not.toBeNull();
  await press("Cancel", host.querySelector("dialog")!);
  await press("Work");
  await settle(() => host.querySelector("dialog") !== null);
  await press("Discard");
  await settle(() => host.querySelector("h1")?.textContent === "Work");
  expect(new URLSearchParams(location.search).get("canvas")).toBe(WORK);
});

const find = async (query: string) => {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  });
  const dialog = host.querySelector<HTMLDialogElement>("dialog.home-search")!;
  setControlValue(dialog.querySelector("input")!, query);
  await settle(() => dialog.querySelectorAll("a").length === 2);
  return [...dialog.querySelectorAll("a")];
};

it("opens a page found by search in its own widget", async () => {
  canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
  await open(TRIP);
  await shows("Leave at nine.");
  const [plan] = await find("nine");
  await act(async () => plan!.click());
  expect(host.querySelector("dialog")).toBeNull();
  expect(widget("plan").hasAttribute("data-open")).toBe(true);
});

it("asks before a page found by search takes the place of an unsaved change", async () => {
  canvases = { [TRIP]: trip([card(ref("b"))], { [ref("b")]: LIST }) };
  await open(TRIP);
  await settle(() => host.querySelector("table") !== null);
  await press("Edit Amount: 960");
  setControlValue(host.querySelector<HTMLInputElement>("form input")!, "1010");
  const [, far] = await find("far");
  await act(async () => far!.click());
  await settle(() => host.querySelector("dialog") !== null);
  expect(host.querySelector("dialog.home-search")).toBeNull();
  await press("Cancel", host.querySelector("dialog")!);
  expect(host.querySelector<HTMLInputElement>("form input")!.value).toBe("1010");
});

/** Long enough for a request or a step back that shouldn't happen. */
const pause = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
const returns = () => act(async () => void window.dispatchEvent(new Event("online")));

it("keeps an unsaved list change when its widget changes, goes away or its canvas is deleted elsewhere", async () => {
  const list = card(ref("b"));
  canvases = { [TRIP]: trip([list], { [ref("b")]: LIST }) };
  await open(TRIP);
  await settle(() => host.querySelector("table") !== null);
  await press("Edit Amount: 960");
  setControlValue(host.querySelector<HTMLInputElement>("form input")!, "1010");
  const typed = () => host.querySelector<HTMLInputElement>("form input")?.value;

  const sort = { fieldId: AMOUNT, direction: "desc" as const };
  const after = [
    trip([{ ...list, view: { kind: "table", search: "", filters: [], sort } } as Card], {
      [ref("b")]: LIST,
    }),
    trip([list], { [ref("b")]: { kind: "unavailable" } }),
    trip([]),
    null,
  ];
  for (const now of after) {
    canvases = now ? { [TRIP]: now } : {};
    const before = reads.length;
    await returns();
    await settle(() => reads.length > before);
    await act(async () => {});
    expect(typed()).toBe("1010");
  }
  canvases = { [TRIP]: after[0]! };
  await returns();
  await press("Cancel", host.querySelector("form")!);
  await settle(() => records.at(-1)?.sort !== undefined);
  expect(typed()).toBeUndefined();
});

it("leaves no discarded change on screen when signing out then fails", async () => {
  canvases = { [TRIP]: trip([card(ref("b"))], { [ref("b")]: LIST }) };
  await open(TRIP);
  await settle(() => host.querySelector("table") !== null);
  await press("Edit Amount: 960");
  setControlValue(host.querySelector<HTMLInputElement>("form input")!, "1010");
  signOutFails = true;
  await press("Sign out");
  await press("Discard");
  await settle(() => host.querySelector(".cv-alert") !== null);
  await settle(() => button("Edit Amount: 960") !== undefined);
  expect(host.querySelector("form input")).toBeNull();
});

const wrote = (relaySeq: number, path: string, before: string | null, after: string) => ({
  relaySeq,
  recordedAtMs: relaySeq,
  opKind: "moment.append",
  payload: {
    versionId: "main",
    objectId: path === PLAN.path ? PLAN.objectId : `object-${path}`,
    operation: "write",
    ...(before ? { payloadBeforePath: path, payloadBeforeBlobSha256: before } : {}),
    payloadAfterPath: path,
    payloadAfterBlobSha256: after,
    payloadAfterContentKind: "text",
  },
});

it("reads the canvas again when a file it shows or another canvas moves, not for messages or other files", async () => {
  canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
  await open(TRIP);
  await shows("Leave at nine.");
  const after = "b".repeat(64);
  const page = async (nextCursor: number, ops: object[] = []) => {
    const held = logs.length;
    await settle(() => logs.length >= held);
    await act(async () => logs.at(-1)!({ nextCursor, ops }));
    await settle(() => logs.length > held);
  };
  await settle(() => logs.length === 1);
  await page(9);
  await page(10, [wrote(10, "elsewhere.md", null, after)]);
  await page(11, [wrote(11, "elsewhere.md", after, "c".repeat(64))]);
  expect(reads).toHaveLength(1);

  texts[after] = "Leave at ten.";
  canvases[TRIP]!.references[ref("a")] = { ...PLAN, blobSha256: after };
  await page(12, [wrote(12, PLAN.path, PLAN.blobSha256, after)]);
  await shows("Leave at ten.");
  expect(reads).toHaveLength(2);
  expect(host.textContent).not.toContain("May be out of date");

  canvases[WORK] = { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } };
  await page(13, [wrote(13, `canvas-${WORK}/canvas.dohc.json`, null, after)]);
  await settle(() => button("Work") !== undefined);
  expect(reads).toHaveLength(3);
});

it("asks for nothing while its tab is hidden, and catches up when the person returns", async () => {
  canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
  await open(TRIP);
  await settle(() => logs.length === 1);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const turn = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await turn();
  await act(async () =>
    logs[0]!({ nextCursor: 9, ops: [wrote(9, PLAN.path, PLAN.blobSha256, "b".repeat(64))] }),
  );
  await returns();
  await pause();
  expect([reads.length, logs.length]).toEqual([1, 1]);
  visibility.mockRestore();
  await turn();
  await settle(() => logs.length === 2);
  expect(reads).toHaveLength(2);
});

it("reads a canvas opened in a hidden tab once, and follows it when the person looks", async () => {
  canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await open(TRIP);
  await shows("Leave at nine.");
  await pause();
  expect([reads.length, logs.length]).toEqual([1, 0]);
  visibility.mockRestore();
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await settle(() => logs.length === 1);
});

it("asks once for the files that several widgets are missing", async () => {
  canvases = {
    [TRIP]: trip([card(ref("a")), card(ref("b"))], {
      [ref("a")]: PLAN,
      [ref("b")]: { ...PLAN, path: "trip/packing.md", objectId: "object-packing" },
    }),
  };
  blobsMissing = true;
  await open(TRIP);
  await settle(
    () =>
      [...host.querySelectorAll("button")].filter((each) => each.textContent === "Try again")
        .length === 2,
  );
  expect(reads).toHaveLength(2);
});

it("closes a question over the Room with Escape and leaves the Room open", async () => {
  canvases = { [TRIP]: trip([card("room")]) };
  await open(TRIP);
  await shows("Room news");
  await press("Open Room");
  await act(async () => host.querySelector<HTMLElement>(".chat-delete")!.click());
  await settle(() => document.querySelector("dialog[open]") !== null);
  const escape = () =>
    act(async () => {
      const inside = document.querySelector("dialog[open]") ?? document.body;
      inside.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
  await escape();
  await pause();
  expect(widget("Room").hasAttribute("data-open")).toBe(true);
});

it("keeps the canvas while the connection is gone, says it may be out of date, and catches up", async () => {
  canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
  await open(TRIP);
  await shows("Leave at nine.");
  failing = 503;
  await returns();
  await shows("May be out of date");
  expect(host.textContent).toContain("Leave at nine.");
  failing = null;
  await returns();
  await settle(() => !host.textContent!.includes("May be out of date"));
});

it("says a canvas is gone or unreadable when someone opens it, and never swaps in another", async () => {
  canvases = { [TRIP]: trip([]) };
  await open(WORK);
  await shows("This canvas is no longer here. Choose another one.");
  await press("Trip");
  await shows("This canvas has no widgets yet.");
  await press("Unreadable canvas");
  await shows("This canvas can't open in a browser. Open it in the dohc app.");
});

it.each([TRIP, ""])(
  "says the open canvas is gone when it is deleted elsewhere (%s)",
  async (asked) => {
    const work = { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } };
    canvases = { [TRIP]: trip([]), [WORK]: work };
    await open(asked);
    await shows("This canvas has no widgets yet.");
    canvases = { [WORK]: work };
    await returns();
    // Asked by name, the server says it is gone rather than offering another.
    await shows("This canvas is no longer here. Choose another one.");
  },
);

it("opens another canvas when the one remembered here is gone", async () => {
  canvases = { [TRIP]: trip([]) };
  rememberCanvas("ana", HOME, WORK);
  await open();
  await shows("This canvas has no widgets yet.");
  expect(reads.map(({ canvasId }) => canvasId)).toEqual([WORK, undefined]);
  expect(lastCanvas("ana", HOME)).toBe(TRIP);
});

it("forgets which canvases an account opened here once it signs out", async () => {
  canvases = { [TRIP]: trip([]) };
  await open(TRIP);
  await settle(() => lastCanvas("ana", HOME) === TRIP);
  await press("Sign out");
  await settle(() => host.querySelector('input[name="email"]') !== null);
  expect(localStorage).toHaveLength(0);
  // The next person at this computer sees no name either.
  expect(document.title).toBe("dohc");
});

it("shows nothing of the canvas to another account that signed in", async () => {
  canvases = {
    [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }),
    [WORK]: { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } },
  };
  await open(TRIP);
  await shows("Leave at nine.");
  await press("Work");
  await settle(() => host.querySelector("h1")?.textContent === "Work");
  user = { id: "lee", name: "Lee" };
  failing = 404;
  await returns();
  await shows("This browser is now signed in as Lee.");
  expect(host.textContent).not.toContain("Leave at nine.");
  // Going back with the connection down can't check the account, so it shows no canvas and names none.
  failing = 503;
  await act(async () => history.back());
  await shows("dohc could not open this canvas.");
  expect(host.textContent).not.toMatch(/Leave at nine|Trip|Work/);
});

it("hides text kept from the Files page while another account may be signed in", async () => {
  writeDraft(
    "unsent-edits",
    JSON.stringify([{ id: 1, accountId: "ana", path: "trip/plan.md", text: "Leave at ten." }]),
  );
  canvases = {
    [TRIP]: trip([]),
    [WORK]: { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } },
  };
  await open(TRIP);
  const text = () => host.querySelector('[aria-label="Unsent edits"]');
  await settle(() => text() !== null);
  await press("Work");
  await settle(() => host.querySelector("h1")?.textContent === "Work");
  user = { id: "lee", name: "Lee" };
  failing = 404;
  let release: (() => void) | undefined;
  holdAccount = (done) => (release = done);
  await returns();
  await settle(() => release !== undefined);
  expect(text()).toBeNull();
  holdAccount = null;
  await act(async () => release!());
  await shows("This browser is now signed in as Lee.");
  failing = 503;
  await act(async () => history.back());
  await shows("dohc could not open this canvas.");
  expect(text()).toBeNull();
  // Lee may own this home, so the server answers. That is still not this page's account.
  failing = null;
  accountFails = true;
  await press("Try again");
  await shows("dohc could not open this canvas.");
  expect(host.textContent).not.toMatch(/Trip|Work/);
  expect(text()).toBeNull();
  user = { id: "ana", name: "Ana" };
  accountFails = false;
  await press("Try again");
  await settle(() => text() !== null);
});

it("closes search and what it found while another account may be signed in", async () => {
  canvases = { [TRIP]: trip([]) };
  await open(TRIP);
  await shows("This canvas has no widgets yet.");
  await find("far");
  user = { id: "lee", name: "Lee" };
  failing = 404;
  let release: (() => void) | undefined;
  holdAccount = (done) => (release = done);
  await returns();
  await settle(() => release !== undefined);
  expect(host.querySelector("dialog.home-search")).toBeNull();
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.disabled).toBe(true);
  // It stays closed once the same person is back.
  user = { id: "ana", name: "Ana" };
  holdAccount = null;
  accountFails = true;
  await act(async () => release!());
  await shows("dohc could not open this canvas.");
  failing = null;
  accountFails = false;
  await press("Try again");
  await shows("This canvas has no widgets yet.");
  expect(host.querySelector("dialog.home-search")).toBeNull();
});

it.each([
  ["answers for the other account", null, "This canvas has no widgets yet."],
  ["refuses it", 404, "dohc could not open this workspace with this account."],
  ["says the home is too large", 413, "This home is too large to open in a browser."],
])(
  "hides kept text when the server %s and the account check fails at once",
  async (_, status, own) => {
    writeDraft(
      "unsent-edits",
      JSON.stringify([{ id: 1, accountId: "ana", path: "trip/plan.md", text: "Leave at ten." }]),
    );
    canvases = { [TRIP]: trip([]) };
    await open(TRIP);
    const text = () => host.querySelector('[aria-label="Unsent edits"]');
    await settle(() => text() !== null);
    user = { id: "lee", name: "Lee" };
    failing = status;
    accountFails = true;
    await returns();
    await shows("dohc could not open this canvas.");
    expect(text()).toBeNull();
    accountFails = false;
    await press("Try again");
    await shows("This browser is now signed in as Lee.");
    expect(text()).toBeNull();
    // The owner sees it again, even where the canvas itself can't open.
    user = { id: "ana", name: "Ana" };
    await act(async () => root.unmount());
    root = createRoot(host);
    await open(TRIP);
    await shows(own);
    expect(text()).not.toBeNull();
  },
);

it.each([
  [404, "dohc could not open this workspace with this account."],
  [413, "This home is too large to open in a browser."],
])(
  "after a %s, checks who is signed in again when someone returns to the tab",
  async (status, own) => {
    writeDraft(
      "unsent-edits",
      JSON.stringify([{ id: 1, accountId: "ana", path: "trip/plan.md", text: "Leave at ten." }]),
    );
    failing = status;
    const text = () => host.querySelector('[aria-label="Unsent edits"]');
    const turn = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await open(TRIP);
    await shows(own);
    expect(text()).not.toBeNull();
    user = { id: "lee", name: "Lee" };
    let release: (() => void) | undefined;
    holdAccount = (done) => (release = done);
    await turn();
    await settle(() => release !== undefined);
    expect(text()).toBeNull();
    // Returning again before the check answers starts it afresh.
    release = undefined;
    await turn();
    await settle(() => release !== undefined);
    holdAccount = null;
    await act(async () => release!());
    await shows("This browser is now signed in as Lee.");
    expect(text()).toBeNull();
    user = { id: "ana", name: "Ana" };
    await turn();
    await shows(own);
    expect(text()).not.toBeNull();
    // With the connection down nothing says who is here.
    accountFails = true;
    await turn();
    await shows("dohc could not open this canvas.");
    expect(text()).toBeNull();
  },
);

it("shows nothing of a refused canvas while asking who is signed in, or when that fails", async () => {
  canvases = {
    [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }),
    [WORK]: { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } },
  };
  await open(TRIP);
  await shows("Leave at nine.");
  await press("Work");
  await settle(() => host.querySelector("h1")?.textContent === "Work");
  failing = 404;
  accountFails = true;
  let release: (() => void) | undefined;
  holdAccount = (done) => (release = done);
  await returns();
  await settle(() => release !== undefined);
  expect(host.textContent).not.toMatch(/Trip|Work/);
  expect(document.title).toBe("dohc");
  holdAccount = null;
  await act(async () => release!());
  await shows("dohc could not open this canvas.");
  failing = 503;
  await act(async () => history.back());
  await press("Try again");
  await shows("dohc could not open this canvas.");
  expect(host.textContent).not.toMatch(/Leave at nine|Trip|Work/);
  // The owner is still signed in, so everything returns with the connection.
  failing = null;
  accountFails = false;
  await press("Try again");
  await shows("Leave at nine.");
});

it("shows a page's images once the home's files can be listed again", async () => {
  texts[PLAN.blobSha256] = "# Plan\n\n![Map](map.png)";
  canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
  listingFails = 1;
  await open(TRIP);
  await settle(() => host.querySelector('img[alt="Map"]') !== null);
  expect(reads).toHaveLength(1);
});

it("offers the owner's files and the app when a home has too many canvases for a browser", async () => {
  failing = 413;
  await open(TRIP);
  await shows("This home is too large to open in a browser.");
  await shows(LIMIT);
  expect(link(host.querySelector("main") ?? host)).toEqual([
    "files here",
    `/s/workspace/owner/${HOME}`,
  ]);
});

describe("editing a page", () => {
  const editor = () =>
    host.querySelector<HTMLElement>('.named-body-editor:not([hidden]) [role="textbox"]');
  async function edit() {
    const other = { ...PLAN, path: "trip/food.md", objectId: "object-food" };
    canvases = {
      [TRIP]: trip([card(ref("a")), card(ref("b"))], { [ref("a")]: PLAN, [ref("b")]: other }),
      [WORK]: { ...trip([]), layout: { ...trip([]).layout, id: WORK, title: "Work" } },
    };
    const session = liveSession();
    vi.mocked(openMemberPage).mockImplementation(async (_target, _path, _signal, objectId) => ({
      kind: "owner",
      objectId: objectId!,
      lineageClaimId: "c".repeat(64),
      token: "ab".repeat(32),
      limits: {},
    }));
    vi.mocked(memberDocument).mockReturnValue({ session: session as never, close: vi.fn() });
    await open(TRIP);
    await shows("Leave at nine.");
    expect(vi.mocked(openMemberPage)).not.toHaveBeenCalled();
    await press("Edit plan");
    await settle(() => editor() !== null);
    return session;
  }

  it("edits exactly the page the canvas shows, in its own widget, and says while it saves", async () => {
    const session = await edit();
    expect(widget("plan").contains(editor())).toBe(true);
    expect(vi.mocked(openMemberPage)).toHaveBeenCalledWith(
      { workspaceId: HOME },
      PLAN.path,
      expect.any(AbortSignal),
      PLAN.objectId,
    );
    expect(vi.mocked(memberDocument)).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "ana", expectedObjectId: PLAN.objectId }),
    );
    await act(async () => session.type("Leave at ten."));
    expect(widget("plan").querySelector(".cv-head")!.textContent).toContain("Saving changes…");
    // Opening it to fill the view, and putting it back, is the same editor.
    const before = editor();
    await press("Open plan");
    await press("Close plan");
    await settle(() => !widget("plan").hasAttribute("data-open"));
    expect(editor()).toBe(before);
    expect(session.close).not.toHaveBeenCalled();
  });

  it("asks before Done, another page, another canvas or Back takes text that isn't saved", async () => {
    const session = await edit();
    await act(async () => session.type("Leave at ten."));
    await act(async () => session.drop("disconnected"));
    for (const leave of ["Done editing plan", "Edit food", "Work"]) {
      await press(leave);
      await settle(() => host.querySelector("dialog") !== null);
      await press("Cancel", host.querySelector("dialog")!);
      expect(editor(), leave).not.toBeNull();
    }
    history.pushState(null, "", ownerCanvasPath(HOME, WORK));
    await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
    await settle(() => host.querySelector("dialog") !== null);
    expect(new URLSearchParams(location.search).get("canvas")).toBe(TRIP);
    await press("Discard", host.querySelector("dialog")!);
    await settle(() => host.querySelector("h1")?.textContent === "Work");
    expect(new URLSearchParams(location.search).get("canvas")).toBe(WORK);
    expect(session.close).toHaveBeenCalled();
  });

  it("keeps unsent text to copy or download when the page leaves the canvas elsewhere", async () => {
    const session = await edit();
    await act(async () => session.type("Leave at ten."));
    canvases[TRIP] = trip([]);
    await act(async () => window.dispatchEvent(new Event("online")));
    await settle(() => host.querySelector('[aria-label="Unsent edits"]') !== null);
    expect(
      host.querySelector<HTMLTextAreaElement>('[aria-label="Unsent edits"] textarea')!.value,
    ).toContain("Leave at ten.");
  });

  it("finishes an ordinary save before Done or another page, without asking", async () => {
    const session = await edit();
    for (const [leave, next] of [
      ["Edit food", "Done editing food"],
      ["Done editing food", "Edit food"],
    ] as const) {
      await act(async () => session.type("Leave at ten."));
      await press(leave);
      expect(host.querySelector("dialog")).toBeNull();
      await act(async () => session.saved());
      await settle(() => button(next) !== undefined);
      expect(host.querySelector("dialog")).toBeNull();
    }
    await settle(() => editor() === null);
    expect(host.querySelector('[aria-label="Unsent edits"]')).toBeNull();
  });

  it("asks at once before another canvas, Back or signing out, even while a page saves", async () => {
    const session = await edit();
    const goBack = async () => {
      history.pushState(null, "", ownerCanvasPath(HOME, WORK));
      await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
    };
    await act(async () => session.type("Leave at ten."));
    // A wait here could outlast a new list change, or end with the widget and drop what the person chose.
    for (const leave of [() => press("Work"), goBack, () => press("Sign out")]) {
      await leave();
      expect(host.querySelector("dialog")).not.toBeNull();
      await press("Cancel", host.querySelector("dialog")!);
      expect(editor()).not.toBeNull();
      expect(new URLSearchParams(location.search).get("canvas")).toBe(TRIP);
    }
  });

  it("stops editing when its widget shows another page, and keeps the unsent text", async () => {
    const session = await edit();
    await act(async () => session.type("Leave at ten."));
    const { cards } = canvases[TRIP]!.layout;
    const other = { ...PLAN, path: "trip/packing.md", objectId: "object-packing" };
    canvases[TRIP] = trip(cards, { ...canvases[TRIP]!.references, [ref("a")]: other });
    await returns();
    await settle(() => host.querySelector('[aria-label="Unsent edits"]') !== null);
    expect(editor()).toBeNull();
    expect(button("Edit packing")).toBeDefined();
    // Putting the first page back does not start editing again.
    canvases[TRIP] = trip(cards, { ...canvases[TRIP]!.references, [ref("a")]: PLAN });
    await returns();
    await settle(() => button("Edit plan") !== undefined);
    expect(vi.mocked(openMemberPage)).toHaveBeenCalledTimes(1);
  });

  it("keeps what is typed after a sign-out that failed", async () => {
    const session = await edit();
    await act(async () => session.type("Leave at ten."));
    signOutFails = true;
    await press("Sign out");
    await settle(() => host.querySelector("dialog") !== null);
    await press("Discard", host.querySelector("dialog")!);
    await settle(() => host.querySelector(".cv-alert") !== null);
    expect(editor()).toBeNull();
    const again = liveSession();
    vi.mocked(memberDocument).mockReturnValue({ session: again as never, close: vi.fn() });
    await press("Edit plan");
    await settle(() => editor() !== null);
    await act(async () => again.type("Leave at noon."));
    canvases[TRIP] = trip([]);
    await returns();
    await settle(() => host.querySelector('[aria-label="Unsent edits"]') !== null);
    expect(
      host.querySelector<HTMLTextAreaElement>('[aria-label="Unsent edits"] textarea')!.value,
    ).toContain("Leave at noon.");
  });

  it("shows unsent text when the server refuses the canvas", async () => {
    const session = await edit();
    await act(async () => session.type("Leave at ten."));
    failing = 404;
    await returns();
    await shows("dohc could not open this workspace with this account.");
    expect(host.querySelector('[aria-label="Unsent edits"]')).not.toBeNull();
  });

  it("hides unsent text from another account, and shows it once its own is back", async () => {
    const session = await edit();
    const text = () => host.querySelector('[aria-label="Unsent edits"]');
    await press("Work");
    await press("Trip");
    await press("Edit plan");
    await settle(() => editor() !== null);
    await act(async () => session.type("Leave at ten."));
    user = { id: "lee", name: "Lee" };
    failing = 404;
    let release: (() => void) | undefined;
    holdAccount = (done) => (release = done);
    await returns();
    await settle(() => release !== undefined);
    expect(text()).toBeNull();
    holdAccount = null;
    await act(async () => release!());
    await shows("This browser is now signed in as Lee.");
    expect(text()).toBeNull();
    failing = 503;
    await act(async () => history.back());
    await shows("dohc could not open this canvas.");
    expect(text()).toBeNull();
    user = { id: "ana", name: "Ana" };
    failing = null;
    await press("Try again");
    await settle(() => text() !== null);
  });

  it("keeps the canvas when the editor can't load, and tries again", async () => {
    canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
    vi.mocked(openMemberPage).mockResolvedValue({ kind: "preparing" });
    vi.doMock("./MemberLivePage", () => {
      throw Error("Failed to fetch dynamically imported module");
    });
    await open(TRIP);
    await shows("Leave at nine.");
    await press("Edit plan");
    await shows("dohc could not open the editor.");
    expect(widget("plan").textContent).toContain("Leave at nine.");
    vi.doUnmock("./MemberLivePage");
    await press("Try again");
    await settle(() => vi.mocked(openMemberPage).mock.calls.length > 0);
  });

  it("reads the canvas again when the page moved since", async () => {
    canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
    vi.mocked(openMemberPage).mockResolvedValue({ kind: "refused", code: "missing" });
    await open(TRIP);
    await shows("Leave at nine.");
    const before = reads.length;
    await press("Edit plan");
    await shows("The page moved or was deleted. You can still read it.");
    await settle(() => reads.length === before + 1);
  });

  it("keeps the page readable and says why when its host won't open it", async () => {
    canvases = { [TRIP]: trip([card(ref("a"))], { [ref("a")]: PLAN }) };
    vi.mocked(openMemberPage).mockResolvedValue({ kind: "refused", code: "document-unavailable" });
    await open(TRIP);
    await shows("Leave at nine.");
    await press("Edit plan");
    await shows("The page moved or was deleted. You can still read it.");
    expect(widget("plan").textContent).toContain("Leave at nine.");
    await press("Done editing plan");
    expect(widget("plan").textContent).not.toContain("The page moved or was deleted.");
    // The person asked to edit, so a server that never edits pages says so too.
    vi.mocked(openMemberPage).mockResolvedValue({
      kind: "refused",
      code: "live_hosting_unsupported",
    });
    await press("Edit plan");
    await shows("This server can't edit pages in a browser. Edit it in the dohc app.");
  });
});

it("shows the list after sign-in while this tab still holds unsent text", async () => {
  user = null;
  sessionStorage.setItem(
    "dohc.draft.unsent-edits",
    JSON.stringify([{ id: 1, accountId: "ana", path: "trip/plan.md", text: "Leave at ten." }]),
  );
  await act(async () => root.render(<WorkspaceApp target={{ kind: "list" }} />));
  await settle(() => host.querySelector('input[name="password"]') !== null);
  setControlValue(host.querySelector<HTMLInputElement>('input[name="email"]')!, "ana@example.com");
  setControlValue(host.querySelector<HTMLInputElement>('input[name="password"]')!, "correct horse");
  await act(async () => host.querySelector("form")!.requestSubmit());
  await shows("Trips");
});

it("lands on the only home, else the one last used here, else the list", () => {
  expect(landingHome("ana", [])).toBeNull();
  expect(landingHome("ana", ["home-1"])).toBe("home-1");
  expect(landingHome("ana", ["home-1", "home-2"])).toBeNull();
  rememberCanvas("ana", "home-1", TRIP);
  rememberCanvas("ana", "home-2", WORK);
  rememberCanvas("ana", "home-1", WORK);
  expect(landingHome("ana", ["home-2", "home-1"])).toBe("home-1");
  // A home this account no longer owns opens nothing.
  expect(landingHome("ana", ["home-2", "home-3"])).toBe("home-2");
  expect(landingHome("lee", ["home-1", "home-2"])).toBeNull();
});
