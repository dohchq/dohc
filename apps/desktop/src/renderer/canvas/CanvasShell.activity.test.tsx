// @vitest-environment jsdom
import type { Card } from "@dohc/workspace-contracts/canvas";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
vi.mock("./CanvasInkLayer", () => ({
  CanvasInk: ({ exists, ctx }: { exists: boolean; ctx: { refresh(): void } }) => {
    if (ink.exists.at(-1) !== exists) ink.exists.push(exists);
    ink.refresh = ctx.refresh;
    return <div data-testid="drawing" />;
  },
}));

Element.prototype.scrollIntoView = () => undefined;

const { CanvasShell } = await import("./CanvasShell");
const { PendingSendsProvider } = await import("../workbench/pendingSends");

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
    file?: Promise<void>;
    drawings?: boolean;
    // A walk passes a folder at its end, not at its start.
    late?: boolean;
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
        await held.file;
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
            open: path ? { to: "file", path } : null,
          };
        }),
      };
    },
    listSites: async () => ({ sites: [] }),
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
  render(
    <PendingSendsProvider workspaceId={HOME.workspaceId}>
      <CanvasShell
        workspace={HOME}
        workspaces={[HOME]}
        settings={null}
        accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
        refreshWorkspaceRegistry={async () => [HOME]}
      />
    </PendingSendsProvider>,
  );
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

it("offers Draw once it knows whether the canvas has a drawing, without the home's other files", async () => {
  let found = () => {};
  const file = new Promise<void>((resolve) => (found = resolve));
  const home = await openHome([], undefined, { walk: new Promise(() => {}), file });
  const draw = () => screen.getByRole<HTMLButtonElement>("button", { name: "Draw on canvas" });
  expect(draw().disabled).toBe(true);
  await home.after(found);
  expect(draw().disabled).toBe(false);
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

it("keeps a drawing found after the first read passed it, until the next read ends", async () => {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk });
  expect(screen.queryByTestId("drawing")).toBeNull();
  for (const { id } of home.layouts) home.texts.set(inkPath(canvasFolder(id)), "{}");
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  expect(screen.getByTestId("drawing")).toBeTruthy();

  let settle = () => {};
  home.held.walk = new Promise<void>((resolve) => (settle = resolve));
  expect(await home.after(release)).toMatchObject({ walks: 1 });
  expect(screen.getByTestId("drawing")).toBeTruthy();
  await home.after(settle);
  expect(screen.getByTestId("drawing")).toBeTruthy();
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

it.each(["just before", "only after"])(
  "keeps a drawing found after the second read passed it, when that read ends and its notice comes %s",
  async (notice) => {
    const home = await openDuringSecondRead();
    const drawing = inkPath(canvasFolder(home.layouts[1]!.id));
    home.texts.set(drawing, "{}");
    expect(screen.queryByTestId("drawing")).toBeNull();
    await home.after(() => fireEvent.keyDown(window, { code: "Digit2", ctrlKey: true }));
    expect(screen.getByTestId("drawing")).toBeTruthy();

    const notify = () => home.notifyRenderer({ workspaceId: HOME.workspaceId });
    let settle = () => {};
    if (notice === "just before")
      await home.after(async () => {
        notify();
        await vi.advanceTimersByTimeAsync(150);
        home.held.walk = new Promise<void>((resolve) => (settle = resolve));
        home.end();
      });
    else await home.after(home.end);
    expect(screen.getByTestId("drawing")).toBeTruthy();
    if (notice === "only after") await home.after(notify);
    await home.after(settle);
    expect(screen.getByTestId("drawing")).toBeTruthy();

    home.texts.delete(drawing);
    await home.after(notify);
    expect(screen.queryByTestId("drawing")).toBeNull();
  },
);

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

it("keeps a deleted drawing gone when the first read still lists it", async () => {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk, drawings: true });
  expect(screen.getByTestId("drawing")).toBeTruthy();
  for (const { id } of home.layouts) home.texts.delete(inkPath(canvasFolder(id)));
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  expect(screen.queryByTestId("drawing")).toBeNull();

  home.held.walk = new Promise<void>(() => {});
  expect(await home.after(release)).toMatchObject({ walks: 1 });
  expect(screen.queryByTestId("drawing")).toBeNull();
});

const shownCanvas = () => document.querySelector<HTMLElement>("[data-current-canvas]")!;
const shownDrawing = () => shownCanvas().querySelector("[data-testid=drawing]") !== null;
/** The drawing's file for the canvas shown, which lists newest first. */
const shownFile = () => inkPath(canvasFolder(shownCanvas().dataset.currentCanvas!));
const showCanvas = (number: number) =>
  fireEvent.keyDown(window, { code: `Digit${number}`, ctrlKey: true });

it("shows and hides a drawing the read that ends knew of before its notice", async () => {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk, late: true });
  const first = shownFile();
  const second = inkPath(canvasFolder(home.layouts[1]!.id));
  home.texts.set(second, "{}");
  await home.after(() => showCanvas(2));
  expect(shownDrawing()).toBe(true);
  await home.after(() => showCanvas(1));
  expect(shownDrawing()).toBe(false);

  // One arrives and the other goes, both before the walk reaches their folders.
  home.texts.set(first, "{}");
  home.texts.delete(second);
  expect(await home.after(release)).toMatchObject({ walks: 0 });
  expect(shownDrawing()).toBe(true);
  await home.after(() => showCanvas(2));
  expect(shownDrawing()).toBe(false);
});

it("hides a drawing deleted while the files are read, once that read ends", async () => {
  let release = () => {};
  const walk = new Promise<void>((resolve) => (release = resolve));
  const home = await openHome([], undefined, { walk, late: true, drawings: true });
  expect(shownDrawing()).toBe(true);
  for (const { id } of home.layouts) home.texts.delete(inkPath(canvasFolder(id)));
  expect(await home.after(release)).toMatchObject({ walks: 0 });
  expect(shownDrawing()).toBe(false);
});

it("keeps a drawing found during a read that missed it, after showing another canvas", async () => {
  const home = await openDuringSecondRead();
  home.texts.set(inkPath(canvasFolder(home.layouts[1]!.id)), "{}");
  await home.after(() => showCanvas(2));
  expect(shownDrawing()).toBe(true);
  await home.after(() => showCanvas(1));
  await home.after(home.end);
  // Back before its drawing is looked for again.
  let found = () => {};
  home.held.file = new Promise<void>((resolve) => (found = resolve));
  await home.after(() => showCanvas(2));
  expect(shownDrawing()).toBe(true);
  await home.after(found);
  expect(shownDrawing()).toBe(true);
});

it.each(["still read", "settled"])(
  "keeps the drawing open from its first mark on, while the files are %s",
  async (files) => {
    let release = () => {};
    const walk = new Promise<void>((resolve) => (release = resolve));
    const home = await openHome([], undefined, files === "settled" ? {} : { walk });
    ink.exists = [];
    await home.after(() => fireEvent.click(screen.getByRole("button", { name: "Draw on canvas" })));
    const layer = screen.getByTestId("drawing");
    const drawing = shownFile();
    // The file is made, then its notice comes, as each later mark's does.
    let found = () => {};
    home.held.file = new Promise<void>((resolve) => (found = resolve));
    await home.after(() => {
      home.texts.set(drawing, "{}");
      ink.refresh();
    });
    const saved = (pathSetChanged: boolean) =>
      home.notifyRenderer({ workspaceId: HOME.workspaceId, paths: [drawing], pathSetChanged });
    await home.after(() => saved(true));
    await home.after(found);
    await home.after(() => saved(false));
    await home.after(release);
    await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
    expect(ink.exists).toEqual([false, true]);
    expect(screen.getByTestId("drawing")).toBe(layer);
  },
);

it("has a drawing that came while its canvas was hidden ready when it is shown", async () => {
  const home = await openHome();
  await home.after(() => showCanvas(2));
  const drawing = shownFile();
  await home.after(() => showCanvas(1));
  home.texts.set(drawing, "{}");
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  home.held.file = new Promise(() => {});
  await home.after(() => showCanvas(2));
  expect(shownDrawing()).toBe(true);
});

it("keeps a drawing on screen when a look that began before its canvas opened again ends", async () => {
  const home = await openDuringSecondRead();
  home.texts.set(inkPath(canvasFolder(home.layouts[1]!.id)), "{}");
  await home.after(() => showCanvas(2));
  await home.after(() => showCanvas(3));
  let end = () => {};
  home.held.file = new Promise<void>((resolve) => (end = resolve));
  // Two canvases stay open, so this one closes the second.
  await home.after(() => showCanvas(1));
  await home.after(() => showCanvas(2));
  expect(shownDrawing()).toBe(true);
  home.held.file = new Promise(() => {});
  await home.after(end);
  expect(shownDrawing()).toBe(true);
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

it("shows a drawing as soon as a notice names it, before the files are read again", async () => {
  const home = await openHome();
  const drawing = shownFile();
  const { listings } = home.reads;
  home.texts.set(drawing, "{}");
  await act(async () => {
    home.notifyRenderer({
      workspaceId: HOME.workspaceId,
      paths: [drawing],
      pathSetChanged: true,
    });
    // Main batches notices for 100 ms, and reading the files waits 200 more.
    await vi.advanceTimersByTimeAsync(150);
  });
  expect(shownDrawing()).toBe(true);
  expect(home.reads.listings).toBe(listings);
});

it("finds a drawing while changes come faster than it can be looked for", async () => {
  const home = await openHome();
  Object.defineProperty(home.held, "file", {
    get: () => new Promise<void>((resolve) => setTimeout(resolve, 700)),
  });
  home.texts.set(shownFile(), "{}");
  for (let i = 0; i < 20; i += 1)
    await act(async () => {
      home.notifyRenderer({ workspaceId: HOME.workspaceId });
      await vi.advanceTimersByTimeAsync(150);
    });
  expect(shownDrawing()).toBe(true);
});

it("keeps the last answer about a drawing when looking for it fails", async () => {
  const home = await openHome([], undefined, { drawings: true });
  const failed = Promise.reject(new Error("busy"));
  failed.catch(() => undefined);
  home.held.file = failed;
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  expect(shownDrawing()).toBe(true);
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
