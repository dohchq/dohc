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
import { useEffect, useEffectEvent } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inkPath } from "../../canvasFolder";
import type {
  CanvasThreadLink,
  VersionRoundMessage,
  WorkspaceActivityEvent,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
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
const ink = vi.hoisted(() => ({
  exists: [] as boolean[],
  refresh: () => {},
  opening: undefined as Promise<void> | undefined,
}));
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
    const opened = useEffectEvent(() => {
      props.boundsRef.current = MARKS;
      props.onReady();
    });
    useEffect(() => {
      if (!exists) return;
      let shown = true;
      if (ink.opening) void ink.opening.then(() => shown && opened());
      else opened();
      return () => {
        shown = false;
        props.boundsRef.current = undefined;
      };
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  ink.opening = undefined;
});

const reference = "a".repeat(43);

/** A home of three canvases behind main's real activity path: callbacks, listing cache, batching and payload. */
async function openHome(
  cards: Card[] = [],
  firstLookupError?: Error,
  held: {
    lookup?: Promise<void>;
    walk?: Promise<void>;
    // The names in one folder, read before a note is created there.
    folder?: Promise<void>;
    drawings?: boolean;
    // A walk passes a folder at its end, not at its start.
    late?: boolean;
    threads?: CanvasThreadLink[];
    // The name of the version open instead of Main.
    version?: string;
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
  // The app at each reference, as the version open now has it.
  const apps = new Map<string, string>();
  const versions = [
    { id: "main", name: "Main", kind: "main", createdAtMs: 1 },
    { id: "v1", name: held.version ?? "Draft", kind: "named", createdAtMs: 1 },
  ];
  const open = { version: held.version ? "v1" : "main", lookups: true, home: true };
  const appOpens: string[] = [];
  const writes: { relativePath: string; text: string; expectedVersionId?: string }[] = [];
  // Each file made, and the version open when main was asked for it.
  const made: { relativePath: string; version: string }[] = [];
  const answers: unknown[] = [];
  let round: ((message: VersionRoundMessage) => void) | undefined;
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
    listChatChannels: async () => {
      if (!open.home) throw new Error("The workspace engine is not running.");
      return {
        channels: layouts.map((layout, index) => ({
          id: layout.roomId,
          name: layout.channelName,
          folderPath: canvasFolder(layout.id),
          kind: "channel",
          type: "chat",
          createdAtMs: index,
        })),
      };
    },
    listWorkspaceFiles: async ({
      filePath,
      folderPath,
    }: {
      filePath?: string;
      folderPath?: string;
    }) => {
      if (folderPath !== undefined) {
        await held.folder;
        return { files: [], folders: [] };
      }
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
    createWorkspaceFile: async ({ relativePath }: { relativePath: string }) => {
      made.push({ relativePath, version: open.version });
      return { path: relativePath };
    },
    writeWorkspaceText: async (write: { relativePath: string; text: string }) => {
      writes.push(write);
      texts.set(write.relativePath, write.text);
      return { status: "written", contentHash: write.text };
    },
    describeWorkReferences: async ({ references }: { references: string[] }) => {
      reads.links += 1;
      if (firstLookupError && known.size === 0) throw firstLookupError;
      await held.lookup;
      if (!open.lookups) throw new Error("The workspace engine is not running.");
      if (references.length === 1 && failing.has(references[0]!)) throw new Error("restarting");
      return {
        links: references.map((reference) => {
          const path = failing.has(reference) ? undefined : known.get(reference);
          const app = apps.get(reference);
          if (app)
            return {
              reference,
              kind: "app",
              label: app,
              open: { to: "app", path: app },
              versionId: open.version,
            };
          return {
            reference,
            kind: path ? "file" : null,
            label: path ?? "",
            open: path ? { to: path.includes(".") ? "file" : "app", path } : null,
          };
        }),
      };
    },
    listWorkspaceVersions: async () => ({ versions, activeVersionId: open.version }),
    onVersionRound: (listener: typeof round) => {
      round = listener;
      return () => undefined;
    },
    answerVersionRound: async (answer: unknown) => void answers.push(answer),
    listCanvasThreads: async () => held.threads ?? [],
    listSites: async () => ({
      sites: [
        {
          root: "garden",
          title: "Garden",
          authority: { kind: "workspace" },
          sourceFiles: ["garden/index.html"],
        },
      ],
    }),
    makeWorkReference: async ({ target }: { target: { path: string } }) => {
      apps.set(reference, target.path);
      return reference;
    },
    appView: async (input: { action: string; viewId: string; versionId: string }) => {
      if (input.action === "open") appOpens.push(input.versionId);
      return { kind: "unapproved", viewId: input.viewId };
    },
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
    <ReactionStoreProvider workspaceId={HOME.workspaceId}>
      <PendingSendsProvider workspaceId={HOME.workspaceId}>
        <CanvasShell
          workspace={HOME}
          workspaces={[HOME]}
          settings={null}
          accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
          refreshWorkspaceRegistry={async () => [HOME]}
        />
      </PendingSendsProvider>
    </ReactionStoreProvider>,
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
  // An agent's version change, as main tells the window about it. Main makes
  // the change once the window has answered.
  const askToChange = async () => {
    act(() => round!({ kind: "begin", roundId: 1, workspaceId: HOME.workspaceId }));
    await settle();
  };
  const changeVersion = async (activeVersionId: string) => {
    await askToChange();
    open.version = activeVersionId;
    act(() => round!({ kind: "end", roundId: 1, changed: true, activeVersionId }));
    await settle();
  };
  // Another version's canvases, with no widgets on them.
  const clearCanvases = () => {
    for (const [path, text] of texts)
      texts.set(path, JSON.stringify({ ...JSON.parse(text), cards: [] }));
  };
  return {
    writes,
    clearCanvases,
    texts,
    folders: layouts.map((layout) => canvasFolder(layout.id)),
    after,
    layouts,
    reads,
    apps,
    open,
    appOpens,
    askToChange,
    changeVersion,
    made,
    answers,
    settle,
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

it("says a widget's missing page is not in the open version", async () => {
  await openHome([card], undefined, { version: "Cheaper trip" });
  expect(await screen.findByText("Not in the version “Cheaper trip”.")).toBeTruthy();
  expect(screen.queryByText(/A file over 10 MB/)).toBeNull();
});

it("opens an app placed in a version as that version's, never as Main's, even when lookups fail", async () => {
  const home = await openHome([], undefined, { version: "Cheaper trip" });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  // One click opens only Main's app.
  const garden = await screen.findByRole("button", { name: "Add Garden, app, garden" });
  home.open.lookups = false;
  fireEvent.click(garden);
  await home.settle();
  // Nothing offers to start it before its version is known.
  for (const start of screen.queryAllByRole("button", { name: "Open" })) fireEvent.click(start);
  await home.settle();
  expect(home.appOpens).toEqual([]);
  home.open.lookups = true;
  await home.after(() => home.sync({ files: false }));
  await waitFor(() => expect(home.appOpens.length).toBeGreaterThan(0));
  expect(new Set(home.appOpens)).toEqual(new Set(["v1"]));
});

it("drops what Main's widgets showed when a version opens and nothing can be read again", async () => {
  const other = { ...card, id: "00000000-0000-4000-8000-000000000002", reference: "b".repeat(43) };
  const home = await openHome([card, other]);
  home.known.set(other.reference, "Plan.md");
  home.apps.set(reference, "garden");
  await home.after(() => home.sync({ files: false }));
  await waitFor(() => expect(home.appOpens).toEqual(["main"]));
  expect(screen.getByRole("article", { name: "Plan" })).toBeTruthy();
  home.open.lookups = false;
  home.open.home = false;
  await home.changeVersion("v1");
  // Another file can be at the same path here, so the widget must not show or edit it.
  expect(screen.queryByRole("article", { name: "Plan" })).toBeNull();
  expect(screen.queryByTestId("app-view-unapproved")).toBeNull();
  expect(screen.getAllByText(/Couldn’t check this widget’s source/).length).toBe(2);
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
  held: { drawings?: boolean; threads?: CanvasThreadLink[] } = {},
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

it("calls no canvas unavailable when only another version, opened during the first read, has it", async () => {
  const home = await openDuringFirstRead();
  const lone = newCanvas("Only in this version");
  home.texts.set(`${canvasFolder(lone.id)}/canvas.dohc.json`, JSON.stringify(lone));
  // The canvases shown stay the earlier version's.
  home.open.home = false;
  await home.changeVersion("v1");
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  expect(await home.after(home.end)).toMatchObject({ walks: 1 });
  fireEvent.click(screen.getByRole("button", { name: "All canvases" }));
  expect(screen.queryByText(/^Can’t open 1 canvas\b/)).toBeNull();
});

it("lets the version change only once a note pasted during the first read is made in its version", async () => {
  const folder = Promise.withResolvers<void>();
  const home = await openHome([], undefined, {
    version: "Cheaper trip",
    walk: new Promise(() => {}),
    folder: folder.promise,
  });
  const clipboardData = { files: [], getData: () => "Pick up prints" };
  await home.after(() => fireEvent.paste(document.body, { clipboardData }));
  await home.after(() => fireEvent.click(screen.getByRole("button", { name: "Paste" })));
  await home.askToChange();
  expect(home.made).toEqual([]);
  expect(home.answers).toEqual([]);
  await home.after(folder.resolve);
  expect(home.made).toEqual([
    { relativePath: expect.stringMatching(/\/Untitled\.md$/), version: "v1" },
  ]);
  expect(home.answers).toEqual([{ roundId: 1, ready: true }]);
  expect(shownCanvas().querySelectorAll("[data-cv-id]").length).toBe(1);
});

const view = () => shownCanvas().querySelector<HTMLElement>(".cv-plane")!.style.transform;
const stage = () => shownCanvas().querySelector<HTMLElement>(".cv-stage")!;
/** Gives the canvas a size, with everything on it in the middle, for as long as the test runs. */
const sized = () =>
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.matches(".cv-stage") ? new DOMRect(0, 0, 900, 700) : new DOMRect(400, 300, 40, 20);
  });

/** Opens a canvas with a drawing during the first read, and says how the view moved as it arrived. */
async function drawingHeldBack(
  cards: Card[],
  use: (home: Awaited<ReturnType<typeof openDuringFirstRead>>) => unknown = () => undefined,
  threads?: CanvasThreadLink[],
) {
  sized();
  const home = await openDuringFirstRead(cards, { drawings: true, threads });
  const opened = view();
  await home.after(() => use(home));
  const left = view();
  await home.after(home.end);
  expect(shownDrawing()).toBe(true);
  return { home, opened, left, arrived: view() };
}
const room = { ...card, id: card.id.replace(/1$/, "2"), reference: "room" };
const thread = { id: card.id, title: "Prices", bounds: card.bounds };

it.each<[string, Card[], () => unknown, CanvasThreadLink[]?]>([
  ["nobody touched it", [card], () => undefined],
  ["it holds only a private thread", [], () => undefined, [thread]],
  [
    "someone scrolled in a widget",
    [card],
    () => fireEvent.wheel(widget().querySelector(".cv-body")!, { deltaY: 60 }),
  ],
  [
    "someone dropped a file on its Room",
    [card, room],
    () => {
      const composer = shownCanvas().querySelector("[data-canvas-room] form")!;
      const drop = createEvent.drop(composer, {
        dataTransfer: { types: ["Files"], files: [new File(["1"], "prices.pdf")] },
      });
      fireEvent(composer, drop);
      expect(drop.defaultPrevented).toBe(true);
    },
  ],
])("keeps the view still for a drawing the first read held back when %s", async (...row) => {
  const [, cards, use, threads] = row;
  const { home, opened, left, arrived } = await drawingHeldBack(cards, use, threads);
  expect(left).toBe(opened);
  expect(arrived).toBe(left);
  // Fit takes the drawing in.
  await home.after(() => fireEvent.keyDown(stage(), { key: "1" }));
  expect(view()).toMatch(/scale\(0\.1/);
});

it("fits a drawing the first read held back on a canvas with nothing else", async () => {
  const { opened, arrived } = await drawingHeldBack([]);
  expect(arrived).not.toBe(opened);
  expect(arrived).toMatch(/scale\(0\.1/);
});

it("leaves the view where someone moved it when the drawing arrives", async () => {
  const { opened, left, arrived } = await drawingHeldBack([], () =>
    fireEvent.wheel(stage(), { deltaX: 40, deltaY: 60 }),
  );
  expect(left).not.toBe(opened);
  expect(arrived).toBe(left);
});

it("keeps the view still for a drawing that trying a failed first read again brings", async () => {
  sized();
  const home = await openDuringFirstRead([card], { drawings: true });
  const opened = view();
  await home.after(home.fail);
  home.held.walk = undefined;
  // The widget has a Try again of its own.
  const retry = screen
    .getAllByRole("button", { name: "Try again" })
    .find((button) => !shownCanvas().contains(button))!;
  await home.after(() => fireEvent.click(retry));
  expect(shownDrawing()).toBe(true);
  expect(view()).toBe(opened);
});

it("keeps the view still for a drawing that only the read after the first one lists", async () => {
  sized();
  const home = await openDuringFirstRead([card]);
  const opened = view();
  home.texts.set(shownFile(), "{}");
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  const next = Promise.withResolvers<void>();
  home.held.walk = next.promise;
  await home.after(home.end);
  expect(shownDrawing()).toBe(false);
  home.held.walk = undefined;
  await home.after(next.resolve);
  expect(shownDrawing()).toBe(true);
  expect(view()).toBe(opened);
});

it.each([false, true])(
  "fits a drawing the first read held back on coming back to its canvas (still opening: %s)",
  async (slow) => {
    sized();
    const opening = Promise.withResolvers<void>();
    if (slow) ink.opening = opening.promise;
    const home = await openDuringFirstRead([card], { drawings: true });
    const opened = view();
    await home.after(home.end);
    expect(view()).toBe(opened);
    await home.after(() => showCanvas(2));
    await home.after(() => showCanvas(1));
    await home.after(opening.resolve);
    expect(view()).toMatch(/scale\(0\.1/);
  },
);

it.each([[[card]], [[]]])("fits a drawing added after the files were read (%#)", async (cards) => {
  sized();
  const home = await openHome(cards);
  const opened = view();
  home.texts.set(shownFile(), "{}");
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  expect(shownDrawing()).toBe(true);
  expect(view()).not.toBe(opened);
  expect(view()).toMatch(/scale\(0\.1/);
});

it("keeps the selected widgets selected when the drawing arrives", async () => {
  const selected = () =>
    [...shownCanvas().querySelectorAll<HTMLElement>("[data-cv-selected]")].map(
      (el) => el.dataset.cvId,
    );
  const home = await openDuringFirstRead([card, room], { drawings: true });
  await home.after(() => fireEvent.keyDown(stage(), { key: "a", code: "KeyA", ctrlKey: true }));
  expect(selected()).toEqual([card.id, room.id]);
  await home.after(home.end);
  expect(shownDrawing()).toBe(true);
  expect(selected()).toEqual([card.id, room.id]);
});

it("offers Canvas style and Duplicate layout once the files say whether a canvas has a background", async () => {
  const home = await openDuringFirstRead([card]);
  const title = shownCanvas().getAttribute("aria-label")!;
  const offered = () => {
    const style = screen.getByRole<HTMLButtonElement>("button", { name: "Canvas style" });
    fireEvent.contextMenu(screen.getByRole("button", { name: title }));
    const rows = ["Canvas style", /^Duplicate layout/].map((name) =>
      screen.getByRole("menuitem", { name, hidden: true }),
    );
    fireEvent.keyDown(rows[0]!, { key: "Escape" });
    return [!style.disabled, ...rows.map((row) => row.getAttribute("aria-disabled") !== "true")];
  };
  expect(offered()).toEqual([false, false, false]);
  await home.after(home.end);
  expect(offered()).toEqual([true, true, true]);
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

it("shows a background an agent writes, reloads it when the file changes and lets the person put a style over it", async () => {
  const home = await openHome();
  const shown = () =>
    document.querySelector("[data-current-canvas] .cv-backdrop img")?.getAttribute("src");
  const current = document.querySelector<HTMLElement>("[data-current-canvas]")!;
  const picture = `canvas-${current.dataset.currentCanvas}/canvas.background.svg`;
  expect(shown()).toBeUndefined();
  home.texts.set(picture, "<svg/>");
  const saved = (pathSetChanged: boolean) => () =>
    home.notifyRenderer({ workspaceId: HOME.workspaceId, paths: [picture], pathSetChanged });
  await home.after(saved(true));
  const first = shown();
  expect(first).toContain(`dohc-file://home/${picture}?v=`);
  await home.after(saved(false));
  const second = shown();
  expect(second).toContain(picture);
  expect(second).not.toBe(first);
  await home.after(() => home.statusChanged(home.entry));
  expect(shown()).toBe(second);
  await home.after(() => home.notifyRenderer({ workspaceId: HOME.workspaceId }));
  expect(shown()).not.toBe(second);

  const title = current.getAttribute("aria-label")!;
  const choose = async (style: string) => {
    fireEvent.contextMenu(screen.getByRole("button", { name: title }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Canvas style", hidden: true }));
    fireEvent.click(await screen.findByRole("button", { name: style, hidden: true }));
  };
  await choose("Dusk");
  expect(shown()).toBeUndefined();
  expect(current.dataset.paper).toBe("Dusk");
  await choose("Custom");
  expect(shown()).toContain(picture);
  expect(current.dataset.paper).toBe("Dusk");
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

it("keeps the Undo key to the version its steps were made in", async () => {
  const home = await openHome([card], undefined, { version: "Cheaper trip" });
  const widget = () => document.querySelector(`[data-current-canvas] [data-cv-id="${card.id}"]`);
  const undo = async () => {
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    fireEvent.keyDown(document.body, { key: "z", code: "KeyZ", ctrlKey: true });
    await act(async () => void (await vi.advanceTimersByTimeAsync(300)));
  };
  const remove = async () => {
    fireEvent.click(widget()!.querySelector('[aria-label="Widget settings"]')!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from canvas", hidden: true }));
    await waitFor(() => expect(widget()).toBeNull());
  };
  await remove();
  await undo();
  expect(widget()).not.toBeNull();
  await remove();
  home.clearCanvases();
  await home.changeVersion("main");
  expect(screen.queryByText("Removed from canvas.")).toBeNull();
  await undo();
  expect(widget()).toBeNull();
});

it("saves several widgets moved or removed together into the open version", async () => {
  const other = {
    ...card,
    id: "00000000-0000-4000-8000-000000000002",
    bounds: { ...card.bounds, x: 500 },
  };
  const home = await openHome([card, other], undefined, { version: "Cheaper trip" });
  const press = async (key: string, more: KeyboardEventInit = {}) => {
    fireEvent.keyDown(document.activeElement!, { key, code: key, ...more });
    await act(async () => void (await vi.advanceTimersByTimeAsync(300)));
  };
  const last = () => home.writes.at(-1)!;
  const canvas = document.querySelector<HTMLElement>("[data-current-canvas]")!;
  act(() => canvas.querySelector<HTMLElement>(".cv-grip")!.focus());
  await press("a", { code: "KeyA", ctrlKey: true });
  await press("ArrowRight");
  await waitFor(() => expect(home.writes.length).toBeGreaterThan(0));
  const moved = JSON.parse(last().text).cards as Card[];
  expect(moved.every(({ id, bounds }) => bounds.x > (id === other.id ? 500 : 0))).toBe(true);
  await press("Delete");
  await waitFor(() => expect(JSON.parse(last().text).cards).toEqual([]));
  expect(home.writes.every(({ expectedVersionId }) => expectedVersionId === "v1")).toBe(true);
});

it("offers a canvas whose creation was interrupted only in the version it was started in", async () => {
  const plan = JSON.stringify(newCanvas("Copy of Fair"));
  localStorage.setItem("dohc:canvas:home:pending:v1", plan);
  const home = await openHome([], undefined, { version: "Cheaper trip" });
  const resume = () => screen.queryAllByRole("button", { name: "Resume creating Copy of Fair" });
  expect(resume().length).toBeGreaterThan(0);
  await home.changeVersion("main");
  expect(resume()).toEqual([]);
  expect(localStorage.getItem("dohc:canvas:home:pending:v1")).toBe(plan);
});
