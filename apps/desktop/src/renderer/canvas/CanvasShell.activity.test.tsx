// @vitest-environment jsdom
import type { Card } from "@dohc/workspace-contracts/canvas";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inkPath } from "../../canvasFolder";
import type { WorkspaceActivityEvent, WorkspaceSummary } from "../../ipc/bridgeContract";
import {
  broadcastWorkspaceActivity,
  coalesceWorkspaceActivity,
  workspaceActivityPayload,
  type WorkspaceActivityScope,
} from "../../ipc/workspaceActivityBroadcast";
import { createDesktopWorkspaceCallbacks } from "../../workspaces/desktopWorkspaceCallbacks";
import type { RegistryEntry } from "../../workspaces/registryStore";
import { createWorkspaceAuthorityOwner } from "../../workspaces/workspaceAuthorityOwner";
import { WorkspaceFileListingCache } from "../../workspaces/workspaceFileListingCache";
import { canvasFolder, newCanvas } from "./canvasStore";
import type { Bounds } from "./types";

vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  Object.assign(globalThis, {
    ResizeObserver: ObserverStub,
    IntersectionObserver: ObserverStub,
  });
});

// What the drawing on screen was told: whether its file exists, each time that changed.
const ink = vi.hoisted(() => ({ exists: [] as boolean[], refresh: () => {} }));
// Marks far past the widgets, which a fitted view must zoom out to show.
const MARKS: Bounds = { x: 0, y: 0, width: 6_000, height: 4_000 };
vi.mock("./CanvasInkLayer", () => ({
  CanvasInk: (props: {
    exists: boolean;
    ctx: { refresh(): void };
    boundsRef: { current: Bounds | undefined };
    onReady(): void;
  }) => {
    const { exists } = props;
    if (ink.exists.at(-1) !== exists) ink.exists.push(exists);
    ink.refresh = props.ctx.refresh;
    // The real one is ready once its file has opened, after the stage is there.
    useEffect(() => {
      if (!exists) return;
      props.boundsRef.current = MARKS;
      props.onReady();
      return () => void (props.boundsRef.current = undefined);
    }, [exists]);
    return <div data-testid="drawing" />;
  },
}));

Element.prototype.scrollIntoView = () => undefined;

const { CanvasShell } = await import("./CanvasShell");
const { PendingSendsProvider } = await import("../workbench/pendingSends");
const { ReactionStoreProvider } = await import("../workbench/reactionStore");

const HOME: WorkspaceSummary = {
  workspaceId: "home",
  rootPath: "/tmp/home",
  kind: "personal",
  mode: "local-first",
  sync: "on",
};

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** A home of three canvases behind main's real activity path: callbacks, listing cache, batching and payload. */
async function openHome(
  cards: Card[] = [],
  firstLookupError?: Error,
  held: {
    lookup?: Promise<void>;
    walk?: Promise<void>;
    drawings?: boolean;
    // A walk passes a folder at its end, not at its start.
    late?: boolean;
    copy?: Promise<void>;
  } = {},
) {
  const layouts = ["Fair", "Shop", "Notes"].map((title, index) => ({
    ...newCanvas(title),
    roomId: `room-${index}`,
    cards,
  }));
  const texts = new Map(
    layouts.map((layout) => [
      `${canvasFolder(layout.id)}/canvas.dohc.json`,
      JSON.stringify(layout),
    ]),
  );
  if (held.drawings) for (const { id } of layouts) texts.set(inkPath(canvasFolder(id)), "{}");
  const reads = { layouts: 0, listings: 0, walks: 0, runs: 0, links: 0 };
  const known = new Map<string, string>();
  const failing = new Set<string>();
  const cache = new WorkspaceFileListingCache();
  const attachment = Symbol("home");
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  const named: Record<string, unknown> = {
    platform: "win32",
    keptAppViews: 8,
    openWorkspace: async () => ({ workspace: HOME }),
    onWorkspaceActivity: (listener: (event: WorkspaceActivityEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listChatChannels: async () => ({
      channels: layouts.map((layout, index) => ({
        id: layout.roomId,
        name: layout.channelName,
        folderPath: canvasFolder(layout.id),
        kind: "channel",
        type: "chat",
        createdAtMs: index,
      })),
    }),
    listWorkspaceFiles: async ({ filePath }: { filePath?: string }) => {
      if (filePath !== undefined) {
        return { files: texts.has(filePath) ? [{ path: filePath, kind: "file" }] : [] };
      }
      reads.listings += 1;
      const listing = await cache.list({
        workspaceId: HOME.workspaceId,
        attachmentId: attachment,
        allowCached: true,
        load: async () => {
          reads.walks += 1;
          // A walk can pass a folder before a file lands in it.
          const list = () => [...texts.keys()].map((path) => ({ path, kind: "file" as const }));
          const files = list();
          await held.walk;
          return { files: held.late ? list() : files, folders: [] };
        },
      });
      return { ...listing, visibility: { status: "ready", rules: [] } };
    },
    readWorkspaceText: async ({ relativePath }: { relativePath: string }) => {
      const text = texts.get(relativePath);
      if (text === undefined) throw new Error(`No ${relativePath}`);
      reads.layouts += 1;
      return { text, contentHash: text, truncated: false };
    },
    describeWorkReferences: async ({ references }: { references: string[] }) => {
      reads.links += 1;
      if (firstLookupError && known.size === 0) throw firstLookupError;
      await held.lookup;
      if (references.length === 1 && failing.has(references[0]!)) throw new Error("restarting");
      return {
        links: references.map((reference) => {
          const path = failing.has(reference) ? undefined : known.get(reference);
          return {
            reference,
            kind: path ? "file" : null,
            label: path ?? "",
            open: path ? { to: path.includes(".") ? "file" : "app", path } : null,
          };
        }),
      };
    },
    listSites: async () => ({ sites: [] }),
    listCanvasThreads: async () => [],
    getDroppedFilePaths: () => ["C:/prices.pdf"],
    importWorkspaceFiles: async () => {
      await held.copy;
      return { imported: ["prices.pdf"], skipped: 0 };
    },
    makeWorkReference: async () => "b".repeat(43),
    dataset: async () => ({ kind: "list", nextCursor: null, datasets: [] }),
    listChatUnread: async () => {
      reads.runs += 1;
      return { chats: [] };
    },
  };
  vi.stubGlobal(
    "dohcDesktop",
    new Proxy(named, {
      get(target, key) {
        if (typeof key !== "string" || key === "then") return undefined;
        if (key in target) return target[key];
        if (/^on[A-Z]/u.test(key)) return () => () => undefined;
        return () => new Promise(() => undefined);
      },
    }),
  );
  const entry: RegistryEntry = {
    workspaceId: HOME.workspaceId,
    rootPath: HOME.rootPath,
    kind: "personal",
    mode: "local-first",
  };
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: () => entry,
    canonicalizeRoot: (path) => path,
    createState: () => ({}),
    disposeState: () => undefined,
  });
  const send = coalesceWorkspaceActivity((scope) =>
    broadcastWorkspaceActivity({
      windows: [
        {
          webContents: {
            id: 1,
            send: (_channel, event) => {
              for (const listener of listeners) listener(event as WorkspaceActivityEvent);
            },
          },
        },
      ],
      activeWorkspaceIdOf: () => HOME.workspaceId,
      scope,
    }),
  );
  const notifyRenderer = (scope?: WorkspaceActivityScope) => {
    cache.invalidate(workspaceActivityPayload(scope));
    send(scope);
  };
  const callbacks = createDesktopWorkspaceCallbacks({
    findWorkspace: () => entry,
    requireWorkspaceAuthority: (id) => authorities.acquire(id),
    notifyRenderer,
    workspaceAuthorities: authorities,
    chatDispatchService: { scanWorkspace: async () => undefined },
    collectionAutomationsOf: () => ({ handleWatcherEvents: () => undefined }),
  });
  const shell = (channel?: string) => (
    <ReactionStoreProvider workspaceId={HOME.workspaceId}>
      <PendingSendsProvider workspaceId={HOME.workspaceId}>
        <CanvasShell
          workspace={HOME}
          workspaces={[HOME]}
          settings={null}
          accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
          refreshWorkspaceRegistry={async () => [HOME]}
          activation={channel ? { id: 1, target: { to: "chat-channel", channel } } : undefined}
        />
      </PendingSendsProvider>
    </ReactionStoreProvider>
  );
  const { rerender } = render(shell());
  const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(3_000)));
  await waitFor(() => expect(reads.layouts).toBeGreaterThanOrEqual(layouts.length));
  // The desk reconciles every canvas once after it opens.
  await settle();
  const after = async (event: () => unknown) => {
    const before = { ...reads };
    await act(async () => void (await event()));
    await settle();
    return {
      layouts: reads.layouts - before.layouts,
      listings: reads.listings - before.listings,
      walks: reads.walks - before.walks,
      runs: reads.runs - before.runs,
      links: reads.links - before.links,
    };
  };
  return {
    after,
    layouts,
    reads,
    texts,
    known,
    failing,
    held,
    notifyRenderer,
    statusChanged: callbacks.notifyStatusChanged,
    sync: callbacks.createRelayOnChange(entry),
    entry,
    /** Opens a chat the way a desktop notice does. */
    openChat: (channel: string) => rerender(shell(channel)),
  };
}

it("rereads run status, and no layout or file listing, when only a message, a run or the sync status changed", async () => {
  const home = await openHome();
  const quiet = { layouts: 0, listings: 0, walks: 0, runs: 1, links: 0 };
  expect(await home.after(() => home.statusChanged(home.entry))).toEqual(quiet);
  expect(await home.after(() => home.sync({ files: false }))).toEqual(quiet);
});

const reference = "a".repeat(43);
const card = {
  id: "00000000-0000-4000-8000-000000000001",
  reference,
  z: 0,
  bounds: { x: 0, y: 0, width: 400, height: 300 },
};

it("looks again for a widget's missing file on a status change, until it is found", async () => {
  const home = await openHome([card]);
  // The canvas asks once more by itself, then waits.
  await home.after(() => undefined);
  expect(await home.after(() => undefined)).toMatchObject({ links: 0 });
  const looked = { layouts: 0, listings: 0, walks: 0, links: 1 };
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject(looked);
  home.known.set(reference, "Notes/late.md");
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject(looked);
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 0 });
});

it("looks again for a widget's missing file when a save elsewhere shares the status change's batch", async () => {
  const home = await openHome([card]);
  await home.after(() => undefined);
  const saved = () =>
    home.notifyRenderer({
      workspaceId: HOME.workspaceId,
      paths: ["Notes/other.md"],
      pathSetChanged: false,
    });
  expect(await home.after(saved)).toMatchObject({ links: 0 });
  const reads = await home.after(() => {
    home.sync({ files: false });
    saved();
  });
  expect(reads).toMatchObject({ layouts: 0, links: 1 });
});

it("looks again on a status change after the first lookup failed", async () => {
  const home = await openHome([card], new Error("restarting"));
  await home.after(() => undefined);
  home.known.set(reference, "Notes/late.md");
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({
    layouts: 0,
    links: 1,
  });
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 0 });
});

it("looks again on a status change after one widget's lookup failed and kept its old file", async () => {
  const other = "b".repeat(43);
  const second = { ...card, id: "00000000-0000-4000-8000-000000000002", reference: other };
  const home = await openHome([card, second]);
  home.known.set(reference, "Notes/moved.md").set(other, "Notes/other.md");
  await home.after(() => home.sync({ files: true }));
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 0 });
  home.failing.add(reference);
  await home.after(() => home.sync({ files: true }));
  home.failing.clear();
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 1 });
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 0 });
});

it("looks again after a lookup that failed for one widget, when the status changed while it ran", async () => {
  const other = "b".repeat(43);
  const second = { ...card, id: "00000000-0000-4000-8000-000000000002", reference: other };
  const home = await openHome([card, second]);
  home.known.set(reference, "Notes/moved.md").set(other, "Notes/other.md");
  await home.after(() => home.sync({ files: true }));
  home.failing.add(reference);
  let release = () => {};
  home.held.lookup = new Promise((resolve) => (release = resolve));
  await home.after(() => home.sync({ files: true }));
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 0 });
  // The held lookup asks for the failed widget alone, then all of it runs once more.
  expect(await home.after(() => release())).toMatchObject({ links: 3 });
  home.failing.clear();
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 1 });
  expect(await home.after(() => home.sync({ files: false }))).toMatchObject({ links: 0 });
});

it("opens on its canvases while the home's files are read, and calls nothing missing until they are", async () => {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk });
  expect(home.reads.walks).toBe(1);
  for (const title of ["Fair", "Shop", "Notes"])
    expect(screen.getAllByText(title).length).toBeGreaterThan(0);

  // A large home changes while it is first read. That read carries on.
  const lone = newCanvas("Without a Room");
  home.texts.set(`${canvasFolder(lone.id)}/canvas.dohc.json`, JSON.stringify(lone));
  for (let i = 0; i < 3; i += 1)
    expect(
      await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId })),
    ).toMatchObject({ walks: 0 });

  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const search = await screen.findByRole("textbox", { name: "Search this home" });
  fireEvent.change(search, { target: { value: "sourdough" } });
  await home.after(() => undefined);
  expect(screen.getByText("Loading…")).toBeTruthy();
  expect(screen.queryByText("No matches")).toBeNull();

  // The changes are read once more, together, and the canvas that can't open is named.
  expect(await home.after(release)).toMatchObject({ walks: 1 });
  expect(screen.queryByText("Loading…")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All canvases" }));
  expect(screen.getByText(/^Can’t open 1 canvas\b/)).toBeTruthy();
  expect(await home.after(() => undefined)).toMatchObject({ walks: 0 });
});

it("names a canvas that arrives just before the first read ends", async () => {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk });
  const lone = newCanvas("Without a Room");
  home.texts.set(`${canvasFolder(lone.id)}/canvas.dohc.json`, JSON.stringify(lone));
  // The read ends while its reread still waits for more changes.
  await home.after(async () => {
    home.notifyRenderer({ workspaceId: HOME.workspaceId });
    await vi.advanceTimersByTimeAsync(150);
    release();
  });
  fireEvent.click(screen.getByRole("button", { name: "All canvases" }));
  expect(screen.getByText(/^Can’t open 1 canvas\b/)).toBeTruthy();
});

/** Opens the home, lets a change overtake the first read, and holds the read that follows. */
async function openDuringSecondRead() {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk });
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  let end = () => {};
  home.held.walk = new Promise<void>((resolve) => (end = resolve));
  expect(await home.after(release)).toMatchObject({ walks: 1 });
  return { ...home, end: () => end() };
}

it("says Loading, not No matches, while a change that overtook the first read is read", async () => {
  const home = await openDuringSecondRead();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const search = await screen.findByRole("textbox", { name: "Search this home" });
  fireEvent.change(search, { target: { value: "sourdough" } });
  await home.after(() => undefined);
  expect(screen.getByText("Loading…")).toBeTruthy();
  expect(screen.queryByText("No matches")).toBeNull();
  await home.after(home.end);
  expect(screen.queryByText("Loading…")).toBeNull();
});

const shownCanvas = () => document.querySelector<HTMLElement>("[data-current-canvas]")!;
const shownDrawing = () => shownCanvas().querySelector("[data-testid=drawing]") !== null;
/** The drawing's file for the canvas shown, which lists newest first. */
const shownFile = () => inkPath(canvasFolder(shownCanvas().dataset.currentCanvas!));
const showCanvas = (number: number) =>
  fireEvent.keyDown(window, { code: `Digit${number}`, ctrlKey: true });

/** Holds the first read of the home's files until it is let end or fail. */
async function openDuringFirstRead(
  cards: Card[] = [],
  held: { drawings?: boolean; copy?: Promise<void> } = {},
) {
  const walk = Promise.withResolvers<void>();
  const home = await openHome(cards, undefined, { ...held, walk: walk.promise });
  return { ...home, end: () => walk.resolve(), fail: () => walk.reject(new Error("disk")) };
}
const drawButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Draw on canvas" });
const widget = () => shownCanvas().querySelector<HTMLElement>(`[data-cv-id="${card.id}"]`)!;

it.each([true, false])(
  "opens the canvas first, then its drawing and Draw once the files are read (has a drawing: %s)",
  async (drawings) => {
    const home = await openDuringFirstRead([card], { drawings });
    expect(widget()).toBeTruthy();
    expect(shownDrawing()).toBe(false);
    expect(drawButton().disabled).toBe(true);
    // Another canvas shown meanwhile waits the same way.
    await home.after(() => showCanvas(2));
    expect(shownDrawing()).toBe(false);
    await home.after(home.end);
    expect(shownDrawing()).toBe(drawings);
    expect(drawButton().disabled).toBe(false);
    await home.after(() => showCanvas(1));
    expect(shownDrawing()).toBe(drawings);
  },
);

it("shows the drawing and offers Draw when trying a failed first read again works", async () => {
  const home = await openDuringFirstRead([], { drawings: true });
  await home.after(home.fail);
  expect(screen.getByText(/Couldn’t read the files in this home/)).toBeTruthy();
  expect(shownDrawing()).toBe(false);
  expect(drawButton().disabled).toBe(true);
  home.held.walk = undefined;
  await home.after(() => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
  expect(shownDrawing()).toBe(true);
  expect(drawButton().disabled).toBe(false);
});

it("keeps Draw open from its first mark when a drawing synced during the first read turns up", async () => {
  const home = await openDuringFirstRead();
  home.texts.set(shownFile(), "{}");
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  const next = Promise.withResolvers<void>();
  home.held.walk = next.promise;
  expect(await home.after(home.end)).toMatchObject({ walks: 1 });
  expect(shownDrawing()).toBe(false);
  ink.exists = [];
  await home.after(() => fireEvent.click(drawButton()));
  const layer = screen.getByTestId("drawing");
  await home.after(() => ink.refresh());
  home.held.walk = undefined;
  await home.after(next.resolve);
  expect(ink.exists).toEqual([false, true]);
  expect(screen.getByTestId("drawing")).toBe(layer);
});

const view = () => shownCanvas().querySelector<HTMLElement>(".cv-plane")!.style.transform;
/** Gives the canvas a size, with everything on it in the middle. */
const sized = () =>
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.matches(".cv-stage") ? new DOMRect(0, 0, 900, 700) : new DOMRect(400, 300, 40, 20);
  });

/** Lets the late drawing in after `act`, and says how the view moved. */
async function viewAsDrawingArrives(
  before: (home: Awaited<ReturnType<typeof openDuringFirstRead>>) => unknown,
  { more = [], copy }: { more?: Card[]; copy?: Promise<void> } = {},
) {
  const rect = sized();
  try {
    const home = await openDuringFirstRead([card, ...more], { drawings: true, copy });
    const opened = view();
    await before(home);
    await home.after(() => undefined);
    const left = view();
    await home.after(home.end);
    expect(shownDrawing()).toBe(true);
    return { opened, left, arrived: view() };
  } finally {
    rect.mockRestore();
  }
}

it("fits a drawing that arrives late into a view nobody has touched", async () => {
  const view = await viewAsDrawingArrives(() => undefined);
  expect(view.left).toBe(view.opened);
  expect(view.arrived).not.toBe(view.left);
});

it("leaves the view where someone moved it when the drawing arrives", async () => {
  const view = await viewAsDrawingArrives(() =>
    fireEvent.wheel(shownCanvas().querySelector(".cv-stage")!, { deltaX: 40, deltaY: 60 }),
  );
  expect(view.left).not.toBe(view.opened);
  expect(view.arrived).toBe(view.left);
});

const press = (target: Element) => {
  fireEvent.pointerDown(target, { button: 0 });
  fireEvent.pointerUp(target, { button: 0 });
  fireEvent.click(target);
};
const body = () => widget().querySelector(".cv-body")!;
it.each<[string, number, () => unknown]>([
  ["presses a widget", 1, () => press(body())],
  ["scrolls inside a widget", 1, () => fireEvent.wheel(body(), { deltaY: 60 })],
  ["types in a widget", 1, () => fireEvent.keyDown(body(), { key: "a" })],
  [
    "removes a widget",
    0,
    () => {
      press(widget().querySelector('[aria-label="Widget settings"]')!);
      press(screen.getByRole("menuitem", { name: "Remove from canvas", hidden: true }));
    },
  ],
  [
    "adds a widget from the footer",
    2,
    async () => {
      press(screen.getByRole("button", { name: "Add" }));
      press(await screen.findByRole("button", { name: "Browser" }));
      const address = screen.getByRole("textbox", { name: "Web address" });
      fireEvent.change(address, { target: { value: "example.com" } });
      press(screen.getByRole("button", { name: "Open" }));
    },
  ],
])("leaves the view alone when the drawing arrives after someone %s", async (_, widgets, use) => {
  const view = await viewAsDrawingArrives(use);
  expect(shownCanvas().querySelectorAll("[data-cv-id]")).toHaveLength(widgets);
  expect(view.arrived).toBe(view.left);
});

it("leaves the view alone when the drawing arrives while a dropped file is copied in", async () => {
  const copy = Promise.withResolvers<void>();
  const drop = () => {
    const event = createEvent.drop(shownCanvas().querySelector(".cv-stage")!, {
      dataTransfer: { types: ["Files"], files: [new File(["1"], "prices.pdf")] },
    });
    // jsdom's drag events have no position.
    Object.defineProperties(event, { clientX: { value: 700 }, clientY: { value: 500 } });
    fireEvent(shownCanvas().querySelector(".cv-stage")!, event);
  };
  const view = await viewAsDrawingArrives(drop, { copy: copy.promise });
  expect(view.left).toBe(view.opened);
  expect(view.arrived).toBe(view.left);
  copy.resolve();
  await waitFor(() => expect(shownCanvas().querySelectorAll("[data-cv-id]")).toHaveLength(2));
});

it("leaves the view alone when the drawing arrives after a notice opened a Room on another canvas", async () => {
  const from = { canvas: "" };
  const room = { ...card, id: card.id.replace(/1$/, "2"), reference: "room" };
  const view = await viewAsDrawingArrives(
    (home) => {
      from.canvas = shownCanvas().dataset.currentCanvas!;
      home.openChat("room-1");
    },
    { more: [room] },
  );
  expect(shownCanvas().dataset.currentCanvas).not.toBe(from.canvas);
  expect(view.arrived).toBe(view.left);
});

it("fits the drawing again on coming back to a canvas someone used", async () => {
  const rect = sized();
  try {
    const home = await openHome([card], undefined, { drawings: true });
    home.known.set(reference, "stock");
    await home.after(() => home.sync({ files: false }));
    const layer = shownCanvas();
    const fitted = view();
    fireEvent.wheel(body(), { deltaY: 60 });
    // Its running app keeps the canvas, but not its drawing.
    await home.after(() => showCanvas(2));
    await home.after(() => showCanvas(3));
    expect(layer.isConnected).toBe(true);
    expect(layer.querySelector("[data-testid=drawing]")).toBeNull();
    await home.after(() => showCanvas(1));
    expect(shownCanvas()).toBe(layer);
    expect(view()).toBe(fitted);
  } finally {
    rect.mockRestore();
  }
});

it("lets go of a drawing deleted while its canvas was hidden, so the one replacing it opens", async () => {
  const home = await openHome([], undefined, { drawings: true });
  await home.after(() => showCanvas(2));
  const drawing = shownFile();
  const layer = shownCanvas().querySelector("[data-testid=drawing]")!;
  await home.after(() => showCanvas(1));
  expect(layer.isConnected).toBe(true);
  const changed = () => home.notifyRenderer({ workspaceId: HOME.workspaceId });
  home.texts.delete(drawing);
  await home.after(changed);
  expect(layer.isConnected).toBe(false);
  home.texts.set(drawing, "{}");
  await home.after(changed);
  await home.after(() => showCanvas(2));
  expect(shownDrawing()).toBe(true);
});

it("says the files could not be read when the read owed after the first one fails", async () => {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk });
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  const failed = Promise.reject(new Error("disk"));
  failed.catch(() => undefined);
  home.held.walk = failed;
  await home.after(release);
  expect(screen.getByText(/Couldn’t read the files in this home/)).toBeTruthy();
});

it("rereads every layout and the listing after a sync pass that may have changed files", async () => {
  const home = await openHome();
  const reads = await home.after(() => home.sync({ files: true }));
  expect(reads).toMatchObject({ layouts: 3, runs: 1 });
  expect(reads.listings).toBeGreaterThan(0);
});

it("keeps a file change broad when a status change shares its batch", async () => {
  const home = await openHome();
  const reads = await home.after(() => {
    home.sync({ files: false });
    home.notifyRenderer({ workspaceId: HOME.workspaceId });
    home.statusChanged(home.entry);
  });
  expect(reads).toMatchObject({ layouts: 3, walks: 1 });
});

it("takes back a widget's move and removal with the Undo key, but not while a text field has focus", async () => {
  await openHome([card]);
  const canvas = document.querySelector<HTMLElement>("[data-current-canvas]")!;
  const widget = () => canvas.querySelector<HTMLElement>(`[data-cv-id="${card.id}"]`);
  const at = () => widget()?.style.transform;
  const press = async (key: string, more: KeyboardEventInit = {}) => {
    fireEvent.keyDown(document.activeElement!, { key, code: key, ...more });
    await act(async () => void (await vi.advanceTimersByTimeAsync(300)));
  };
  const undo = () => press("z", { code: "KeyZ", ctrlKey: true });
  const redo = () => press("y", { code: "KeyY", ctrlKey: true });
  const start = at();
  act(() => widget()!.querySelector<HTMLElement>(".cv-grip")!.focus());
  await press("ArrowRight");
  await press("ArrowRight");
  const moved = at();
  expect(moved).not.toBe(start);

  const field = document.body.appendChild(document.createElement("input"));
  act(() => field.focus());
  await undo();
  expect(at()).toBe(moved);
  field.remove();

  await undo();
  expect(at()).toBe(start);
  await redo();
  expect(at()).toBe(moved);

  fireEvent.click(widget()!.querySelector('[aria-label="Widget settings"]')!);
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from canvas", hidden: true }));
  await waitFor(() => expect(widget()).toBeNull());
  expect(screen.getByText("Removed from canvas.")).toBeTruthy();
  await undo();
  expect(at()).toBe(moved);
  // Its notice's Undo is used up.
  expect(screen.queryByText("Removed from canvas.")).toBeNull();
});
