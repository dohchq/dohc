// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { advanceReopenKey } from "../documentVersionKey";
import type { Card, Layout } from "@dohc/workspace-contracts/canvas";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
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
import type { NoticeTarget } from "../../notices/noticeTarget";
import type { PageEditor } from "../MarkdownView";
import type { RegistryEntry } from "../../workspaces/registryStore";
import { createWorkspaceAuthorityOwner } from "../../workspaces/workspaceAuthorityOwner";
import { WorkspaceFileListingCache } from "../../workspaces/workspaceFileListingCache";
import { canvasFolder, newCanvas } from "./canvasStore";
import { dismissOrphanedDraft, useAllOrphanedDrafts } from "../orphanedDrafts";
import { seenCanvas } from "./seen";
import { playSound } from "../sound";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

vi.mock("../sound", () => ({ playSound: vi.fn(), soundOn: () => true, setSoundOn: vi.fn() }));

// The page a new note's card hands over once it is ready. Left out: it never is.
const opened = vi.hoisted(() => ({ page: undefined as unknown }));
vi.mock("./CanvasFile", async (load) => {
  const actual = await load<typeof import("./CanvasFile")>();
  return {
    ...actual,
    FileWidget: (props: Parameters<typeof actual.FileWidget>[0]) => {
      const { onEditorReady } = props;
      useEffect(() => {
        if (opened.page !== undefined) onEditorReady?.(opened.page as PageEditor | null);
      }, [onEditorReady]);
      return <actual.FileWidget {...props} />;
    },
  };
});

await vi.hoisted(async () => {
  const { stubObservers } = await import("../layout.testSupport");
  stubObservers();
});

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
// Only a home that doesn't sync offers Open for an app nobody has allowed yet.
const LOCAL: WorkspaceSummary = { ...HOME, sync: undefined };

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  cleanup();
  opened.page = undefined;
  for (const { workspaceId, path, draft } of setAside())
    void dismissOrphanedDraft(workspaceId, path, draft.id);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const reference = "a".repeat(43);
const setAside = () => renderHook(() => useAllOrphanedDrafts()).result.current;

/** A home behind main's real activity path: callbacks, listing cache, batching and payload. */
async function openHome(
  cards: Card[] = [],
  firstLookupError?: Error,
  versionName?: string,
  workspace = HOME,
  titles = ["Fair", "Shop", "Notes"],
) {
  const layouts = titles.map((title, index) => ({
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
  const reads = { layouts: 0, listings: 0, walks: 0, runs: 0, links: 0, questions: 0 };
  const known = new Map<string, string>();
  const failing = new Set<string>();
  // The app at each reference, as the version open now has it.
  const apps = new Map<string, string>();
  const versions = [
    { id: "main", name: "Main", kind: "main", createdAtMs: 1 },
    { id: "v1", name: versionName ?? "Draft", kind: "named", createdAtMs: 1 },
  ];
  const open = {
    version: versionName ? "v1" : "main",
    lookups: true,
    recorded: true,
    home: true,
    places: true,
  };
  const appOpens: string[] = [];
  const writes: { relativePath: string; text: string; expectedVersionId?: string }[] = [];
  let round: ((message: VersionRoundMessage) => void) | undefined;
  const held: {
    lookup?: Promise<void>;
    place?: Promise<void>;
    write?: Promise<void> | undefined;
    loseRoomReply?: boolean;
    // What the next item placed is given.
    reference?: string;
    // Refused with its batch once more, as recording ends between two batches.
    late?: string | undefined;
    activeRun?: boolean;
    shared?: string;
    unread?: string;
    lastRun?: object;
    // By Room, what an agent's own thread does with a message forwarded from it.
    rooms?: Record<string, { forwarded: boolean; waiting?: true }>;
    threads?: { canvasId: string; working: boolean; waiting?: true }[];
    // By Room, who asked the question that has no answer there, and in which lane.
    questions?: Record<string, { by: "agent" | "human" | "link"; lane: "chat" | "posts" }>;
    // Holds back what a Room's conversations say.
    conversations?: Promise<void> | undefined;
    // Answers for a home with no lists, holding back one being made.
    list?: Promise<void>;
  } = {};
  let finished = (_event: { workspaceId: string; channelId: string }) => {};
  const cache = new WorkspaceFileListingCache();
  const attachment = Symbol("home");
  async function listWorkspaceFiles() {
    reads.listings += 1;
    const listing = await cache.list({
      workspaceId: HOME.workspaceId,
      attachmentId: attachment,
      allowCached: true,
      load: async () => {
        reads.walks += 1;
        return { files: [...texts.keys()].map((path) => ({ path, kind: "file" })), folders: [] };
      },
    });
    return { ...listing, visibility: { status: "ready", rules: [] } };
  }
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  const named: Record<string, unknown> = {
    platform: "win32",
    listLargeFiles: async () => ({ files: [], missing: [] }),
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
          ...(held.shared === layout.roomId ? { roomShared: true } : {}),
          fileLinks: { kind: "any" },
          name: layout.channelName,
          folderPath: canvasFolder(layout.id),
          kind: "channel",
          type: "chat",
          createdAtMs: index,
        })),
      };
    },
    onAgentRunFinished: (listener: typeof finished) => {
      finished = listener;
      return () => undefined;
    },
    refreshCanvasFiles: async () => ({ kind: "full", listing: await listWorkspaceFiles() }),
    listWorkspaceFiles,
    readWorkspaceText: async ({ relativePath }: { relativePath: string }) => {
      const text = texts.get(relativePath);
      if (text === undefined) throw new Error(`No ${relativePath}`);
      reads.layouts += 1;
      return { text, contentHash: text, truncated: false };
    },
    writeWorkspaceText: async (write: { relativePath: string; text: string }) => {
      writes.push(write);
      await held.write;
      texts.set(write.relativePath, write.text);
      if (held.loseRoomReply) {
        held.loseRoomReply = false;
        const layout = JSON.parse(write.text) as Layout;
        if (layout.roomId) layouts.push({ ...layout, roomId: layout.roomId });
        throw new Error("lost reply");
      }
      return { status: "written", contentHash: write.text };
    },
    describeWorkReferences: async ({ references }: { references: string[] }) => {
      reads.links += 1;
      if (firstLookupError && known.size === 0) throw firstLookupError;
      await held.lookup;
      if (!open.lookups) throw new Error("The workspace engine is not running.");
      const late = held.late !== undefined && references.includes(held.late);
      if (late && open.recorded) held.late = undefined;
      if (!open.recorded || late)
        throw new Error("DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.");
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
            open: path ? { to: "file", path } : null,
          };
        }),
      };
    },
    listWorkspaceVersions: async () => ({ versions, activeVersionId: open.version }),
    onVersionRound: (listener: typeof round) => {
      round = listener;
      return () => undefined;
    },
    answerVersionRound: async () => undefined,
    keptAppViews: 4,
    listCanvasThreads: async () => [],
    listSites: async () => ({
      sites: [
        {
          root: "garden",
          title: "Garden",
          authority: { kind: "workspace" },
          sourceFiles: ["garden/index.html"],
        },
        {
          root: "budget",
          title: "Budget",
          authority: { kind: "workspace" },
          sourceFiles: ["budget/index.html"],
        },
      ],
    }),
    dataset: async (input: { action?: string; definition?: { datasetId: string } }) => {
      if (!held.list) return await new Promise(() => undefined);
      if (input.action !== "create") return { kind: "list", nextCursor: null, datasets: [] };
      await held.list;
      const { definition } = input;
      return { kind: "approved", revision: { datasetId: definition!.datasetId, definition } };
    },
    createWorkspaceFile: async (file: { relativePath: string; initialText: string }) => {
      if (texts.has(file.relativePath)) throw Object.assign(new Error("Taken"), { code: "EEXIST" });
      texts.set(file.relativePath, file.initialText);
      return { path: file.relativePath };
    },
    makeWorkReference: async ({ target }: { target: { kind: string; path: string } }) => {
      const made = held.reference ?? reference;
      await held.place;
      if (!open.places) throw new Error("Workspace is still updating. Try again.");
      (target.kind === "file" ? known : apps).set(made, target.path);
      return made;
    },
    appView: async (input: { action: string; viewId: string; versionId: string }) => {
      if (input.action === "open") appOpens.push(input.versionId);
      return { kind: "unapproved", viewId: input.viewId };
    },
    listChatUnread: async () => {
      reads.runs += 1;
      const { activeRun = false, lastRun } = held;
      return {
        chats: layouts.map(({ roomId }) => ({
          channelId: roomId,
          kind: "channel",
          unreadCount: held.unread === roomId ? 1 : 0,
          activeRun,
          agentWork: { forwarded: false, lastRun, ...held.rooms?.[roomId] },
        })),
      };
    },
    listChannelThreads: async ({ channelId, lane }: { channelId: string; lane?: string }) => {
      await held.conversations;
      const question = held.questions?.[channelId];
      const quiet = { id: "quiet-" + channelId, openDecisionCount: 0 };
      return {
        threads: [
          quiet,
          ...(question?.lane === lane ? [{ id: channelId, openDecisionCount: 1 }] : []),
        ],
      };
    },
    listChatMessages: async ({ threadId }: { threadId: string }) => {
      reads.questions += 1;
      const by = held.questions?.[threadId]?.by;
      return {
        messages: [
          { id: "said", authorKind: "agent" },
          // An agent signed in through a share link.
          { id: "asked", authorKind: by, ...(by === "link" ? { linkAgent: true } : {}) },
        ],
      };
    },
    listChatThreadDecisions: async () => ({
      decisions: [
        { messageId: "said", state: "resolved" },
        { messageId: "asked", state: "open" },
      ],
    }),
    readCanvasThreadWork: async () =>
      (held.threads ?? []).map((thread) => ({ linkId: thread.canvasId, runIds: [], ...thread })),
  };
  stubDesktopBridge(named);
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
  const shell = (activation?: { id: number; target: NoticeTarget }) => (
    <PendingSendsProvider workspaceId={workspace.workspaceId}>
      <ReactionStoreProvider workspaceId={workspace.workspaceId}>
        <CanvasShell
          onSwitchWorkspace={vi.fn()}
          workspace={workspace}
          workspaces={[workspace]}
          settings={null}
          accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
          refreshWorkspaceRegistry={async () => [workspace]}
          {...(activation ? { activation } : {})}
        />
      </ReactionStoreProvider>
    </PendingSendsProvider>
  );
  let view = render(shell());
  const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(3_000)));
  await waitFor(() => expect(reads.layouts).toBeGreaterThanOrEqual(layouts.length));
  // The desk reconciles every canvas once after it opens.
  await settle();
  const after = async (event: () => void) => {
    const before = { ...reads };
    act(event);
    await settle();
    return {
      layouts: reads.layouts - before.layouts,
      listings: reads.listings - before.listings,
      walks: reads.walks - before.walks,
      runs: reads.runs - before.runs,
      links: reads.links - before.links,
    };
  };
  const questionReads = () => reads.questions;
  // An agent's version change, as main tells the window about it.
  const changeVersion = async (activeVersionId: string) => {
    act(() => round!({ kind: "begin", roundId: 1, workspaceId: HOME.workspaceId }));
    await settle();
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
    named,
    showWorkspace: async (next: WorkspaceSummary) => {
      workspace = next;
      view.rerender(shell());
      await settle();
    },
    questionReads,
    clearCanvases,
    texts,
    folders: layouts.map((layout) => canvasFolder(layout.id)),
    ids: layouts.map((layout) => layout.id),
    /** Follows a Notice's link. */
    follow: async (target: NoticeTarget) => {
      view.rerender(shell({ id: 1, target }));
      await settle();
    },
    restart: async () => {
      view.unmount();
      view = render(shell());
      await settle();
    },
    after,
    apps,
    open,
    appOpens,
    changeVersion,
    settle,
    known,
    failing,
    held,
    notifyRenderer,
    statusChanged: callbacks.notifyStatusChanged,
    sync: callbacks.createRelayOnChange(entry),
    entry,
    finished: (channelId: string, workspaceId = HOME.workspaceId) =>
      act(() => finished({ workspaceId, channelId })),
  };
}

it("sounds an agent's finish on the open canvas though its Room isn't drawn, and none elsewhere", async () => {
  const home = await openHome();
  const played = vi.mocked(playSound);
  played.mockClear();
  const title = document.querySelector("[data-cv-tab][aria-current]")!.textContent;
  const at = ["Fair", "Shop", "Notes"].indexOf(title);
  expect(at).toBeGreaterThanOrEqual(0);
  home.finished(`room-${at}`, "other-home");
  home.finished(`room-${(at + 1) % 3}`);
  expect(played).not.toHaveBeenCalled();
  home.finished(`room-${at}`);
  expect(played.mock.calls).toEqual([["done"]]);
});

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

it("refreshes a missing file when its reference arrives and drops the server message on pause", async () => {
  const home = await openHome([card]);
  const note = /This server doesn’t take files over 10 MB/;
  expect(screen.queryByText(note)).toBeNull();
  home.named.listLargeFiles = async () => ({
    files: [],
    missing: [{ reference, sync: { state: "unsupported" } }],
  });
  await home.after(() => home.sync({ files: false }));
  expect(await screen.findByText(note)).toBeTruthy();
  home.named.listLargeFiles = async () => ({ files: [], missing: [] });
  await home.showWorkspace({ ...HOME, sync: "paused" });
  expect(screen.queryByText(note)).toBeNull();
});

it("stops polling a file that never starts uploading and still responds to Try again", async () => {
  const home = await openHome([card]);
  const waiting = vi.fn(async () => ({
    files: [],
    missing: [{ reference, sync: { state: "waiting" } }],
  }));
  home.named.listLargeFiles = waiting;
  await home.after(() => home.sync({ files: false }));
  expect(await screen.findByText("Waiting to sync")).toBeTruthy();
  const tick = async (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  await tick(6_000);
  expect(waiting.mock.calls.length).toBeGreaterThan(1);
  await tick(60_000);
  const before = waiting.mock.calls.length;
  await tick(15_000);
  expect(waiting).toHaveBeenCalledTimes(before);
  home.named.listLargeFiles = async () => ({
    files: [],
    missing: [{ reference, sync: { state: "moving", percent: 31 } }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText(/has sent 31%/)).toBeTruthy();
});

it("says a widget's missing page is not in the open version", async () => {
  await openHome([card], undefined, "Cheaper trip");
  expect(await screen.findByText("Not in the version “Cheaper trip”.")).toBeTruthy();
  expect(screen.queryByText(/A file over 10 MB/)).toBeNull();
});

it("opens an app placed in a version as that version's, never as Main's, even when lookups fail", async () => {
  const home = await openHome([], undefined, "Cheaper trip");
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

it("gives a list that finished after Choose again was closed a place of its own", async () => {
  const home = await openHome([card]);
  let made = () => {};
  home.held.list = new Promise((resolve) => (made = resolve));
  home.held.reference = "b".repeat(43);
  await home.after(() => undefined);
  fireEvent.click(screen.getAllByRole("button", { name: "Choose again" })[0]!);
  fireEvent.click(await screen.findByRole("button", { name: "Table" }));
  fireEvent.click(await screen.findByRole("button", { name: "New table" }));
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await home.settle();
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await screen.findByRole("button", { name: "Table" });
  home.writes.length = 0;

  await home.after(() => made());
  await waitFor(() => expect(home.writes).not.toHaveLength(0));
  // The widget that was open to a new choice keeps its source, and the panel stays open.
  const { cards } = JSON.parse(home.writes.at(-1)!.text) as Layout;
  expect(cards.map(({ reference }) => reference)).toEqual([reference, home.held.reference]);
  expect(screen.getByRole("button", { name: "Table" })).toBeTruthy();
});

it.each([
  ["replaced before it finished", "replaced", "making"],
  ["deleted before it finished", "deleted", "making"],
  ["replaced while it was placed", "replaced", "placing"],
  ["deleted while it was placed", "deleted", "placing"],
  ["still being deleted when it was placed", "deleting", "placing"],
  ["deleted before Try again placed it", "deleted", "refused"],
  ["replaced before Try again placed it", "replaced", "refused"],
] as const)("says where a list is when its canvas was %s", async (_, how, during) => {
  const home = await openHome([], undefined, "Cheaper trip");
  let made = () => {};
  let placed = () => {};
  let written = () => {};
  home.held.list = new Promise((resolve) => (made = resolve));
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("button", { name: "Table" }));
  fireEvent.click(await screen.findByRole("button", { name: "New table" }));
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  if (during === "placing") home.held.place = new Promise((resolve) => (placed = resolve));
  if (during === "refused") home.open.places = false;
  if (during !== "making") await home.after(() => made());
  if (during === "refused") await screen.findByText(/^Couldn’t add Tasks to /);
  if (how === "replaced") await home.changeVersion("main");
  else {
    const title = shownCanvas()!;
    if (how === "deleting") home.held.write = new Promise((resolve) => (written = resolve));
    fireEvent.contextMenu(screen.getByRole("button", { name: title }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete canvas", hidden: true }));
    if (how === "deleted") await waitFor(() => expect(tabs()).not.toContain(title));
  }
  await home.settle();
  const ready = "Tasks is ready. Add it to a canvas from the Library.";
  expect(screen.queryByText(ready)).toBeNull();
  home.open.places = true;
  home.writes.length = 0;

  if (during === "refused") {
    // The deletion's own notice covers the failure, which stays in Notices.
    if (how === "deleted") fireEvent.click(screen.getByRole("button", { name: /^Notices/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  }
  await home.after(() => (made(), placed()));
  expect(await screen.findByText(ready)).toBeTruthy();
  if (how === "deleting") {
    await home.after(() => written());
    await screen.findByText(/ to Deleted\.$/);
    // The deletion's own notice covers it, and it stays in Notices.
    fireEvent.click(screen.getByRole("button", { name: /^Notices/ }));
    expect(await screen.findByText(ready)).toBeTruthy();
  }
  expect(home.writes).toEqual([]);
});

it.each([false, true])(
  "says in the next home that a list was left while it was placed (after Try again: %s)",
  async (again) => {
    const home = await openHome();
    let made = () => {};
    let placed = () => {};
    const hold = () => (home.held.place = new Promise((resolve) => (placed = resolve)));
    home.held.list = new Promise((resolve) => (made = resolve));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("button", { name: "Table" }));
    fireEvent.click(await screen.findByRole("button", { name: "New table" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    if (again) home.open.places = false;
    else hold();
    await home.after(() => made());
    if (again) {
      const retry = await screen.findByRole("button", { name: "Try again" });
      home.open.places = true;
      hold();
      await home.after(() => fireEvent.click(retry));
    }
    await home.restart();
    expect(screen.queryByText(/^You left before/)).toBeNull();
    await home.after(() => placed());
    expect(await screen.findByText(/^You left before Tasks was ready for /)).toBeTruthy();
    expect(screen.queryByText(/^Tasks is ready/)).toBeNull();
  },
);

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

it("excludes the tab opened before the idle check and tracks later named edits on a cold tab", async () => {
  const home = await openHome([card], undefined, undefined, LOCAL);
  fireEvent.click(screen.getByRole("button", { name: "Fair" }));
  await home.settle();
  const idle = new Set<() => void>();
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    idle.add(callback);
    return idle.size;
  });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  const path = "Plans/Train.md";
  home.known.set(reference, path);
  home.texts.set(path, "Train");
  await home.restart();
  const shop = seenCanvas(HOME.workspaceId, home.ids[1]!);
  const checked = vi.spyOn(shop, "closedPages");
  fireEvent.click(screen.getByRole("button", { name: "Shop" }));
  await home.settle();
  const notes = seenCanvas(HOME.workspaceId, home.ids[2]!);
  const cold = vi.spyOn(notes, "closedPages");
  await home.after(() => {
    for (const run of idle) run();
  });
  expect(cold).toHaveBeenCalled();
  expect(checked).not.toHaveBeenCalled();
  notes.rememberPages([{ ...card, source: { kind: "file", path } }]);
  notes.file(card.id, "before");
  notes.seen(card.id);
  expect(notes.changed()).toBe(false);
  const tokens = vi.fn(async () => ({ tokens: ["after"] }));
  home.named.fileTokens = tokens;
  const save = (file: string) =>
    home.after(() =>
      home.notifyRenderer({
        workspaceId: HOME.workspaceId,
        paths: [file],
        pathSetChanged: false,
      }),
    );
  await save("Plans/Other.md");
  expect(tokens).not.toHaveBeenCalled();
  await save(path);
  expect(tokens).toHaveBeenCalledWith({ workspaceId: HOME.workspaceId, paths: [path] });
  expect(notes.changed()).toBe(true);
  tokens.mockResolvedValue({ tokens: ["before"] });
  await save(path);
  expect(notes.changed()).toBe(false);
});

it("keeps unread Room activity on an owned canvas with sharing on", async () => {
  const home = await openHome([], undefined, undefined, LOCAL);
  fireEvent.click(screen.getByRole("button", { name: "Fair" }));
  await home.settle();
  home.held.shared = "room-1";
  home.held.unread = "room-1";
  await home.restart();
  expect(document.querySelector('[data-cv-tab="' + home.ids[1] + '"]')?.getAttribute("title")).toBe(
    "Shop · Unread in Room",
  );
});

it("points back to the right tab for Room and linked thread activity without opening other canvases", async () => {
  const home = await openHome([], undefined, undefined, LOCAL);
  fireEvent.click(screen.getByRole("button", { name: "Fair" }));
  await home.settle();
  const shop = document.querySelector('[data-cv-tab="' + home.ids[1] + '"]')!;
  const notes = document.querySelector('[data-cv-tab="' + home.ids[2] + '"]')!;
  home.held.unread = "room-1";
  home.held.threads = [{ canvasId: home.ids[2]!, working: true }];
  const reads = await home.after(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(shop.getAttribute("title")).toBe("Shop · Unread in Room");
  expect(notes.getAttribute("title")).toBe("Notes · Agent working");
  expect(reads).toMatchObject({ links: 0, runs: 1 });
  expect(tabs().toSorted()).toEqual(["Fair", "Notes", "Shop"]);
  await home.restart();
  expect(
    document.querySelector('[data-cv-tab="' + home.ids[1] + '"]')?.getAttribute("aria-description"),
  ).toContain("Unread in Room");
  delete home.held.unread;
  home.held.threads = [{ canvasId: home.ids[2]!, working: false, waiting: true }];
  await home.after(() => home.statusChanged(home.entry));
  expect(document.querySelector('[data-cv-tab="' + home.ids[1] + '"]')?.getAttribute("title")).toBe(
    "Shop",
  );
  await home.settle();
  expect(document.querySelector('[data-cv-tab="' + home.ids[2] + '"]')?.getAttribute("title")).toBe(
    "Notes · Agent waiting",
  );
});

it("lights the Room an agent works in, and no other widget, until its run ends", async () => {
  const room = { ...card, id: "00000000-0000-4000-8000-000000000003", reference: "room" };
  const home = await openHome([card, room]);
  const lit = () =>
    [...document.querySelectorAll("[data-current-canvas] .cv-light")].map(
      (light) => light.closest<HTMLElement>(".cv-card")!.dataset.cvId,
    );
  expect(lit()).toEqual([]);
  home.held.activeRun = true;
  await home.after(() => home.statusChanged(home.entry));
  expect(lit()).toEqual([room.id]);
  home.held.activeRun = false;
  home.held.lastRun = { id: "1", finished: true, endedAtMs: Date.now() };
  await home.after(() => home.statusChanged(home.entry));
  await waitFor(() => expect(lit()).toEqual([]));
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

it("refreshes a Library preview without a widget when activity omits paths", async () => {
  const home = await openHome();
  const path = "Costs.docx";
  home.texts.set(path, "");
  await home.after(() =>
    home.notifyRenderer({ workspaceId: "home", paths: [path], pathSetChanged: true }),
  );
  const documentWith = (text: string) => ({
    kind: "word",
    legacy: false,
    blocks: [{ text, heading: 0 }],
  });
  const read = vi.fn().mockResolvedValue(documentWith("First read"));
  home.named.readDocumentPreview = read;
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("button", { name: /Preview Costs/ }));
  await screen.findByText("First read");
  read.mockResolvedValue(documentWith("Second read"));
  await home.after(() => home.notifyRenderer({ workspaceId: "home", paths: ["Other.pdf"] }));
  expect(read).toHaveBeenCalledOnce();
  await home.after(() => home.notifyRenderer({ workspaceId: "home" }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Second read")).toBeTruthy();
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

const press = async (key: string, more: KeyboardEventInit = {}) => {
  fireEvent.keyDown(document.activeElement!, { key, code: key, ...more });
  await act(async () => void (await vi.advanceTimersByTimeAsync(300)));
};

it("refreshes Home map on in-place List and visibility changes with unchanged file paths", async () => {
  const home = await openHome([card], undefined, undefined, LOCAL);
  const open = {
    to: "data",
    datasetPath: "orders/dataset.json",
    datasetId: "orders",
    tableId: "items",
  };
  let name = "Orders";
  home.named.describeWorkReferences = async () => ({
    links: [{ reference, open: name ? open : null }],
  });
  home.named.dataset = async () => ({
    kind: "list",
    nextCursor: null,
    datasets: [
      {
        ...open,
        tables: [{ tableId: "items", name, fields: [] }],
        operations: [{ tableId: "items", kind: "read", readOnly: true, fieldIds: [] }],
      },
    ],
  });
  fireEvent.click(screen.getByRole("button", { name: "Home map" }));
  await screen.findByRole("button", { name: "Trace Orders on 3 canvases" });
  const map = within(screen.getByRole("dialog", { name: "Home map" }));
  const saved = (path: string) =>
    home.after(() =>
      home.notifyRenderer({ workspaceId: HOME.workspaceId, paths: [path], pathSetChanged: false }),
    );
  name = "Deliveries";
  await saved(open.datasetPath);
  expect(map.getByRole("button", { name: "Trace Deliveries on 3 canvases" })).toBeTruthy();
  name = "";
  await saved(".dohc/visibility.toml");
  expect(map.queryByRole("button", { name: /^Trace/ })).toBeNull();
});

it("retires a Home map connection when capture catches up to an external move", async () => {
  const home = await openHome([card], undefined, undefined, LOCAL);
  const path = "Lanterns.md";
  let captured = false;
  home.named.describeWorkReferences = async () => ({
    links: [{ reference, open: captured ? null : { to: "file", path } }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Home map" }));
  const route = { name: "Trace Lanterns on 3 canvases" };
  await screen.findByRole("button", route);
  const changed = (pathSetChanged: boolean) =>
    home.after(() =>
      home.notifyRenderer({ workspaceId: HOME.workspaceId, paths: [path], pathSetChanged }),
    );
  await changed(true);
  expect(screen.getByRole("button", route)).toBeTruthy();
  captured = true;
  await changed(false);
  expect(screen.queryByRole("button", route)).toBeNull();
});

it("opens Home map from inside a widget or with every canvas settled, only in local Main", async () => {
  const home = await openHome([card], undefined, undefined, LOCAL);
  const shortcut = () => press("M", { code: "KeyM", ctrlKey: true, shiftKey: true });
  const field = document
    .querySelector("[data-current-canvas] .cv-card")!
    .appendChild(document.createElement("input"));
  field.addEventListener("keydown", (event) => event.stopPropagation());
  act(() => field.focus());
  await shortcut();
  const map = () => screen.queryByRole("dialog", { name: "Home map" });
  expect(map()).toBeTruthy();
  field.remove();
  await press("Escape");
  for (const name of ["Fair", "Shop", "Notes"]) await settleCanvas(name);
  expect(shownCanvas()).toBeUndefined();
  await shortcut();
  expect(map()).toBeTruthy();
  await home.changeVersion("v1");
  await shortcut();
  expect(map()).toBeNull();
  await home.changeVersion("main");
  await home.showWorkspace(HOME);
  await shortcut();
  expect(map()).toBeNull();
  expect(screen.queryByRole("button", { name: "Home map" })).toBeNull();
});

it("keeps the expanded widget per tab until the person returns to the canvas", async () => {
  const other = { ...card, id: "00000000-0000-4000-8000-000000000002", reference: "b".repeat(43) };
  const home = await openHome([card, other]);
  const tab = (index: number) => document.querySelectorAll("[data-cv-tab]")[index]!;
  const expand = (id: string) =>
    fireEvent.doubleClick(
      document.querySelector(`[data-current-canvas] [data-cv-id="${id}"] .cv-grip`)!,
    );
  const expanded = () =>
    document.querySelector<HTMLElement>("[data-current-canvas] [data-cv-expanded]")?.dataset.cvId;

  fireEvent.click(tab(0));
  expand(card.id);
  expect(expanded()).toBe(card.id);
  fireEvent.click(tab(1));
  expect(expanded()).toBeUndefined();
  expand(other.id);
  await press("Digit1", { ctrlKey: true });
  expect(expanded()).toBe(card.id);
  fireEvent.click(tab(0));
  expect(expanded()).toBeUndefined();
  fireEvent.click(tab(1));
  expect(expanded()).toBe(other.id);
  await press("Digit1", { ctrlKey: true });
  expect(expanded()).toBeUndefined();

  // Someone relinked the other widget while its tab was away.
  await home.after(() => {
    const path = `${canvasFolder(tab(1).getAttribute("data-cv-tab")!)}/canvas.dohc.json`;
    const layout = JSON.parse(home.texts.get(path)!) as Layout;
    layout.cards[1]!.reference = "c".repeat(43);
    home.texts.set(path, JSON.stringify(layout));
    home.notifyRenderer({ workspaceId: HOME.workspaceId });
  });
  fireEvent.click(tab(1));
  expect(expanded()).toBeUndefined();

  // Returning to a now empty canvas should hand the keys to the paper.
  expand(card.id);
  fireEvent.click(tab(0));
  await home.after(() => {
    home.clearCanvases();
    home.notifyRenderer({ workspaceId: HOME.workspaceId });
  });
  fireEvent.click(tab(1));
  expect(document.activeElement).toBe(paper());
});

it("does not resurrect an old expansion after landing on a canvas by settling another", async () => {
  await openHome([card]);
  const tab = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const widget = () => document.querySelector(`[data-current-canvas] [data-cv-id="${card.id}"]`)!;
  tab("Fair");
  fireEvent.doubleClick(widget().querySelector(".cv-grip")!);
  expect(widget().hasAttribute("data-cv-expanded")).toBe(true);
  tab("Shop");
  await settleCanvas("Shop");
  expect(shownCanvas()).toBe("Fair");
  expect(widget().hasAttribute("data-cv-expanded")).toBe(false);
  tab("Notes");
  tab("Fair");
  expect(widget().hasAttribute("data-cv-expanded")).toBe(false);
});

it("resumes an expanded private thread only while it still belongs to that tab", async () => {
  const home = await openHome([card]);
  const link = { id: card.id, bounds: card.bounds, title: "Ideas" };
  home.named.listCanvasThreads = async () => [link];
  const tab = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }));
    await home.settle();
  };
  const widget = () =>
    document.querySelector(`[data-current-canvas] [data-cv-id="thread:${link.id}"]`);
  await tab("Fair");
  fireEvent.doubleClick(widget()!.querySelector(".cv-grip")!);
  expect(widget()!.hasAttribute("data-cv-expanded")).toBe(true);
  await tab("Shop");
  await tab("Fair");
  expect(widget()!.hasAttribute("data-cv-expanded")).toBe(true);
  home.known.set(reference, "Notes/late.md");
  await home.after(() => home.sync({ files: false }));
  fireEvent.click(screen.getByRole("button", { name: "Show connections" }));
  const connections = await screen.findByRole("dialog", { name: "Connections" });
  fireEvent.click(await within(connections).findByRole("button", { name: "Shop" }));
  await home.settle();
  expect(shownCanvas()).toBe("Shop");
  await tab("Back to Fair");
  expect(widget()!.hasAttribute("data-cv-expanded")).toBe(true);
  await tab("Shop");
  home.named.listCanvasThreads = async () => [];
  await tab("Fair");
  expect(widget()).toBeNull();
  expect(document.querySelector("[data-current-canvas] [data-cv-expanded]")).toBeNull();
});

it("forgets expanded widgets when changing homes, even with the same canvas and widget IDs", async () => {
  const home = await openHome([card]);
  const tab = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const widget = () => document.querySelector(`[data-current-canvas] [data-cv-id="${card.id}"]`)!;
  tab("Fair");
  fireEvent.doubleClick(widget().querySelector(".cv-grip")!);
  expect(widget().hasAttribute("data-cv-expanded")).toBe(true);
  tab("Shop");
  await home.showWorkspace({ ...HOME, workspaceId: "copy", rootPath: "/tmp/copy" });
  tab("Shop");
  tab("Fair");
  expect(widget().hasAttribute("data-cv-expanded")).toBe(false);
});

it("takes back a widget's move and removal with the Undo key, but not while a text field has focus", async () => {
  await openHome([card]);
  const canvas = document.querySelector<HTMLElement>("[data-current-canvas]")!;
  const widget = () => canvas.querySelector<HTMLElement>(`[data-cv-id="${card.id}"]`);
  const at = () => widget()?.style.transform;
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

it("shakes a widget whose move Undo can no longer take back", async () => {
  const home = await openHome([card]);
  const canvas = document.querySelector<HTMLElement>("[data-current-canvas]")!;
  const head = () => canvas.querySelector<HTMLElement>(`[data-cv-id="${card.id}"] .cv-head`);
  act(() => canvas.querySelector<HTMLElement>(`[data-cv-id="${card.id}"] .cv-grip`)!.focus());
  fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
  await home.settle();
  // An agent moves it on.
  await home.after(() => {
    const path = home.writes.at(-1)!.relativePath;
    const layout = JSON.parse(home.texts.get(path)!) as Layout;
    layout.cards[0]!.bounds.x += 400;
    home.texts.set(path, JSON.stringify(layout));
    home.notifyRenderer({ workspaceId: HOME.workspaceId });
  });
  const seen = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 1000, 800));
  const shaken = recordShakes();
  fireEvent.keyDown(document.activeElement!, { key: "z", code: "KeyZ", ctrlKey: true });
  await home.settle();
  expect(shaken).toEqual([head()]);
  seen.mockRestore();
});

it("keeps an app in use when Delete is pressed on it, and shakes it", async () => {
  const home = await openHome([card]);
  home.apps.set(reference, "garden");
  await home.after(() => home.sync({ files: false }));
  await waitFor(() => expect(home.appOpens).toEqual(["main"]));
  const seen = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 1000, 800));
  const widget = () =>
    document.querySelector<HTMLElement>(`[data-current-canvas] [data-cv-id="${card.id}"]`);
  act(() => widget()!.querySelector<HTMLElement>(".cv-grip")!.focus());
  const shaken = recordShakes();
  fireEvent.keyDown(document.activeElement!, { key: "a", code: "KeyA", ctrlKey: true });
  fireEvent.keyDown(document.activeElement!, { key: "Delete" });
  await home.settle();
  expect(shaken).toEqual([widget()!.querySelector(".cv-head")]);
  seen.mockRestore();
});

it("shakes a widget dropped on the tab of a canvas that can't take it", async () => {
  const room = { ...card, id: "00000000-0000-4000-8000-000000000003", reference: "room" };
  const home = await openHome([card, room]);
  const tab = document.querySelector("[data-cv-tab]:not([aria-current])")!;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => tab });
  const seen = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 1000, 800));
  // One is there already, and each canvas has its own Room.
  for (const { id } of [card, room]) {
    const widget = document.querySelector(`[data-current-canvas] [data-cv-id="${id}"]`)!;
    const shaken = recordShakes();
    const at = { button: 0, buttons: 1, pointerId: 1, clientX: 10, clientY: 10 };
    fireEvent.pointerDown(widget.querySelector(".cv-grip")!, at);
    fireEvent.pointerMove(widget, { ...at, clientX: 400, clientY: 300 });
    fireEvent.pointerUp(widget, { ...at, buttons: 0, clientX: 400, clientY: 300 });
    await home.settle();
    expect(shaken).toEqual([widget.querySelector(".cv-head")]);
  }
  seen.mockRestore();
  Reflect.deleteProperty(document, "elementFromPoint");
});

it("keeps the Undo key to the version its steps were made in", async () => {
  const home = await openHome([card], undefined, "Cheaper trip");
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
  const home = await openHome([card, other], undefined, "Cheaper trip");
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
  const undo = () => press("z", { code: "KeyZ", ctrlKey: true });
  await undo();
  await waitFor(() => expect(JSON.parse(last().text).cards).toEqual(moved));
  await press("y", { code: "KeyY", ctrlKey: true });
  await waitFor(() => expect(JSON.parse(last().text).cards).toEqual([]));
  await undo();
  await waitFor(() => expect(JSON.parse(last().text).cards).toEqual(moved));
  expect(home.writes.every(({ expectedVersionId }) => expectedVersionId === "v1")).toBe(true);
  await home.restart();
  const reopened = document.querySelector("[data-current-canvas]")!;
  expect(reopened.getAttribute("data-current-canvas")).toBe(canvas.dataset.currentCanvas);
  for (const { id } of moved) expect(reopened.querySelector(`[data-cv-id="${id}"]`)).toBeTruthy();
});

function allowCreation(home: Awaited<ReturnType<typeof openHome>>) {
  const folder = vi.fn().mockResolvedValue({});
  home.named.createWorkspaceFolder = folder;
  home.named.createWorkspaceFile = async ({
    relativePath,
    initialText,
  }: {
    relativePath: string;
    initialText: string;
  }) => {
    home.texts.set(relativePath, initialText);
    return { path: relativePath };
  };
  home.named.createChatChannel = async () => ({ channel: { id: "new-room" } });
  return folder;
}

async function startRound(home: Awaited<ReturnType<typeof openHome>>, name = "Next round…") {
  await home.after(() => home.sync({ files: false }));
  const fair = screen.getByRole("button", { name: "Fair" });
  fireEvent.click(fair);
  await home.settle();
  fireEvent.contextMenu(fair);
  fireEvent.click(await screen.findByRole("menuitem", { name, hidden: true }));
}

it("rechecks a rehearsal before copying and compares both live notes after a restart", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const home = await openHome([card], undefined, undefined, LOCAL);
  const write = home.named.createWorkspaceFile;
  const folder = allowCreation(home);
  home.named.createWorkspaceFile = write;
  home.named.retryEngineYDocSave = vi.fn();
  home.known.set(reference, "Menu.md");
  home.texts.set("Menu.md", "Soup for eight.");
  await startRound(home, "Rehearse changes…");
  await screen.findByRole("checkbox", { name: "Menu" });
  home.texts.set("Menu.md", "Soup for nine.");
  fireEvent.click(screen.getByRole("button", { name: "Create draft" }));
  await screen.findByText(/The source changed/);
  expect(folder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  const dialog = within(screen.getByRole("dialog", { name: "Rehearse changes" }));
  fireEvent.click(await dialog.findByText(/Preview note/));
  await dialog.findByText("Soup for nine.");
  fireEvent.change(screen.getByRole("textbox", { name: "Draft name" }), {
    target: { value: "Half the guests" },
  });
  home.held.reference = "d".repeat(43);
  home.held.loseRoomReply = true;
  fireEvent.click(screen.getByRole("button", { name: "Create draft" }));
  await screen.findAllByRole("button", { name: "Resume creating Half the guests" });
  const path = home.known.get(home.held.reference)!;
  expect(path).not.toBe("Menu.md");
  expect(home.texts.get(path)).toBe("Soup for nine.");
  const key = Object.keys(localStorage).find((key) => key.includes(":rehearsal:"))!;
  expect(localStorage.getItem(key)).toContain(home.held.reference);
  expect(localStorage.getItem(key)).not.toMatch(/Soup|Menu/);
  home.texts.set(path, "Stew for four.");
  expect(home.texts.get("Menu.md")).toBe("Soup for nine.");
  home.texts.set("Menu.md", "Soup for ten.");
  await home.restart();
  fireEvent.click(await screen.findByRole("button", { name: "Half the guests" }));
  const badge = within(await screen.findByRole("group", { name: "Rehearsal" }));
  fireEvent.click(badge.getByRole("button", { name: "Compare" }));
  await screen.findByText("Both changed");
  const review = within(screen.getByRole("dialog", { name: "Compare rehearsal" }));
  expect(review.getByRole("button", { name: "Copy draft passage" })).toBeTruthy();
  fireEvent.click(review.getByRole("button", { name: "Go to original" }));
  await home.settle();
  expect(document.querySelector("[data-cv-tab][aria-current]")?.textContent).toBe("Fair");
});

it("blocks a partial lookup and asks again when a missing widget returns", async () => {
  const stock = { ...card, id: crypto.randomUUID(), reference: "s".repeat(43) };
  const extra = { ...card, id: crypto.randomUUID(), reference: "t".repeat(43) };
  const home = await openHome([card, stock, extra], undefined, undefined, LOCAL);
  const folder = allowCreation(home);
  home.known.set(reference, "Prep.pdf").set(stock.reference, "Prices.xlsx");
  home.failing.add(stock.reference);
  await startRound(home);
  await screen.findByText(/Couldn’t check every widget/);
  const create = screen.getByRole("button", { name: "Create canvas" }) as HTMLButtonElement;
  expect(create.disabled).toBe(true);
  home.failing.clear();
  fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
  await screen.findByText(/1 unavailable or unsupported widget/);
  const prices = screen.getByRole("combobox", { name: /Prices.xlsx/ });
  const prep = screen.getByRole("combobox", { name: /Prep.pdf/ });
  for (const select of [prep, prices]) fireEvent.change(select, { target: { value: "omit" } });
  expect(create.disabled).toBe(true);
  fireEvent.change(prices, { target: { value: "linked" } });
  home.known.set(extra.reference, "Back.pdf");
  fireEvent.click(create);
  await screen.findByText(/The source changed/);
  expect(folder).not.toHaveBeenCalled();
});

it.each(["source", "position"])(
  "never reuses last attempt’s approval after a %s change during a retry",
  async (change) => {
    const home = await openHome([card], undefined, undefined, LOCAL);
    const folder = allowCreation(home).mockRejectedValueOnce(Error("interrupted"));
    home.known.set(reference, "Prep.pdf").set("b".repeat(43), "Other.pdf");
    await startRound(home);
    await screen.findByRole("combobox", { name: /Prep.pdf/ });
    const create = screen.getByRole("button", { name: "Create canvas" });
    fireEvent.click(create);
    await screen.findByText(/Couldn’t start the canvas/);
    let release = () => {};
    home.held.lookup = new Promise((resolve) => (release = resolve));
    fireEvent.click(create);
    await home.after(() => {
      const path = home.folders[0] + "/canvas.dohc.json";
      const layout = JSON.parse(home.texts.get(path)!) as Layout;
      if (change === "source") layout.cards[0]!.reference = "b".repeat(43);
      else layout.cards[0]!.bounds.x += 40;
      home.texts.set(path, JSON.stringify(layout));
      home.notifyRenderer({ workspaceId: HOME.workspaceId });
    });
    await home.after(release);
    expect(folder).toHaveBeenCalledOnce();
    expect(
      screen.getByRole("combobox", { name: change === "source" ? /Other.pdf/ : /Prep.pdf/ }),
    ).toBeTruthy();
    expect(screen.getByText(/The source changed/)).toBeTruthy();
  },
);

it("recovers the finished part of a round after restarting between note writes", async () => {
  const second = { ...card, id: crypto.randomUUID(), reference: "b".repeat(43) };
  const guide = { ...card, id: crypto.randomUUID(), reference: "c".repeat(43) };
  const home = await openHome([card, second, guide], undefined, undefined, LOCAL);
  const folder = allowCreation(home);
  home.known
    .set(reference, "Prep.md")
    .set(second.reference, "Packing.md")
    .set(guide.reference, "Guide.pdf");
  home.texts.set("Prep.md", "# Market\n\n- [ ] Fold bags\n");
  home.texts.set("Packing.md", "# Supplies\n\n- [ ] Count cups\n");
  home.named.retryEngineYDocSave = vi.fn();
  home.held.reference = "d".repeat(43);
  const write = vi.fn(
    async ({ relativePath, initialText }: { relativePath: string; initialText: string }) => {
      if (relativePath.endsWith("/Packing.md")) throw Error("stopped");
      if (home.texts.has(relativePath)) throw Error("exists");
      home.texts.set(relativePath, initialText);
    },
  );
  home.named.createWorkspaceFile = write;
  await startRound(home);
  await screen.findByLabelText(/New note preview for Packing/);
  fireEvent.change(screen.getByRole("textbox", { name: "Canvas name" }), {
    target: { value: "Saturday" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create canvas" }));
  await home.settle();
  expect(write).toHaveBeenCalledTimes(3);
  const pending = localStorage.getItem("dohc:canvas:home:pending");
  expect(pending).toBeTruthy();
  expect(pending).not.toMatch(/Fold bags|Count cups/);
  const path = folder.mock.calls[0]![0].relativePath as string;
  folder.mockRejectedValueOnce(Error("occupied"));
  home.named.listWorkspaceFiles = async () => ({
    files: [...home.texts.keys()].map((path) => ({ path, kind: "file" })),
    folders: [path],
    visibility: { status: "ready", rules: [] },
  });
  await home.restart();
  fireEvent.click(
    (await screen.findAllByRole("button", { name: /Recover partial canvas.*Saturday/ }))[0]!,
  );
  await home.settle();
  const plan = JSON.parse(home.texts.get(path + "/canvas.dohc.json")!) as Layout;
  expect(plan.roomId).toBe("new-room");
  expect(plan.cards.map((c) => c.reference)).toEqual([home.held.reference, guide.reference]);
  expect(write).toHaveBeenCalledTimes(3);
  expect(home.texts.get(path + "/Prep.md")).toContain("Fold bags");
  expect(localStorage.getItem("dohc:canvas:home:pending")).toBeNull();
});

it("previews once per source and resumes a round with fresh note identities and a paused app", async () => {
  const other = (letter: string, x: number) => ({
    ...card,
    id: crypto.randomUUID(),
    reference: letter.repeat(43),
    bounds: { ...card.bounds, x },
  });
  const second = { ...other("a", 430), sticky: true as const };
  const app = other("b", 860);
  const omit = other("c", 1290);
  const home = await openHome([card, second, app, omit], undefined, undefined, LOCAL);
  const folder = allowCreation(home);
  const path = home.folders[0] + "/Prep.md";
  const before = "# Market\n\n- [x] Roast nuts\n- [ ] Fold bags\n";
  home.texts.set(path, before);
  home.known.set(reference, path).set(omit.reference, "Order.pdf");
  home.apps.set(app.reference, "garden");
  home.named.retryEngineYDocSave = vi.fn();
  const write = vi.fn(
    async ({ relativePath, initialText }: { relativePath: string; initialText: string }) => {
      if (home.texts.has(relativePath)) throw Error("occupied");
      home.texts.set(relativePath, initialText);
      return { path: relativePath };
    },
  );
  home.named.createWorkspaceFile = write;
  await startRound(home);
  const preview = (await screen.findByLabelText(/New note preview for Prep/)).textContent;
  expect(preview).toContain("Fold bags");
  expect(preview).not.toContain("Roast nuts");
  expect(screen.getByRole("combobox", { name: /Prep/ })).toBeTruthy();
  expect(folder).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("combobox", { name: /Order.pdf/ }), {
    target: { value: "omit" },
  });
  const name = screen.getByRole("textbox", { name: "Canvas name" });
  fireEvent.change(name, { target: { value: "Saturday" } });
  const fresh = "d".repeat(43);
  home.held.reference = fresh;
  home.held.loseRoomReply = true;
  fireEvent.click(screen.getByRole("button", { name: "Create canvas" }));
  await screen.findAllByRole("button", { name: "Resume creating Saturday" });
  const saved = localStorage.getItem("dohc:canvas:home:pending")!;
  expect(saved).not.toContain("Fold bags");
  const plan = JSON.parse(saved) as Layout;
  expect(plan.cards.map((c) => c.reference)).toEqual([fresh, fresh, app.reference]);
  expect(plan.cards[1]).toMatchObject({ bounds: second.bounds, sticky: true });
  expect(new Set([...plan.cards, card, second, app].map((c) => c.id)).size).toBe(6);
  expect(write).toHaveBeenCalledWith({
    workspaceId: "home",
    expectedVersionId: "main",
    relativePath: canvasFolder(plan.id) + "/Prep.md",
    initialText: preview,
    exclusive: true,
  });
  expect(home.texts.get(path)).toBe(before);
  await home.restart();
  expect(localStorage.getItem("dohc:canvas:home:pending")).toBeNull();
  expect(write).toHaveBeenCalledTimes(2); // One note and one marker, even after recovery.
  fireEvent.click(screen.getByRole("button", { name: "Saturday" }));
  await home.settle();
  expect(screen.getByText("App paused")).toBeTruthy();
});

it("refuses a stale checklist and rechecks the Room even after switching to a blank note", async () => {
  const home = await openHome([card], undefined, undefined, LOCAL);
  const folder = allowCreation(home);
  home.known.set(reference, "Prep.md");
  home.texts.set("Prep.md", "# Prep\n\n- [ ] Wrap bread\n");
  home.named.retryEngineYDocSave = vi.fn();
  await startRound(home);
  const prep = await screen.findByRole("combobox", { name: /Prep/ });
  home.texts.set("Prep.md", "# Prep\n\n- [x] Wrap bread\n");
  fireEvent.click(screen.getByRole("button", { name: "Create canvas" }));
  await screen.findByText(/The source changed/);
  expect(folder).not.toHaveBeenCalled();
  fireEvent.change(prep, {
    target: { value: "blank" },
  });
  home.held.shared = "room-0";
  fireEvent.click(screen.getByRole("button", { name: "Create canvas" }));
  await screen.findByText(/needs a private local canvas/);
  expect(folder).not.toHaveBeenCalled();
  expect(localStorage.getItem("dohc:canvas:home:pending")).toBeNull();
});

it("brings selected work into a connected home's private Room even when Room is off the canvas", async () => {
  const home = await openHome([card]);
  home.known.set(reference, "Decision.md");
  await home.after(() => home.sync({ files: false }));
  const stage = screen.getByRole("region", { name: "Canvas" });
  fireEvent.keyDown(stage.querySelector(".cv-grip")!, { key: "Enter", shiftKey: true });
  fireEvent.click(screen.getByRole("button", { name: "Ask in Room" }));
  await home.settle();
  const composer = screen.getByTestId("chats-lane-composer");
  expect(document.activeElement).toBe(composer);
  expect(screen.getByRole("button", { name: "Open Decision.md" })).toBeTruthy();
  expect(stage.querySelector("[data-cv-selected]")).toBeNull();
});

it("starts a private canvas with only the selected originals and saved address, without launching", async () => {
  const note = { ...card, sticky: true as const, z: 12 };
  const app = {
    ...card,
    id: crypto.randomUUID(),
    reference: "b".repeat(43),
    bounds: { ...card.bounds, x: -480 },
  };
  const page = {
    ...card,
    id: crypto.randomUUID(),
    reference: "browser",
    browser: {
      url: "https://hotel.example/book?day=2&token=secret#private",
      title: "Private title",
      profile: "incognito",
    },
    bounds: { ...card.bounds, y: 400 },
  };
  const room = {
    ...card,
    id: crypto.randomUUID(),
    reference: "room",
    bounds: { ...card.bounds, x: 480 },
  };
  const other = { ...card, id: crypto.randomUUID(), reference: "c".repeat(43) };
  const home = await openHome([note, app, page, room, other]);
  const folder = allowCreation(home);
  const browser = vi.fn();
  home.named.browserView = browser;
  home.known.set(note.reference, "Decision.md").set(other.reference, "Draft.md");
  home.apps.set(app.reference, "garden");
  await home.after(() => home.sync({ files: false }));
  await waitFor(() => expect(home.appOpens).toEqual(["main"]));
  const source = document.querySelector<HTMLElement>("[data-current-canvas]")!;
  const original = canvasFolder(source.dataset.currentCanvas!) + "/canvas.dohc.json";
  const before = home.texts.get(original);
  for (const { id } of [note, app, page, room])
    fireEvent.keyDown(source.querySelector(`[data-cv-id="${id}"] .cv-grip`)!, {
      key: "Enter",
      shiftKey: true,
    });
  fireEvent.click(screen.getByRole("button", { name: "New private canvas" }));
  await home.settle();
  expect(folder).toHaveBeenCalledOnce();
  expect(shownCanvas()).toBe("Canvas");
  expect(home.texts.get(original)).toBe(before);
  expect(home.writes).toHaveLength(1);
  const made = JSON.parse(home.writes[0]!.text) as Layout;
  expect(made.roomId).toBe("new-room");
  expect(
    made.cards.map(({ id, ...rest }) => {
      expect([note, app, page, room].map((c) => c.id)).not.toContain(id);
      return rest;
    }),
  ).toEqual(
    [
      note,
      app,
      { ...page, browser: { url: "https://hotel.example/book?day=2", profile: "incognito" } },
      room,
    ].map(({ id: _id, ...rest }) => rest),
  );
  expect(home.appOpens).toEqual(["main"]);
  expect(browser).not.toHaveBeenCalled();
  expect(screen.getByText("App paused")).toBeTruthy();
  expect(screen.getByRole("article", { name: "Decision" })).toBeTruthy();
});

it("resumes the selected work after interruption and leaves the user's next canvas in front", async () => {
  const home = await openHome([card]);
  const folder = allowCreation(home);
  folder.mockRejectedValueOnce(new Error("interrupted"));
  home.known.set(reference, "Decision.md");
  await home.after(() => home.sync({ files: false }));
  const stage = screen.getByRole("region", { name: "Canvas" });
  fireEvent.keyDown(stage, { key: "a", ctrlKey: true });
  fireEvent.keyDown(stage, { key: "Enter", ctrlKey: true });
  await home.settle();
  expect(stage.querySelector("[data-cv-selected]")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New private canvas" })).toBeNull();
  const pending = JSON.parse(localStorage.getItem("dohc:canvas:home:pending")!) as Layout;
  expect(pending.cards).toMatchObject([{ reference }]);
  const held = Promise.withResolvers<void>();
  home.held.write = held.promise;
  fireEvent.click(screen.getAllByRole("button", { name: "Resume creating Canvas" })[0]!);
  await home.settle();
  const next = document.querySelector<HTMLElement>("[data-cv-tab]:not([aria-current])")!;
  fireEvent.pointerDown(next, { button: 0 });
  fireEvent.click(next);
  const title = shownCanvas();
  expect(title).toBe(next.textContent);
  held.resolve();
  await home.settle();
  expect(JSON.parse(home.writes.at(-1)!.text)).toMatchObject({
    id: pending.id,
    cards: pending.cards,
  });
  expect(shownCanvas()).toBe(title);
  expect(localStorage.getItem("dohc:canvas:home:pending")).toBeNull();
});

it.each(["before creating the folder", "after saving the Room"])(
  "resumes a duplicate with its background and style after a restart when interrupted %s",
  async (when) => {
    const home = await openHome();
    const source = home.ids[0]!;
    const picture = canvasFolder(source) + "/canvas.background.svg";
    home.texts.set(picture, "<svg/>");
    await home.after(() =>
      home.notifyRenderer({ workspaceId: "home", paths: [picture], pathSetChanged: true }),
    );
    const menu = async (name: string) => {
      fireEvent.contextMenu(screen.getByRole("button", { name: "Fair" }));
      fireEvent.click(await screen.findByRole("menuitem", { name, hidden: true }));
    };
    await menu("Canvas style");
    fireEvent.click(await screen.findByRole("button", { name: "Dusk", hidden: true }));
    const saved = when === "after saving the Room";
    const createFolder = allowCreation(home);
    if (!saved) createFolder.mockRejectedValueOnce(new Error("interrupted"));
    const copy = vi.fn().mockResolvedValue({});
    home.named.writeWorkspaceAsset = copy;
    home.held.loseRoomReply = saved;
    await menu("Duplicate layout");
    const resume = { name: "Resume creating Fair copy" };
    await screen.findAllByRole("button", resume);
    await home.restart();
    if (!saved) fireEvent.click((await screen.findAllByRole("button", resume))[0]!);
    await home.settle();
    const layout = JSON.parse(home.writes.at(-1)!.text) as Layout;
    expect(layout.title).toBe("Fair copy");
    expect(JSON.stringify(layout)).not.toContain(source);
    expect(copy).toHaveBeenCalledWith({
      workspaceId: "home",
      relativePath: canvasFolder(layout.id) + "/canvas.background.svg",
      copyOf: picture,
    });
    const prefs = JSON.parse(localStorage.getItem("dohc:canvas:home")!);
    expect(prefs.styles[layout.id]).toBe("Dusk");
    expect(prefs.plain).toContain(layout.id);
    await home.restart();
    expect(copy).toHaveBeenCalledOnce();
    expect(screen.queryAllByRole("button", resume)).toHaveLength(0);
    expect(createFolder).toHaveBeenCalledTimes(saved ? 1 : 2);
  },
);

it.each(["before", "during"])(
  "keeps a pending canvas after switching to Main %s retry",
  async (when) => {
    const plan = newCanvas("Copy of Fair");
    const key = "dohc:canvas:home:pending:v1";
    localStorage.setItem(key, JSON.stringify(plan));
    const home = await openHome([], undefined, "Cheaper trip");
    const folder = canvasFolder(plan.id);
    const path = folder + "/canvas.dohc.json";
    home.texts.set(path, JSON.stringify(plan));
    allowCreation(home).mockRejectedValue(Error("occupied"));
    // The old desk can still handle the reply while the replacement loads.
    const reload = Promise.withResolvers<void>();
    home.named.openWorkspace = async () => {
      await reload.promise;
      return { workspace: HOME };
    };
    const walk = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const list = vi.fn(async () => {
      await walk.promise;
      const files = home.open.version === "main" ? [] : [{ path, kind: "file" }];
      await reply.promise;
      return { files, folders: [folder], visibility: { status: "ready", rules: [] } };
    });
    home.named.listWorkspaceFiles = list;
    const resume = () =>
      screen.getAllByRole("button", { name: "Resume creating Copy of Fair" })[0]!;
    if (when === "before") await home.changeVersion("main");
    fireEvent.click(resume());
    await home.settle();
    expect(list).toHaveBeenCalledWith({ workspaceId: "home" });
    if (when === "during") await home.changeVersion("main");
    walk.resolve();
    await home.settle();
    // The engine can already report v1 before the window gets the second round's end.
    if (when === "before") home.open.version = "v1";
    else await home.changeVersion("v1");
    reply.resolve();
    await home.settle();
    expect(localStorage.getItem(key)).toBe(JSON.stringify(plan));
    expect(home.writes).toHaveLength(0);

    if (when === "before") await home.changeVersion("v1");
    reload.resolve();
    await home.settle();
    fireEvent.click(resume());
    await home.settle();
    expect(home.writes).toContainEqual(
      expect.objectContaining({ relativePath: path, expectedVersionId: "v1" }),
    );
    expect(localStorage.getItem(key)).toBeNull();
  },
);

it("still refuses an occupied canvas folder when another workspace changes", async () => {
  const plan = newCanvas("Copy of Fair");
  const key = "dohc:canvas:home:pending:v1";
  localStorage.setItem(key, JSON.stringify(plan));
  const home = await openHome([], undefined, "Cheaper trip");
  allowCreation(home).mockRejectedValue(Error("occupied"));
  home.named.listWorkspaceFiles = async () => {
    advanceReopenKey("other");
    return {
      files: [],
      folders: [canvasFolder(plan.id)],
      visibility: { status: "ready", rules: [] },
    };
  };
  fireEvent.click(screen.getAllByRole("button", { name: "Resume creating Copy of Fair" })[0]!);
  await home.settle();
  expect(localStorage.getItem(key)).toBeNull();
  expect(home.writes).toHaveLength(0);
  expect(home.texts.has(canvasFolder(plan.id) + "/canvas.dohc.json")).toBe(false);
});

it("offers a canvas whose creation was interrupted only in the version it was started in", async () => {
  const plan = JSON.stringify(newCanvas("Copy of Fair"));
  localStorage.setItem("dohc:canvas:home:pending:v1", plan);
  const home = await openHome([], undefined, "Cheaper trip");
  const resume = () => screen.queryAllByRole("button", { name: "Resume creating Copy of Fair" });
  expect(resume().length).toBeGreaterThan(0);
  await home.changeVersion("main");
  expect(resume()).toEqual([]);
  expect(localStorage.getItem("dohc:canvas:home:pending:v1")).toBe(plan);
});

const tabs = () => [...document.querySelectorAll("[data-cv-tab]")].map((tab) => tab.textContent);
const shownCanvas = () =>
  document.querySelector("[data-current-canvas]")?.getAttribute("aria-label");
const settledSign = () => screen.queryByRole("status", { name: "Settled canvas" });
const paper = () => document.querySelector("[data-current-canvas] .cv-stage");

it("keeps the first words typed straight after clicking a blank canvas tab", async () => {
  const home = await openHome([], undefined, undefined, LOCAL);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const next = document.querySelector<HTMLElement>("[data-cv-tab]:not([aria-current])")!;
  const threads = Promise.withResolvers<[]>();
  home.named.listCanvasThreads = () => threads.promise;
  let place!: () => void;
  home.held.place = new Promise((resolve) => (place = resolve));
  const { editor } = (opened.page = page(""));
  await user.click(next);
  expect(document.activeElement).toBe(paper());
  fireEvent.keyDown(paper()!, { key: "a", isComposing: true });
  fireEvent.keyDown(paper()!, { key: "k", keyCode: 229 });
  fireEvent.keyDown(paper()!, { key: "r", repeat: true });
  await user.keyboard("zerx{Backspace}o ");
  const notes = () => [...home.texts.keys()].filter((path) => path.endsWith(".md"));
  expect(notes()).toEqual([]);
  await act(async () => threads.resolve([]));
  expect(notes()).toHaveLength(1);
  await user.keyboard("minutes");
  place();
  await home.settle();
  expect(editor.insertTypedText.mock.calls).toEqual([["zero minutes", 12, "end"]]);
  expect(notes()).toEqual([canvasFolder(next.dataset.cvTab!) + "/Untitled.md"]);
});

it("keeps the first words on return only if the last expanded thread was unlinked", async () => {
  const home = await openHome([], undefined, undefined, LOCAL);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const tab = (name: string) => user.click(screen.getByRole("button", { name }));
  const link = { id: card.id, bounds: card.bounds, title: "Ideas" };
  let fair = Promise.resolve([link]);
  home.named.listCanvasThreads = ({ canvasId }: { canvasId: string }) =>
    canvasId === home.ids[0] ? fair : Promise.resolve([]);
  const thread = () => document.querySelector('[data-current-canvas] [data-cv-id^="thread:"]');
  const notes = () => [...home.texts.keys()].filter((path) => path.endsWith(".md"));

  await tab("Shop");
  await tab("Fair");
  await home.settle();
  fireEvent.doubleClick(thread()!.querySelector(".cv-grip")!);
  expect(thread()!.hasAttribute("data-cv-expanded")).toBe(true);
  const returnWhileLoading = async () => {
    await tab("Shop");
    const read = Promise.withResolvers<(typeof link)[]>();
    fair = read.promise;
    await tab("Fair");
    expect(document.activeElement).toBe(paper());
    expect(notes()).toEqual([]);
    return read;
  };

  const kept = await returnWhileLoading();
  await user.keyboard("wait");
  expect(notes()).toEqual([]);
  await home.after(() => kept.resolve([link]));
  expect(thread()!.hasAttribute("data-cv-expanded")).toBe(true);
  expect(notes()).toEqual([]);

  const pasting = await returnWhileLoading();
  await user.paste("for the private thread");
  await home.settle();
  expect(notes()).toEqual([]);
  await home.after(() => pasting.resolve([link]));
  expect(thread()!.hasAttribute("data-cv-expanded")).toBe(true);
  expect(notes()).toEqual([]);

  const { editor } = (opened.page = page(""));
  const unlinked = await returnWhileLoading();
  await user.keyboard("see you at six");
  expect(notes()).toEqual([]);
  await home.after(() => unlinked.resolve([]));
  expect(thread()).toBeNull();
  expect(notes()).toEqual([home.folders[0] + "/Untitled.md"]);
  expect(editor.insertTypedText.mock.calls).toEqual([["see you at six", 14, "end"]]);
});

it("drops pending words even if the old read finishes after switching back", async () => {
  const home = await openHome([], undefined, undefined, LOCAL);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const first = Promise.withResolvers<[]>();
  const back = Promise.withResolvers<[]>();
  home.named.listCanvasThreads = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(back.promise);
  const create = vi.fn();
  home.named.createWorkspaceFile = create;
  await user.click(screen.getByRole("button", { name: "Fair" }));
  await user.keyboard("first visit");
  await press("Digit1", { ctrlKey: true });
  expect(shownCanvas()).not.toBe("Fair");
  await user.click(screen.getByRole("button", { name: "Fair" }));
  await home.after(() => first.resolve([]));
  expect(create).not.toHaveBeenCalled();
  await home.after(() => back.resolve([]));
  expect(create).not.toHaveBeenCalled();
});

it("never starts a note if private threads arrive, fail to load, or typing is paused", async () => {
  const home = await openHome([], undefined, undefined, LOCAL);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const create = vi.fn();
  home.named.createWorkspaceFile = create;
  const switchAndType = async (name: string) => {
    const threads = Promise.withResolvers<unknown[]>();
    home.named.listCanvasThreads = () => threads.promise;
    await user.click(screen.getByRole("button", { name }));
    await user.keyboard("busy");
    return threads;
  };
  const found = await switchAndType("Shop");
  await home.after(() => found.resolve([{ id: card.id, bounds: card.bounds, title: "Ideas" }]));
  expect(document.querySelector('[data-current-canvas] [data-cv-id^="thread:"]')).toBeTruthy();
  const failed = await switchAndType("Fair");
  await home.after(() => failed.reject(Error("Unavailable")));
  expect(screen.getByText("Retry loading private threads")).toBeTruthy();
  home.named.listCanvasThreads = async () => [];
  fireEvent.click(screen.getByText("Retry loading private threads"));
  await home.settle();
  const left = await switchAndType("Shop");
  await user.tab();
  const target = document.activeElement;
  expect(target).not.toBe(paper());
  await home.after(() => left.resolve([]));
  expect(document.activeElement).toBe(target);
  const hidden = await switchAndType("Fair");
  const visibility = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    await home.after(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      hidden.resolve([]);
    });
    await user.keyboard("hidden");
  } finally {
    visibility.mockRestore();
  }
  const paused = await switchAndType("Notes");
  await home.showWorkspace({ ...HOME, sync: "paused" });
  await home.after(() => paused.resolve([]));
  await user.keyboard("still paused");
  expect(create).not.toHaveBeenCalled();
  expect(setAside()).toEqual([]);
});

it("wraps on canvas rows without a filter and opens Settled ready to type", async () => {
  await openHome([], undefined, undefined, LOCAL);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await settleCanvas("Fair");
  await user.click(screen.getByRole("button", { name: "All canvases" }));
  const list = within(screen.getByRole("group", { name: "All canvases" }));
  expect(list.queryByRole("searchbox")).toBeNull();
  await user.keyboard("{ArrowDown}{ArrowUp}");
  expect(document.activeElement).toBe(list.getByRole("button", { name: tabs().at(-1)! }));
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(list.getByRole("button", { name: tabs()[0]! }));
  await user.click(list.getByRole("button", { name: /^Settled/ }));
  await user.keyboard("{ArrowDown}{Enter}");
  expect(shownCanvas()).toBe("Fair");
  expect(settledSign()).not.toBeNull();
  expect(document.activeElement).toBe(paper());
});

it("hands focus from Search and Workspace menu to the blank canvas they open", async () => {
  const home = await openHome([], undefined, undefined, LOCAL);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.click(screen.getByRole("button", { name: "Search" }));
  await user.type(await screen.findByRole("textbox"), "Fair");
  await user.click(within(screen.getByRole("dialog")).getByText("Fair"));
  expect(shownCanvas()).toBe("Fair");
  expect(document.activeElement).toBe(paper());

  // Opening a new canvas from an expanded thread must give the new paper its own keys.
  home.named.listCanvasThreads = async () => [{ id: card.id, bounds: card.bounds, title: "Ideas" }];
  await user.click(screen.getByRole("button", { name: "Shop" }));
  await home.settle();
  const thread = document.querySelector('[data-current-canvas] [data-cv-id^="thread:"]')!;
  fireEvent.doubleClick(thread.querySelector(".cv-grip")!);
  expect(thread.hasAttribute("data-cv-expanded")).toBe(true);

  allowCreation(home);
  const threads = Promise.withResolvers<[]>();
  home.named.listCanvasThreads = () => threads.promise;
  await user.click(screen.getByRole("button", { name: "Workspace menu" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "New canvas", hidden: true }));
  await home.settle();
  expect(tabs()).toHaveLength(4);
  expect(shownCanvas()).toBe("Canvas");
  expect(document.activeElement).toBe(paper());
  const canvas = document.querySelector<HTMLElement>("[data-cv-tab][aria-current]")!;
  const { editor } = (opened.page = page(""));
  await user.keyboard("new paper");
  const notes = () => [...home.texts.keys()].filter((path) => path.endsWith(".md"));
  expect(notes()).toEqual([]);
  await home.after(() => threads.resolve([]));
  expect(notes()).toEqual([canvasFolder(canvas.dataset.cvTab!) + "/Untitled.md"]);
  expect(editor.insertTypedText.mock.calls).toEqual([["new paper", 9, "end"]]);
});

it("accepts a link on a synced canvas and asks before pasting into a shared Room", async () => {
  const home = await openHome();
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const create = vi.fn();
  home.named.createWorkspaceFile = create;
  await user.click(screen.getByRole("button", { name: "Fair" }));
  expect(document.activeElement).toBe(paper());
  await user.keyboard("hello");
  await user.paste("https://example.com");
  expect(await screen.findByDisplayValue("https://example.com")).toBeTruthy();
  await user.keyboard("{Escape}");

  home.held.shared = "room-1";
  await home.showWorkspace(LOCAL);
  await home.restart();
  await user.click(screen.getByRole("button", { name: "Shop" }));
  expect(document.activeElement).toBe(paper());
  await user.keyboard("private");
  await user.paste("my draft");
  expect(await screen.findByRole("dialog", { name: "Paste into Shop?" })).toBeTruthy();
  expect(create).not.toHaveBeenCalled();
});

it("opens a filtered canvas by keyboard without renumbering the tabs or visiting Pin", async () => {
  const titles = Array.from({ length: 12 }, (_, i) => "Studio " + String(i + 1).padStart(2, "0"));
  const home = await openHome([], undefined, undefined, LOCAL, titles);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const target = tabs()[7]!;
  const picker = screen.getByRole("button", { name: "All canvases" });
  await user.click(picker);
  const list = within(screen.getByRole("group", { name: "All canvases" }));
  const filter = list.getByRole("searchbox");
  const last = list.getByRole("button", { name: tabs()[11] });
  expect(last.getAttribute("aria-keyshortcuts")).toBeNull();
  await user.keyboard("{ArrowUp}");
  expect(document.activeElement).toBe(last);
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(filter);
  await user.keyboard("{ArrowDown}{ArrowDown}");
  expect(document.activeElement).toBe(list.getByRole("button", { name: tabs()[1] }));
  await user.keyboard("{ArrowUp}{ArrowUp}");
  expect(document.activeElement).toBe(filter);
  await user.keyboard("missing{Enter}");
  expect(list.getByRole("status").textContent).toContain("No matching canvases");
  await user.clear(filter);
  await user.keyboard(target);
  expect(list.getByRole("button", { name: target }).textContent).toContain("Ctrl+8");
  fireEvent.keyDown(filter, { key: "Enter", isComposing: true });
  expect(document.activeElement).toBe(filter);
  await user.keyboard("{Enter}");
  await home.settle();
  expect(shownCanvas()).toBe(target);
  expect(document.activeElement).toBe(document.querySelector("[data-current-canvas] .cv-stage"));
  expect(tabs()[7]).toBe(target);

  // The shortcut on the current row also closes the picker and lands on the canvas.
  await user.click(picker);
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "8", code: "Digit8", ctrlKey: true });
  expect(screen.queryByRole("group", { name: "All canvases" })).toBeNull();
  expect(document.activeElement).toBe(document.querySelector("[data-current-canvas] .cv-stage"));
});

async function settleCanvas(title: string) {
  fireEvent.contextMenu(screen.getByRole("button", { name: title }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Settle canvas", hidden: true }));
}
async function openSettled(title: string) {
  fireEvent.click(screen.getByRole("button", { name: "All canvases" }));
  fireEvent.click(screen.getByRole("button", { name: /^Settled \d/ }));
  fireEvent.click(screen.getByRole("button", { name: title }));
  await waitFor(() => expect(shownCanvas()).toBe(title));
}

it("shows a settled canvas without bringing it back, until the person reopens it", async () => {
  const home = await openHome([card]);
  await settleCanvas("Fair");
  expect(tabs()).not.toContain("Fair");
  expect(settledSign()).toBeNull();

  await openSettled("Fair");
  expect(settledSign()?.textContent).toContain("Settled: Fair");
  expect(tabs()).not.toContain("Fair");

  // An edit saves and leaves it settled.
  const widget = document.querySelector<HTMLElement>(
    `[data-current-canvas] [data-cv-id="${card.id}"]`,
  )!;
  act(() => widget.querySelector<HTMLElement>(".cv-grip")!.focus());
  fireEvent.keyDown(document.activeElement!, { key: "ArrowRight", code: "ArrowRight" });
  await home.settle();
  expect(home.writes.map((write) => write.relativePath)).toEqual([
    `${home.folders[0]}/canvas.dohc.json`,
  ]);
  expect(settledSign()).not.toBeNull();

  await home.restart();
  expect(shownCanvas()).toBe("Fair");
  expect(settledSign()).not.toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Shop" }));
  await waitFor(() => expect(shownCanvas()).toBe("Shop"));
  expect(settledSign()).toBeNull();
  expect(tabs()).not.toContain("Fair");

  await openSettled("Fair");
  fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  expect(shownCanvas()).toBe("Fair");
  expect(settledSign()).toBeNull();
  expect(tabs()).toContain("Fair");
  // The keyboard goes on from the tab, not from a button that is gone.
  expect(document.activeElement?.textContent).toBe("Fair");
});

it("leaves a canvas settled when a Notice about its Room opens it", async () => {
  const home = await openHome([{ ...card, reference: "room" }]);
  await settleCanvas("Fair");
  await home.follow({ to: "chat-channel", channel: "room-0" });
  expect(shownCanvas()).toBe("Fair");
  expect(settledSign()).not.toBeNull();
  expect(tabs()).not.toContain("Fair");
});

it("keeps a settled canvas settled when its deletion is undone", async () => {
  const home = await openHome();
  await settleCanvas("Fair");
  fireEvent.click(screen.getByRole("button", { name: "All canvases" }));
  fireEvent.click(screen.getByRole("button", { name: /^Settled \d/ }));
  fireEvent.click(screen.getByRole("button", { name: "Delete Fair" }));
  const said = await screen.findByText("Moved “Fair” to Deleted.");
  const notice = said.closest<HTMLElement>('[data-testid="workspace-shell-notice"]')!;
  fireEvent.click(within(notice).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(shownCanvas()).toBe("Fair"));
  await home.settle();
  expect(settledSign()).not.toBeNull();
  expect(tabs()).not.toContain("Fair");
  expect(document.activeElement).toBe(paper());
});

it("says when agents go on, or wait for the person, on the canvas being settled", async () => {
  const home = await openHome();
  const [fair, shop, notes] = home.ids as [string, string, string];
  home.held.rooms = {
    "room-0": { forwarded: true },
    "room-1": { forwarded: false, waiting: true },
  };
  home.held.threads = [
    { canvasId: fair, working: false, waiting: true },
    { canvasId: shop, working: false },
    { canvasId: notes, working: true },
  ];
  await home.after(() => {
    home.statusChanged(home.entry);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  for (const [title, words] of [
    ["Fair", "Canvas settled. Work is still going on there, and an agent is waiting for you."],
    ["Shop", "Canvas settled. An agent there is waiting for you."],
    ["Notes", "Canvas settled. An agent is still working there."],
  ] as const) {
    await settleCanvas(title);
    const said = await screen.findByText(words);
    const notice = said.closest<HTMLElement>('[data-testid="workspace-shell-notice"]')!;
    expect(within(notice).getByRole("button", { name: "Undo" })).toBeTruthy();
    // Nothing asks first.
    expect(screen.queryByRole("alertdialog")).toBeNull();
  }
});

/** Holds back what the Rooms say from now on. Returns what lets it through. */
function holdRooms(home: Awaited<ReturnType<typeof openHome>>) {
  let answer = () => {};
  home.held.conversations = new Promise((resolve) => (answer = resolve));
  return () => answer();
}
const noticeOf = (words: string) =>
  screen.getByText(words).closest<HTMLElement>('[data-testid="workspace-shell-notice"]')!;

it("says an agent waits when its question in the Room has no answer, also on a canvas out of sight", async () => {
  const home = await openHome();
  home.held.questions = {
    "room-0": { by: "agent", lane: "chat" },
    "room-1": { by: "human", lane: "chat" },
    "room-2": { by: "link", lane: "posts" },
  };
  const waits = "Canvas settled. An agent there is waiting for you.";
  expect(shownCanvas()).toBe("Notes");
  await settleCanvas("Fair");
  await screen.findByText(waits);
  // One notice says it, and its Undo works.
  expect(screen.queryByText("Canvas settled.")).toBeNull();
  fireEvent.click(within(noticeOf(waits)).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(tabs()).toContain("Fair"));

  await settleCanvas("Notes");
  await screen.findByText(waits);
  // The person's own poll is no agent waiting.
  await home.after(() => undefined);
  await settleCanvas("Shop");
  await home.after(() => undefined);
  expect(noticeOf("Canvas settled.")).toBeTruthy();
});

it("offers Undo before the Room answers, and drops an answer that comes after Undo", async () => {
  const home = await openHome();
  home.held.questions = { "room-2": { by: "agent", lane: "chat" } };
  const answer = holdRooms(home);
  await settleCanvas("Notes");
  await screen.findByText("Canvas settled.");
  fireEvent.click(within(noticeOf("Canvas settled.")).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(shownCanvas()).toBe("Notes"));
  await home.after(answer);
  expect(screen.queryByText(/waiting for you/)).toBeNull();
  expect(home.questionReads()).toBe(0);
  expect(tabs()).toContain("Notes");
});

it("never brings back a closed notice, or puts one over a newer one, when a Room answers late", async () => {
  const home = await openHome();
  home.held.questions = { "room-0": { by: "agent", lane: "chat" } };
  const answer = holdRooms(home);
  await settleCanvas("Fair");
  await screen.findByText("Canvas settled.");
  home.held.conversations = undefined;
  await settleCanvas("Shop");
  await waitFor(() => expect(tabs()).not.toContain("Shop"));
  await act(async () => answer());
  // The notice on screen, and its Undo, are still the newer canvas's.
  fireEvent.click(within(noticeOf("Canvas settled.")).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(tabs()).toContain("Shop"));
  expect(tabs()).not.toContain("Fair");
  expect(screen.queryByText(/waiting for you/)).toBeNull();

  home.held.questions = { "room-1": { by: "agent", lane: "chat" } };
  const late = holdRooms(home);
  await settleCanvas("Shop");
  await screen.findByText("Canvas settled.");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss workspace notice" }));
  await act(async () => late());
  expect(screen.queryByTestId("workspace-shell-notice")).toBeNull();
});

it("files no new notice when a Room answers after its notice was removed from Notices", async () => {
  const home = await openHome();
  home.held.questions = { "room-0": { by: "agent", lane: "chat" } };
  const answer = holdRooms(home);
  await settleCanvas("Fair");
  await screen.findByText("Canvas settled.");
  fireEvent.click(screen.getByRole("button", { name: /^Notices/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss notice" }));
  await waitFor(() => expect(screen.queryByText("Canvas settled.")).toBeNull());
  await act(async () => answer());
  expect(screen.queryByText(/^Canvas settled/)).toBeNull();
});

it("hears the Room for the latest settle, not for one that was undone", async () => {
  const home = await openHome();
  const first = holdRooms(home);
  await settleCanvas("Fair");
  await screen.findByText("Canvas settled.");
  fireEvent.click(within(noticeOf("Canvas settled.")).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(tabs()).toContain("Fair"));
  const second = holdRooms(home);
  await settleCanvas("Fair");
  await screen.findByText("Canvas settled.");
  await act(async () => first());
  home.held.questions = { "room-0": { by: "agent", lane: "chat" } };
  await act(async () => second());
  expect(
    await screen.findByText("Canvas settled. An agent there is waiting for you."),
  ).toBeTruthy();
});

/** A home whose engine refuses to place the note just asked for. */
async function refusedNote(versionName?: string) {
  const home = await openHome([], undefined, versionName);
  home.open.places = false;
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.click(screen.getByRole("button", { name: "Note" }));
  await screen.findByText(/^Couldn’t add Untitled\.md to /);
  return {
    home,
    user,
    notes: () => [...home.texts].filter(([path]) => path.endsWith(".md")),
    aside: () => setAside().map(({ path, draft }) => [path, draft.text, draft.versionId]),
    tryAgain: () => user.click(screen.getByRole("button", { name: "Try again" })),
  };
}

const cardsOf = ({ folders, texts }: Awaited<ReturnType<typeof openHome>>) =>
  JSON.parse(texts.get(`${folders[2]}/canvas.dohc.json`)!).cards as Card[];

it("keeps the picture wall out of a connected home when its account settles", async () => {
  const home = await openHome([card], undefined, undefined, HOME);
  home.texts.set("Bay/First.jpg", "first");
  home.texts.set("Bay/Second.jpg", "second");
  home.known.set(card.reference, "Bay/First.jpg");
  home.named.cloudStatus = async () => ({ settled: true, sessionKey: "owner" });
  await home.after(() =>
    home.notifyRenderer({
      workspaceId: "home",
      paths: ["Bay/First.jpg", "Bay/Second.jpg"],
      pathSetChanged: true,
    }),
  );
  await home.restart();
  fireEvent.click(
    document.querySelector(
      '[data-current-canvas] [data-cv-id="' + card.id + '"] [aria-label="Widget settings"]',
    )!,
  );
  await screen.findByRole("menuitem", { name: "Show in File Explorer", hidden: true });
  expect(screen.queryByRole("menuitem", { name: "Try another picture", hidden: true })).toBeNull();
});

it("keeps the picture wall as one undoable layout change with both originals intact", async () => {
  const a = { ...card, sticky: true as const };
  const b = {
    ...card,
    id: crypto.randomUUID(),
    reference: "b".repeat(43),
    bounds: { ...card.bounds, x: 450 },
  };
  const home = await openHome([a, b], undefined, undefined, LOCAL);
  const originals = new Map([
    ["Bay/First.jpg", "first"],
    ["Bay/Second.jpg", "second"],
    ["Bay/Seventh.jpg", "seventh"],
  ]);
  for (const [path, content] of originals) home.texts.set(path, content);
  home.known.set(a.reference, "Bay/First.jpg").set(b.reference, "Bay/Second.jpg");
  const candidate = "c".repeat(43);
  home.held.reference = candidate;
  home.named.fileTokens = async ({ paths }: { paths: string[] }) => ({
    tokens: paths.map((path) => (path === "Bay/Seventh.jpg" ? "d" : "e").repeat(32)),
  });
  await home.after(() =>
    home.notifyRenderer({
      workspaceId: "home",
      paths: [...originals.keys()],
      pathSetChanged: true,
    }),
  );
  const openSettings = () =>
    fireEvent.click(
      document.querySelector(
        '[data-current-canvas] [data-cv-id="' + a.id + '"] [aria-label="Widget settings"]',
      )!,
    );
  openSettings();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Try another picture", hidden: true }),
  );
  const preview = await screen.findByAltText("Bay/Seventh.jpg");
  const wall = screen.getByRole("dialog", { name: "Try another picture" });
  for (const img of wall.querySelectorAll("[data-picture-place] img")) fireEvent.load(img);
  fireEvent.load(preview);
  fireEvent.keyDown(wall, { key: "ArrowDown" });
  const keep = within(wall).getByRole("button", { name: "Keep change" });
  const second = within(wall).getByRole("button", { name: "Try in place of Bay/Second.jpg" });
  await waitFor(() => expect(second.querySelector("img[src]")).toBeTruthy());
  expect(keep.getAttribute("aria-disabled")).toBe("true");
  fireEvent.load(second.querySelector("img")!);
  fireEvent.keyDown(wall, { key: " " });
  expect(preview.hidden).toBe(true);
  fireEvent.keyUp(wall, { key: " " });
  expect(home.writes).toHaveLength(0);
  await waitFor(() => expect(keep.getAttribute("aria-disabled")).toBe("false"));
  fireEvent.click(keep);
  await waitFor(() => expect(cardsOf(home)).toEqual([a, { ...b, reference: candidate }]));
  expect(home.known.get(candidate)).toBe("Bay/Seventh.jpg");
  const notice = noticeOf("Changed the picture. Both files stayed in their folders.");
  // File sets stays mounted behind the wall. A leftover portal blocks typing and paste.
  await waitFor(() => expect(wall.isConnected).toBe(false));
  fireEvent.click(within(notice).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(cardsOf(home)).toEqual([a, b]));
  expect(home.writes.map((w) => w.relativePath)).toEqual([
    home.folders[2] + "/canvas.dohc.json",
    home.folders[2] + "/canvas.dohc.json",
  ]);
  for (const [path, content] of originals) expect(home.texts.get(path)).toBe(content);
  home.held.shared = "room-2";
  await home.restart();
  openSettings();
  await screen.findByRole("menuitem", { name: "Show in File Explorer", hidden: true });
  expect(screen.queryByRole("menuitem", { name: "Try another picture", hidden: true })).toBeNull();
});

const page = (text: string) => ({
  editor: {
    getMarkdown: () => text,
    insertTypedText: vi.fn((_text: string, _caret: number, _at: string) => true),
    focus: vi.fn(),
  },
});

it("sets aside what is typed for a note the canvas refuses, and makes no other note", async () => {
  const { home, user, notes, aside, tryAgain } = await refusedNote();
  // Space presses a button that has focus.
  await user.keyboard("Pick up milk");
  const made = [[expect.stringMatching(/\/Untitled\.md$/), ""]];
  expect(notes()).toEqual(made);
  const kept = [notes()[0]![0], "Pick up milk", "main"];
  await tryAgain();
  await screen.findByText(/^Couldn’t add Untitled\.md to /);
  expect(aside()).toEqual([kept]);

  // The file at the path may not be the one it was typed for by now.
  home.open.places = true;
  let ready!: () => void;
  home.held.place = new Promise((resolve) => (ready = resolve));
  const { editor } = (opened.page = page(""));
  await tryAgain();
  await user.keyboard("Eggs");
  ready();
  await home.settle();
  expect(editor.insertTypedText.mock.calls).toEqual([["Eggs", 4, "end"]]);
  expect(editor.focus).toHaveBeenCalled();
  expect(aside()).toEqual([kept]);
  expect(notes()).toEqual(made);
});

it.each([
  ["opens without an editor", null],
  ["has another note at its path", page("Someone else’s")],
])("sets aside what is typed after Try again for a note that %s", async (_, ready) => {
  const { home, user, notes, aside, tryAgain } = await refusedNote();
  home.open.places = true;
  let placed!: () => void;
  home.held.place = new Promise((resolve) => (placed = resolve));
  opened.page = ready;
  await tryAgain();
  await user.keyboard("Milk");
  placed();
  await home.settle();
  expect(ready?.editor.insertTypedText.mock.calls ?? []).toEqual([]);
  expect(aside()).toEqual([[notes()[0]![0], "Milk", "main"]]);
});

it("keeps blank cells around a single pasted URL in a spreadsheet range", async () => {
  await openHome();
  const stage = document.querySelector("[data-current-canvas] .cv-stage")!;
  fireEvent.paste(stage, {
    clipboardData: {
      files: [],
      getData: (type: string) =>
        type === "text/html" ? '<td data-sheets-value="{}">' : "https://example.com\t\r\n\t\r\n",
    },
  });
  expect(await screen.findByRole("dialog", { name: "Paste as table" })).toBeTruthy();
});

/** A new note that takes a while to place, with words typed for it. */
async function slowNote(opens: ReturnType<typeof page>) {
  const home = await openHome();
  let place!: () => void;
  home.held.place = new Promise((resolve) => (place = resolve));
  opened.page = opens;
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.click(screen.getByRole("button", { name: "Note" }));
  await user.keyboard("Milk");
  return async () => {
    place();
    await home.settle();
  };
}

it("never gives a note's words to another note that took its path before it was placed", async () => {
  const other = page("Someone else’s");
  const place = await slowNote(other);
  await place();
  expect(other.editor.insertTypedText).not.toHaveBeenCalled();
  expect(setAside().map(({ draft }) => draft.text)).toEqual(["Milk"]);
});

it("leaves focus on a control reached with Tab while a note is placed", async () => {
  const { editor } = page("");
  const place = await slowNote({ editor });
  fireEvent.keyDown(document.body, { key: "Tab" });
  const add = screen.getByRole("button", { name: "Add" });
  add.focus();
  await place();
  expect(editor.insertTypedText.mock.calls).toEqual([["Milk", 4, "end"]]);
  expect(editor.focus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(add);
  expect(setAside()).toEqual([]);
});

it("sets aside a refused note's words, and lets go of typing, when the version changes or the home closes", async () => {
  const { home, user, aside } = await refusedNote("Draft");
  const typing = () => !fireEvent.keyDown(document.body, { key: "!" });
  await user.keyboard("Milk");
  expect(typing()).toBe(true);
  await home.changeVersion("main");
  expect(aside()).toEqual([[expect.stringMatching(/\/Untitled\.md$/), "Milk!", "v1"]]);
  expect(typing()).toBe(false);

  await user.click(screen.getByRole("button", { name: "Note" }));
  await screen.findByText(/^Couldn’t add Untitled 2\.md to /);
  await user.keyboard("Eggs");
  await home.restart();
  expect(aside()[1]).toEqual([expect.stringMatching(/\/Untitled 2\.md$/), "Eggs", "main"]);
  expect(typing()).toBe(false);
});

it.each([
  ["and its words when the person waited", false],
  ["without taking someone back who moved on", true],
])("says a slow note is on its way, then places it %s", async (_, movesOn) => {
  const home = await openHome();
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  let ready!: () => void;
  home.held.place = new Promise((resolve) => (ready = resolve));
  const { editor } = (opened.page = page(""));
  await user.click(screen.getByRole("button", { name: "Note" }));
  await user.keyboard("Milk");
  expect(screen.queryByText(/^Adding /)).toBeNull();
  // Typing ends on its own before the note opens.
  await home.settle();
  await home.settle();
  await screen.findByText("Adding Untitled.md to Notes…");
  expect(setAside().map(({ draft }) => draft.text)).toEqual(["Milk"]);
  if (movesOn) fireEvent.pointerDown(document.querySelector(".cv-stage")!);
  expect(cardsOf(home)).toEqual([]);
  ready();
  await home.settle();
  expect(cardsOf(home)).toMatchObject([{ reference }]);
  expect(screen.queryByText(/^Adding /)).toBeNull();
  expect(editor.insertTypedText.mock.calls).toEqual(movesOn ? [] : [["Milk", 4, "end"]]);
  expect(setAside()).toHaveLength(movesOn ? 1 : 0);
});

it("stops saying a slow item is on its way when the canvases are read again first", async () => {
  const home = await openHome();
  let ready!: () => void;
  home.held.place = new Promise((resolve) => (ready = resolve));
  fireEvent.click(screen.getByRole("button", { name: "Note" }));
  await home.settle();
  await screen.findByText("Adding Untitled.md to Notes…");
  await home.changeVersion("v1");
  ready();
  await home.settle();
  expect(cardsOf(home)).toEqual([]);
  expect(screen.queryByText(/^Adding /)).toBeNull();
});

it("keeps both of two slow notes when the later one is ready first", async () => {
  const home = await openHome();
  const ready: (() => void)[] = [];
  const made = [reference, "b".repeat(43)];
  for (const next of made) {
    home.held.reference = next;
    home.held.place = new Promise((resolve) => ready.push(resolve));
    fireEvent.click(screen.getByRole("button", { name: "Note" }));
    await home.settle();
  }
  expect(cardsOf(home)).toEqual([]);
  ready[1]!();
  await home.settle();
  expect(cardsOf(home)).toMatchObject([{ reference: made[1] }]);
  ready[0]!();
  await home.settle();
  expect(cardsOf(home)).toMatchObject([{ reference: made[1] }, { reference: made[0] }]);
});

it("says an app placed while a new home is recorded is opening, then shows it by itself", async () => {
  const home = await openHome([], undefined, "Cheaper trip");
  home.open.recorded = false;
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add Garden, app, garden" }));
  await home.settle();
  expect(cardsOf(home)).toMatchObject([{ reference }]);
  expect(screen.queryByText(/^Couldn’t refresh the widgets/)).toBeNull();
  expect(screen.queryByText("Unavailable")).toBeNull();
  expect(screen.getAllByText("Opening…").length).toBeGreaterThan(0);
  // Its change light waits for it.
  expect(document.querySelectorAll(".cv-card [data-cv-waiting]")).toHaveLength(1);
  // The end of the recording reaches the window as activity without paths.
  home.open.recorded = true;
  await home.after(() => home.notifyRenderer());
  expect(screen.queryByText("Opening…")).toBeNull();
  expect(screen.queryByText("Unavailable")).toBeNull();
});

it("does not say an unavailable widget is still opening", async () => {
  const bounds = { x: 0, y: 0, width: 400, height: 300 };
  const home = await openHome([
    { id: crypto.randomUUID(), reference: "0".repeat(43), z: 1, bounds },
  ]);
  await home.settle();
  expect(screen.getAllByText("Unavailable").length).toBeGreaterThan(0);
  expect(document.querySelector("[data-cv-waiting]")).toBeNull();
});

it.each([
  ["", 0],
  [", though the first lookup to answer leaves it out", 64],
])(
  "opens an app opened while a new home is recorded once it can be looked up%s",
  async (_, before) => {
    const others = Array.from({ length: before }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      reference: String(index).padStart(43, "0"),
      z: index,
      bounds: { x: index * 500, y: 0, width: 400, height: 300 },
    }));
    const home = await openHome(others, undefined, undefined, LOCAL);
    if (before) home.held.late = reference;
    // Nobody has allowed this app, and it asks for nothing.
    const access = vi.fn(async ({ action, opening }: { action: string; opening?: unknown }) =>
      action === "checkLocal"
        ? { kind: "localChecked", ended: [] }
        : action === "approve"
          ? { kind: "published", local: true }
          : typeof opening === "object"
            ? { kind: "prepared", local: true, approvalId: "asked" }
            : { kind: "openingAccess", capabilities: [], candidateDigest: "source" },
    );
    Object.assign(window.dohcDesktop!, { publishOwnerApp: access });
    const started = () =>
      access.mock.calls
        .filter(([{ action, opening }]) => action === "approve" || typeof opening === "object")
        .map(([input]) => input);
    home.open.recorded = false;
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Open Garden, app/ }));
    await home.settle();
    expect(cardsOf(home).at(-1)).toMatchObject({ reference });
    expect(started()).toEqual([]);
    home.open.recorded = true;
    await home.after(() => home.notifyRenderer());
    expect(home.held.late).toBeUndefined();
    // The canvas asks once more by itself.
    await home.settle();
    expect(started()).toMatchObject([
      { appRoot: "garden", opening: { direct: "source" } },
      { action: "approve", approvalId: "asked" },
    ]);
  },
);

it.each(["opens another app", "goes to another canvas"])(
  "still places an app opened from the Library when the person %s first",
  async (then) => {
    const home = await openHome([], undefined, undefined, LOCAL);
    const ready: (() => void)[] = [];
    const press = async (name: RegExp, made: string) => {
      home.held.reference = made;
      home.held.place = new Promise((resolve) => ready.push(resolve));
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.click(await screen.findByRole("button", { name }));
      await home.settle();
    };
    await press(/^Open Garden, app/, reference);
    const other = "b".repeat(43);
    if (then === "opens another app") await press(/^Open Budget, app/, other);
    else {
      fireEvent.click(
        [...document.querySelectorAll<HTMLElement>("[data-cv-tab]")].find(
          (tab) => tab.textContent !== "Notes",
        )!,
      );
      await home.settle();
    }
    // The later one is ready first.
    for (const place of ready.reverse()) {
      place();
      await home.settle();
    }
    const placed = cardsOf(home);
    expect(placed.map((card) => card.reference)).toEqual(
      then === "opens another app" ? [other, reference] : [reference],
    );
    const active = [...document.querySelectorAll<HTMLElement>("[data-cv-active]")];
    expect(active.map((card) => card.dataset.cvId)).toEqual(
      then === "opens another app" ? [placed[0]!.id] : [],
    );
  },
);

it("puts an app on the canvas once however often it is asked for while it waits", async () => {
  const home = await openHome([], undefined, "Cheaper trip");
  let ready!: () => void;
  home.held.place = new Promise((resolve) => (ready = resolve));
  for (let press = 0; press < 3; press += 1) {
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add Garden, app, garden" }));
    await home.settle();
  }
  ready();
  await home.settle();
  expect(cardsOf(home)).toMatchObject([{ reference }]);
});
