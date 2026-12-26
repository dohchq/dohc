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
import { rememberCanvas } from "./lastCanvas";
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
  ROOM = "wire-room";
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
  epochLogFloor: number,
  canvases: Record<string, NonNullable<BrowserCanvases["canvas"]>>,
  // Each canvas read's body, in order.
  reads: Array<{ workspaceId: string; canvasId?: string }>,
  // The status canvas reads fail with, while set.
  failing: number | null,
  user: { id: string; name: string } | null,
  accountFails: boolean,
  // Answers a session read that is held, while set.
  holdAccount: ((answer: () => void) => void) | null,
  records: Array<Record<string, unknown>>,
  // How a server answers a list's saved filters, when it won't run them.
  refuseQuery: "unsupported" | 400 | 503 | null,
  signOutFails: boolean,
  texts: Record<string, string>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  narrow = false;
  cardCount = 0;
  epochLogFloor = 0;
  canvases = {};
  reads = [];
  failing = null;
  user = { id: "ana", name: "Ana" };
  records = [];
  refuseQuery = null;
  signOutFails = accountFails = false;
  holdAccount = null;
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
      if (failing) return jsonResponse({ ok: false, error: "unavailable" }, failing);
      return jsonResponse({
        ok: true,
        userId: user?.id ?? "nobody",
        workspaceId: HOME,
        cursor: 7,
        epochLogFloor,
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
      return jsonResponse({
        ok: true,
        access: "view",
        subjectName: null,
        effectiveSelector: { paths: [], versionId: null },
        lastSettledKnown: false,
        lastSettledAtMs: null,
        files: [{ path: "trip/map.png", blobSha256: "c".repeat(64), contentKind: "binary" }],
        nextCursor: 7,
        epochLogFloor,
      });
    case "/api/view/log":
      return held(init?.signal, () => {});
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

const returns = () => act(async () => void window.dispatchEvent(new Event("online")));

it.each(["log", "current"])(
  "drops a widget's old page and image list when the home is restored (/%s answers first)",
  async (source) => {
    const plan = card(ref("a"));
    texts[PLAN.blobSha256] = "Before restore\n\n![Map](map.png)";
    canvases = { [TRIP]: trip([plan], { [ref("a")]: PLAN }) };
    const file = { ...PLAN, blobSha256: "d".repeat(64) };
    const first = Promise.withResolvers<Response>();
    const layout = Promise.withResolvers<Response>();
    const body = Promise.withResolvers<Response>();
    const list = Promise.withResolvers<Response>();
    let waiting = false,
      holdLayout = false;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "https://share.test").pathname;
      if (path === "/api/view/" + source && !epochLogFloor) {
        waiting = true;
        return first.promise;
      }
      if (path === "/api/named/canvases" && holdLayout) return layout.promise;
      if (path === "/api/view/blob/" + file.blobSha256) return body.promise;
      if (path === "/api/view/current" && epochLogFloor) return list.promise;
      return answer(input, init);
    });
    await open(TRIP);
    const map = () => widget("plan")?.querySelector("img");
    await shows("Before restore");
    await settle(() => waiting && (source === "current" || !!map()));

    // Either read can learn of the restore before the layout does.
    holdLayout = true;
    epochLogFloor = 6;
    await act(async () =>
      first.resolve(
        source === "log"
          ? jsonResponse({ ops: [], nextCursor: 8, hasMore: false, epochLogFloor })
          : await answer("/api/view/current"),
      ),
    );
    await shows("Loading file");
    expect(host.textContent).not.toContain("Before restore");
    await act(async () => layout.resolve(new Response(null, { status: 503 })));
    await shows("May be out of date");
    expect(host.textContent).not.toContain("Before restore");

    // The restore reused the canvas, card, path and object IDs.
    holdLayout = false;
    canvases = { [TRIP]: trip([plan], { [ref("a")]: file }) };
    await returns();
    await act(async () => body.resolve(new Response("After restore\n\n![Map](map.png)")));
    await shows("After restore");
    expect(map()).toBeNull();
    await act(async () => list.resolve(await answer("/api/view/current")));
    await settle(() => !!map());
  },
);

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

it("says a canvas is gone or unreadable when someone opens it, and never swaps in another", async () => {
  canvases = { [TRIP]: trip([]) };
  await open(WORK);
  await shows("This canvas is no longer here. Choose another one.");
  await press("Trip");
  await shows("This canvas has no widgets yet.");
  await press("Unreadable canvas");
  await shows("This canvas can't open in a browser. Open it in the dohc app.");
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
});
