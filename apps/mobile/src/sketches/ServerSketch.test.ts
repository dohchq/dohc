// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { workspaceWords } from "@dohc/interface-words/workspace";
import {
  act,
  createElement as h,
  useCallback,
  useLayoutEffect,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sketchPool } from "../pages/editorPool";
import type { SignIn } from "../server/account";
import { ServerError, type ServerClient } from "../server/client";
import { createOpenWorkspace } from "../server/openWorkspace";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { createReadCache, views, type View, type WorkspaceData } from "../server/workspaceData";
import type { WorkspaceListStore } from "../server/workspaceList";
import { ServerSketch } from "./ServerSketch";
import type { SketchDraft } from "./sketchDelta";
import { createSketchDrafts, type SketchDrafts } from "./sketchDrafts";

// The signed-in sketch screen over a real kept.db and the store that opens workspaces. The web view is a stand-in that
// keeps strokes only in itself, as the real page does, and posts them as sketch/canvas.tsx does.

type Stroke = SketchDraft["elements"][number];
interface Handed {
  readonly fresh: boolean;
  readonly draft: SketchDraft | null;
  readonly turn: number | null;
  readonly elements: readonly Stroke[];
}

/** The page inside the web view: what the screen handed it, what was drawn, and what it says back. */
class Page {
  handed: Handed | null = null;
  refreshed: Handed | null = null;
  strokes: readonly Stroke[] = [];
  constructor(readonly id: number) {}
  say(message: Record<string, unknown>) {
    sketchPool.message(this.id, JSON.stringify(message));
  }
  injectJavaScript(script: string) {
    const token = /Collect\?\.\((\d+)\)/.exec(script)?.[1];
    if (token) this.say({ kind: "collected", token: Number(token), ...this.draft() });
    const handed = /(?:Load|ApplySaved)\?\.\((.*)\); true;$/.exec(script)?.[1];
    if (handed) this.take(JSON.parse(handed) as Handed);
    const refreshed = /Refresh\?\.\((.*)\); true;$/.exec(script)?.[1];
    if (refreshed) this.refreshed = JSON.parse(refreshed) as Handed;
  }
  take(handed: Handed) {
    this.handed = handed;
    this.strokes = handed.draft?.elements ?? [];
    this.say({ kind: "painted" });
    this.say({ kind: "dirty", dirty: this.strokes.length > 0, conflicts: [] });
  }
  draft(): SketchDraft {
    return {
      elements: this.strokes,
      base: Object.fromEntries(
        this.strokes.map((each) => [each.id, this.handed?.draft?.base[each.id] ?? null]),
      ),
    };
  }
  draw(id: string) {
    const stroke = { id, type: "freedraw", version: 1, versionNonce: 7, isDeleted: false };
    this.strokes = [...this.strokes, stroke];
    this.say({ kind: "dirty", dirty: true });
    this.postDraft(this.handed?.turn ?? null);
  }
  /** Moves a stroke, which the page posts a little later. */
  move(id: string) {
    this.strokes = this.strokes.map((e) => (e.id === id ? { ...e, version: e.version + 1 } : e));
    this.say({ kind: "dirty", dirty: true });
  }
  postDraft(turn: number | null) {
    if (turn !== null) this.say({ kind: "draft", turn, ...this.draft() });
  }
  start() {
    this.say({ kind: "started" });
  }
  ids() {
    return this.strokes.map((each) => each.id);
  }
  versions() {
    return this.strokes.map((each) => `${each.id}@${each.version}`);
  }
}

const world = vi.hoisted(() => ({
  open: null as unknown,
  objectId: undefined as string | undefined,
  signIn: null as unknown,
  sketchDrafts: null as unknown,
  pages: [] as unknown[],
  prompts: [] as { text: string; onPress?: () => void }[][],
  guard: { on: false, ask: (_event: { repeat(): void }) => {} },
  focus: (): void | (() => void) => {},
  path: "",
  save: null as (() => void) | null,
  retry: null as (() => void) | null,
  actions: new Map<string, (() => void) | undefined>(),
}));
const openWorkspace = () => world.open as ReturnType<typeof createOpenWorkspace>;

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: {
    alert: (_title: string, _body: string, buttons: (typeof world.prompts)[number]) =>
      world.prompts.push(buttons),
  },
  Platform: { OS: "ios" },
  StyleSheet: { create: (styles: unknown) => styles },
  useColorScheme: () => "light",
  View: ({ children, pointerEvents }: { children?: ReactNode; pointerEvents?: string }) =>
    h("div", { "data-touches": pointerEvents }, children),
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: {} }));
// Stands in for the web view the pool mounts and shows here (src/pages/PageEditors.tsx).
vi.mock("react-native-teleport", () => ({
  PortalHost: ({ name }: { name: string }) => {
    useLayoutEffect(() => {
      const page = new Page(Number(name.split("-").at(-1)));
      world.pages.push(page);
      return sketchPool.attach(page.id, (script) => page.injectJavaScript(script));
    }, [name]);
    return null;
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "request" }));
vi.mock("expo-router", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("div", null, children);
  const Button = ({ onPress }: { onPress: () => void }) => {
    world.save = onPress;
    return null;
  };
  const Menu = Object.assign(() => null, {});
  return {
    Stack: { Screen: () => null, Toolbar: Object.assign(Pass, { Button, Menu, View: Pass }) },
    useFocusEffect: (effect: typeof world.focus) => (world.focus = effect),
    useLocalSearchParams: () => ({
      path: world.path,
      workspace: "home",
      objectId: world.objectId,
    }),
    usePreventRemove: (on: boolean, ask: typeof world.guard.ask) => (world.guard = { on, ask }),
    useRouter: () => ({}),
  };
});
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => {
    const { data } = useSyncExternalStore(openWorkspace().subscribe, openWorkspace().state);
    return { data, sketchDrafts: world.sketchDrafts };
  },
  useSignIn: () => world.signIn,
}));
vi.mock("../icons", () => ({}));
vi.mock("../AndroidHeader", () => ({}));
vi.mock("../chats/Workspaces", () => ({ useShownWorkspaces: () => ({ current: null }) }));
vi.mock("../home/FileNameSheet", () => ({ useFileLifecycle: () => ({ deletingPath: null }) }));
vi.mock("../notices/Toast", () => ({ useShowToast: () => () => {} }));
vi.mock("../pages/editorFile", () => ({ isOutOfSpace: () => false }));
vi.mock("../pages/pageParts", () => ({
  PageLoading: () => null,
  pageStyles: {},
  Strip: ({ text, onAction }: { text: string; onAction?: () => void }) => {
    world.actions.set(text, onAction);
    return h("p", null, text);
  },
}));
vi.mock("../server/phoneShareLinks", () => ({}));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../workspace/ListStates", () => ({
  NoWorkspace: () => null,
  ScreenFailure: ({ text, onRetry }: { text: string; onRetry?: () => void }) => {
    world.retry = onRetry ?? null;
    return h("p", null, text);
  },
  useWorkspaceGap: () => null,
}));
vi.mock("../workspace/useView", () => ({
  useKeptContentProblem: () => null,
  useProblemText: () => () => "",
  useView: (view: View<unknown>) => {
    const data = openWorkspace().state().data as WorkspaceData;
    const subscribe = useCallback((run: () => void) => data.subscribe(view, run), [data, view]);
    return {
      retry: () => void data.refresh(view),
      state: useSyncExternalStore(subscribe, () => data.state(view)),
    };
  },
}));
vi.mock("./sketchFile", () => ({
  cachedSketchHtmlUri: () => "file://sketch",
  sketchHtmlUri: async () => "file://sketch",
}));

const SKETCH_READ_FAILED = workspaceWords.sketchReadFailed;

let disk: KeptDisk;
let server: {
  objectId: string;
  refusal?: "missing" | "too-large" | "invalid";
  readOnly?: true;
  slow?: Promise<void>;
  down?: boolean;
  reads: number;
  /** The strokes it holds. */
  scene: Stroke[];
  missingAssets: number;
  lost: string[];
  saved: string[][];
  saving?: Promise<void>;
  /** Holds up a Save's answer once it is saved, and the feed says so. */
  answering?: Promise<void>;
  /** Changes published, which the feed answers once the app runs in front. */
  log: number;
  wake: () => void;
  /** A server from before scenes had revisions. */
  older?: boolean;
  /** Takes the next Save, but its answer never arrives. */
  drops?: boolean;
  /** Whole scenes sent. */
  scenes: number;
  /** Refuses every Save's elements. */
  refuses?: boolean;
  signedOut?: boolean;
  /** Elements that each Save sent. */
  sent: string[][];
  /** What someone else does just before each Save arrives. */
  meanwhile: (() => void)[];
};
let shown: boolean;
let screen: HTMLElement;
let listeners: Set<() => void>;
let unmount: (() => Promise<void>) | null = null;

const nextTask = globalThis.setImmediate;
/** As the app runs it: `act` would render between two updates that React puts in one. */
async function live(run: () => void) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  run();
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => nextTask(resolve));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await settle();
}

/** Lets every read, write and render settle, then goes `ms` further. */
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  disk = keptDisk();
  server = {
    objectId: "sketch",
    reads: 0,
    scene: [],
    missingAssets: 0,
    lost: [],
    saved: [],
    scenes: 0,
    log: 1,
    wake() {},
    sent: [],
    meanwhile: [],
  };
  world.objectId = undefined;
  world.path = "Plan.excalidraw";
  world.pages = [];
  world.prompts = [];
});
afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The server has a change, and its feed says so. */
function publish() {
  server.log += 1;
  server.wake();
}

/** One run of the app, open at the sketch, with its web view loaded unless `load` is false. */
async function launch(load = true): Promise<Page> {
  await unmount?.();
  disk.crash();
  shown = true;
  listeners = new Set();
  const client = {
    async send(_method: string, url: string, read: (body: unknown) => unknown, body: unknown) {
      if (url.includes("/ops/changes?")) {
        if (url.includes(`since=0.${server.log}.0`))
          await new Promise<void>((resolve) => (server.wake = resolve));
        const changed = { files: [server.objectId], fileListUnchanged: true };
        return read({ ok: true, cursor: `0.${server.log}.0`, changed });
      }
      const { revision: held } = body as { revision?: string };
      if (server.older && held !== undefined) throw new ServerError("refused", 400, "bad_request");
      const revision = (elements = server.scene) =>
        createHash("sha256")
          .update(JSON.stringify([server.objectId, elements]))
          .digest("base64url");
      const scene = () => {
        server.scenes += 1;
        return {
          ok: true,
          path: "Plan.excalidraw",
          objectId: server.objectId,
          elements: server.scene,
          appState: {},
          files: {},
          missingAssets: server.missingAssets,
          ...(server.readOnly ? { readOnly: true } : {}),
          ...(server.older || server.readOnly ? {} : { revision: revision() }),
        };
      };
      if (url.endsWith("/saveSketch")) {
        const { elements } = body as { elements: Stroke[] };
        server.sent.push(elements.map((each) => each.id));
        server.meanwhile.shift()?.();
        if (server.refuses) throw new ServerError("refused", 400, "bad_request");
        if (held !== undefined && held !== revision())
          return read({ ok: true, result: { ok: false, refusal: "stale" } });
        const before = server.scene;
        server.saved.push(elements.map((each) => each.id));
        await server.saving;
        const took = elements.filter((each) => !server.lost.includes(each.id));
        const ids = new Set(took.map((each) => each.id));
        server.scene = [...server.scene.filter((each) => !ids.has(each.id)), ...took];
        const saved = server.scene;
        publish();
        await server.answering;
        if (server.drops) {
          server.drops = false;
          throw new ServerError("offline");
        }
        const after = new Set(saved.map((each) => each.id));
        const now =
          held === undefined
            ? scene()
            : {
                ok: true,
                base: held,
                revision: revision(saved),
                changed: saved.filter((each) => !took.includes(each)),
                removed: before.map((each) => each.id).filter((id) => !after.has(id)),
                appState: {},
              };
        return read({ ok: true, result: { ...now, lostElementIds: server.lost } });
      }
      if (!url.endsWith("/readSketch")) throw new Error(`Not in this test: ${url}`);
      server.reads += 1;
      const cursor = `0.${server.log}.0`;
      await server.slow;
      if (server.down) throw new ServerError("offline");
      const result = server.refusal
        ? { ok: false, refusal: server.refusal }
        : held !== undefined && held === revision()
          ? { ok: true, unchanged: true, revision: held }
          : scene();
      return read({ ok: true, cursor, result });
    },
  } as unknown as ServerClient;
  const signIn = {
    client,
    isCurrent: () => !server.signedOut,
    origin: "https://example.test",
    userId: "someone",
  } as unknown as SignIn;
  const workspace = (workspaceId: string, showOnPhone: boolean) => ({
    workspaceId,
    name: workspaceId,
    canOpen: true,
    showOnPhone,
  });
  const list = {
    state: () => ({
      status: "ready",
      workspaces: [workspace("home", shown), workspace("studio", true)],
    }),
    subscribe: (run: () => void) => (listeners.add(run), () => listeners.delete(run)),
    reload() {},
    setShowOnPhone() {},
  } as unknown as WorkspaceListStore;
  world.signIn = signIn;
  world.sketchDrafts = createSketchDrafts({
    store: disk.launch(),
    held: () => false,
    hasRoom: () => true,
  });
  world.open = createOpenWorkspace({ signIn, list, cache: createReadCache() });
  await mount();
  if (load) return page();
  await settle();
  return world.pages.at(-1) as Page;
}

async function mount() {
  screen = document.createElement("div");
  const root = createRoot(screen);
  unmount = () => act(async () => root.unmount());
  await act(async () => root.render(h(ServerSketch)));
}

/** A widget opens the sketch the server just found at the path, over what the phone saved for it in an earlier run. */
async function openFound(objectId = "sketch") {
  await unmount?.();
  await show(false);
  await show(true);
  world.objectId = objectId;
  openWorkspace().state().data!.invalidate(views.sketch("Plan.excalidraw"));
  await mount();
}

/** The page of the web view on screen, loaded. */
async function page() {
  await settle();
  const opened = world.pages.at(-1) as Page;
  await act(async () => opened.start());
  await settle();
  return opened;
}

/** Another device hides the workspace, or shows it again. */
async function show(next: boolean) {
  shown = next;
  await act(async () => listeners.forEach((run) => run()));
  await settle();
}

const draw = async (on: Page, id: string) => {
  await act(async () => on.draw(id));
  await settle();
};
const save = async () => {
  await act(async () => world.save?.());
  await settle();
};
const kept = () =>
  disk
    .sql("SELECT object_id, draft FROM sketch_drafts ORDER BY object_id")
    .map(({ object_id, draft }) => [
      object_id,
      (JSON.parse(String(draft)) as SketchDraft).elements.map((each) => each.id),
    ]);

it("restores unsaved changes when its workspace is hidden and shown again", async () => {
  const first = await launch();
  await draw(first, "stroke");
  expect(world.guard.on).toBe(true);
  await show(false);
  await show(true);
  const again = await page();
  expect(again).not.toBe(first);
  expect(again.ids()).toEqual(["stroke"]);
  expect(world.guard.on).toBe(true);
  await save();
  expect(server.saved).toEqual([["stroke"]]);
});

it("lets saved changes go, even when the page posts them late", async () => {
  const first = await launch();
  await draw(first, "stroke");
  const before = { turn: first.handed!.turn, strokes: first.strokes };
  const lists = vi.spyOn(views.files, "read");
  await save();
  // The feed says when a Save adds a file. No other Save changes the list.
  expect(lists).not.toHaveBeenCalled();
  expect(kept()).toEqual([]);
  first.strokes = before.strokes;
  await act(async () => first.postDraft(before.turn));
  await settle();
  expect(kept()).toEqual([]);
  expect((await launch()).ids()).toEqual([]);
});

it("keeps only what a Save didn't take", async () => {
  const first = await launch();
  await draw(first, "mine");
  await draw(first, "theirs");
  server.lost = ["theirs"];
  await save();
  expect(kept()).toEqual([["sketch", ["theirs"]]]);
  expect(first.ids()).toEqual(["theirs"]);
});

it("saves once when Save is tapped twice, and takes no stroke until it's done", async () => {
  const first = await launch();
  await draw(first, "stroke");
  let answer = () => {};
  server.saving = new Promise((resolve) => (answer = resolve));
  await live(() => {
    world.save?.();
    world.save?.();
  });
  expect(server.saved).toEqual([["stroke"]]);
  expect(screen.querySelector("[data-touches]")!.getAttribute("data-touches")).toBe("none");
  answer();
  await settle();
  expect(screen.querySelector("[data-touches]")!.getAttribute("data-touches")).toBe("auto");
  expect(screen.textContent).not.toContain(workspaceWords.sketchSaveFailed);
  expect(kept()).toEqual([]);
});

it("lets discarded changes go, even when the page posts them late", async () => {
  const first = await launch();
  await draw(first, "stroke");
  const left = vi.fn();
  await act(async () => world.guard.ask({ repeat: left }));
  await act(async () => world.prompts[0]!.at(-1)!.onPress!());
  await act(async () => first.postDraft(first.handed!.turn));
  await settle();
  expect(left).toHaveBeenCalledOnce();
  expect(kept()).toEqual([]);
});

it("never gives them to another sketch at the same path", async () => {
  await draw(await launch(), "stroke");
  server.objectId = "replacement";
  const other = await launch();
  expect(other.ids()).toEqual([]);
  await draw(other, "other");
  expect(kept()).toEqual([
    ["replacement", ["other"]],
    ["sketch", ["stroke"]],
  ]);
});

it("holds them back while the sketch can't be edited", async () => {
  await draw(await launch(), "stroke");
  server.readOnly = true;
  const locked = await launch();
  expect(locked.handed).toMatchObject({ draft: null, turn: null });
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
});

it("never writes over changes it couldn't read", async () => {
  await draw(await launch(), "stroke");
  disk.failReads = /sketch_drafts/;
  const blind = await launch();
  expect(blind.handed?.turn).toBeNull();
  await draw(blind, "another");
  await save();
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
});

it("checks them against the server's sketch when it opened over the phone's copy", async () => {
  await draw(await launch(), "stroke");
  await show(false);
  let answer = () => {};
  server.slow = new Promise((resolve) => (answer = resolve));
  await show(true);
  const again = await page();
  expect(again.handed?.fresh).toBe(false);
  answer();
  await settle();
  expect(again.refreshed).toMatchObject({ fresh: true, turn: again.handed!.turn });
  expect(again.ids()).toEqual(["stroke"]);
});

const theirs = (id: string, version: number) =>
  ({ id, type: "freedraw", version, versionNonce: 80, isDeleted: false }) as Stroke;
/** Another device changes the sketch, and the feed says so. */
async function editElsewhere(...elements: Stroke[]) {
  server.scene = elements;
  await reread();
}
async function reread() {
  await act(async () => openWorkspace().state().data!.invalidate(views.sketch("Plan.excalidraw")));
  await settle();
}

it("gives the open canvas each newer read, also over unsaved changes and after a Save", async () => {
  const open = await launch();
  await draw(open, "stroke");
  await editElsewhere(theirs("theirs", 8));
  expect(open.refreshed).toMatchObject({ fresh: true, elements: [{ id: "theirs", version: 8 }] });
  expect(open.ids()).toEqual(["stroke"]);
  await save();
  await editElsewhere(theirs("theirs", 9));
  expect(open.refreshed).toMatchObject({ fresh: true, elements: [{ id: "theirs", version: 9 }] });
});

it("never puts a read from before a Save over what was saved", async () => {
  const open = await launch();
  await draw(open, "stroke");
  let answer = () => {};
  server.saving = new Promise((resolve) => (answer = resolve));
  await live(() => world.save?.());
  await editElsewhere(theirs("before", 1));
  server.scene = [theirs("after", 1)];
  answer();
  await settle();
  expect(open.refreshed?.elements.map((e) => e.id)).toEqual(["after", "stroke"]);
});

it("gives a canvas under another screen its newer reads once it's in front again", async () => {
  const open = await launch();
  let cover: void | (() => void);
  await act(async () => (cover = world.focus()));
  await act(async () => cover?.());
  await editElsewhere(theirs("theirs", 8));
  expect(open.refreshed).toBeNull();
  await act(async () => world.focus());
  await settle();
  expect(open.refreshed).toMatchObject({ elements: [{ id: "theirs" }] });
});

it("gives a canvas under another screen no first answer either", async () => {
  await launch();
  await editElsewhere(theirs("theirs", 1));
  server.scene = [theirs("theirs", 8)];
  let answer = () => {};
  server.slow = new Promise((resolve) => (answer = resolve));
  await openFound();
  const open = await page();
  let cover: void | (() => void);
  await act(async () => (cover = world.focus()));
  await act(async () => cover?.());
  answer();
  await settle();
  expect(open.refreshed).toBeNull();
  await act(async () => world.focus());
  await settle();
  expect(open.refreshed).toMatchObject({ fresh: true, elements: [{ id: "theirs", version: 8 }] });
});

const SERVERS = [
  ["this", false],
  ["an older", true],
] as const;
it.each(SERVERS)(
  "says that someone changed the same element before a Save replaces their edit, on %s server",
  async (_server, older) => {
    server.older = older;
    const open = await launch();
    await draw(open, "shape");
    // No feed answer has told the phone yet.
    server.scene = [theirs("shape", 8)];
    await save();
    expect(server.saved).toEqual([]);
    expect(screen.textContent).toContain(workspaceWords.sketchSaveConflict(1));
    expect(kept()).toEqual([["sketch", ["shape"]]]);
    // They change it again before the next tap.
    server.scene = [theirs("shape", 9)];
    await save();
    expect(server.saved).toEqual([]);
    await save();
    expect(server.saved).toEqual([["shape"]]);
  },
);

it.each(SERVERS)(
  "saves once more, without a warning, when the answer to a Save was lost, on %s server",
  async (_server, older) => {
    server.older = older;
    const open = await launch();
    await draw(open, "stroke");
    server.drops = true;
    await save();
    expect(kept()).toEqual([["sketch", ["stroke"]]]);
    await save();
    expect(server.saved).toEqual([["stroke"], ["stroke"]]);
    expect(screen.textContent).toBe("");
    expect(kept()).toEqual([]);
  },
);

it("gets no whole scene for a Save unless the sketch changed elsewhere, and then one", async () => {
  server.scene = [theirs("theirs", 1), theirs("deleted", 1)];
  const open = await launch();
  await draw(open, "one");
  server.scenes = 0;
  await save();
  expect(server.scenes).toBe(0);
  expect(open.handed?.elements.map((e) => e.id).sort()).toEqual(["deleted", "one", "theirs"]);
  await draw(open, "two");
  // No feed answer has told the phone yet.
  server.scene = [theirs("theirs", 2), ...server.scene.filter((e) => e.id === "one")];
  await save();
  expect(server.scenes).toBe(1);
  expect(server.saved).toEqual([["one"], ["two"]]);
  expect(open.handed?.elements).toHaveLength(3);
  expect(open.handed?.elements).toEqual(expect.arrayContaining(server.scene));
});

/** A Save that the server has taken and the feed has reported, with its answer still on the way. */
async function saveAheadOfAnswer() {
  const open = await launch();
  await act(async () => openWorkspace().resume());
  await draw(open, "mine");
  let answer = () => {};
  server.answering = new Promise((resolve) => (answer = resolve));
  server.reads = server.scenes = 0;
  await save();
  expect(server.saved).toEqual([["mine"]]);
  return { open, answer };
}

it("doesn't download the sketch again when the feed reports a Save before its answer comes", async () => {
  const { open, answer } = await saveAheadOfAnswer();
  expect(server.reads).toBe(0);
  answer();
  await settle();
  expect(open.handed?.elements.map((e) => e.id)).toEqual(["mine"]);
  expect([server.reads, server.scenes]).toEqual([1, 0]);
  // The next change is read as soon as the feed reports it.
  server.scene = [...server.scene, theirs("theirs", 1)];
  publish();
  await settle();
  expect(open.refreshed?.elements.map((e) => e.id)).toEqual(["mine", "theirs"]);
  expect([server.reads, server.scenes]).toEqual([2, 1]);
});

it.each(["answers", "fails", "is left"])(
  "still takes an edit from elsewhere that the feed reports during a Save that %s",
  async (how) => {
    const { open, answer } = await saveAheadOfAnswer();
    server.scene = [...server.scene, theirs("theirs", 1)];
    publish();
    await settle();
    expect(server.reads).toBe(0);
    if (how === "is left") {
      await unmount?.();
      answer();
      await settle();
      await mount();
      expect((await page()).handed?.elements.map((e) => e.id)).toEqual(["mine", "theirs"]);
      return;
    }
    server.drops = how === "fails";
    answer();
    await settle();
    expect(open.refreshed?.elements.map((e) => e.id)).toEqual(["mine", "theirs"]);
  },
);

it("saves as before on a server that went back to an older version", async () => {
  const open = await launch();
  await draw(open, "stroke");
  server.older = true;
  await save();
  expect(server.saved).toEqual([["stroke"]]);
  expect(kept()).toEqual([]);
  expect(screen.textContent).toBe("");
});

it("never saves over a sketch that changes before each try, and says so", async () => {
  const open = await launch();
  await draw(open, "shape");
  const other = (version: number) => () => (server.scene = [theirs("other", version)]);
  server.meanwhile = [other(1), other(2), other(3)];
  await save();
  expect(server.sent).toHaveLength(3);
  expect(server.saved).toEqual([]);
  expect(kept()).toEqual([["sketch", ["shape"]]]);
  expect(world.actions.get(workspaceWords.sketchSaveFailed)).toBeTypeOf("function");
  // Two stale answers, then an edit to the same element before the third try.
  server.meanwhile = [other(4), other(5), () => (server.scene = [theirs("shape", 8)])];
  await save();
  expect(server.saved).toEqual([]);
  expect(kept()).toEqual([["sketch", ["shape"]]]);
  expect(screen.textContent).toContain(workspaceWords.sketchSaveConflict(1));
});

const AWAY = [
  ["missing", { refusal: "missing" }, workspaceWords.sketchChangedElsewhere],
  ["another file", { objectId: "another" }, workspaceWords.sketchChangedElsewhere],
  ["in conflict", { readOnly: true }, workspaceWords.sketchConflictReadOnly],
] as const;
it.each(
  AWAY.flatMap(([state, ...rest]) => [
    [state, "stale", ...rest] as const,
    [state, "refused", ...rest] as const,
  ]),
)(
  "stops when the sketch is %s for a moment after a Save is %s",
  async (_state, turnedDown, away, text) => {
    const open = await launch();
    await draw(open, "shape");
    server.refuses = turnedDown === "refused";
    const back = () => {
      server.refuses = false;
      delete server.refusal;
      delete server.readOnly;
      server.objectId = "sketch";
      server.scene = [theirs("shape", 8)];
    };
    server.meanwhile = [
      () => Object.assign(server, { scene: [theirs("other", 1)], ...away }),
      // Back before a second try would arrive.
      back,
    ];
    await save();
    expect(server.sent).toEqual([["shape"]]);
    expect(server.saved).toEqual([]);
    expect(kept()).toEqual([["sketch", ["shape"]]]);
    expect(screen.textContent).toContain(`${workspaceWords.sketchSaveFailed} ${text}`);
    back();
    server.meanwhile = [];
    await save();
    expect(server.saved).toEqual([]);
    expect(screen.textContent).toContain(workspaceWords.sketchSaveConflict(1));
  },
);

it("reads the sketch once for each Save turned down, and not at all once signed out", async () => {
  const open = await launch();
  await draw(open, "stroke");
  server.reads = 0;
  server.meanwhile = [
    () => (server.scene = [theirs("other", 1)]),
    () => {
      server.older = true;
      throw new ServerError("refused", 400, "bad_request");
    },
  ];
  await save();
  expect(server.saved).toEqual([["stroke"]]);
  // One for each, and the refresh.
  expect(server.reads).toBe(3);

  server.older = false;
  await reread();
  await draw(open, "later");
  server.reads = 0;
  server.meanwhile = [
    () => {
      server.scene = [theirs("other", 2)];
      server.signedOut = true;
    },
  ];
  await save();
  expect(server.sent.at(-1)).toEqual(["later"]);
  expect(server.reads).toBe(0);
});

it("sends a Save that the server refuses once, and keeps its changes", async () => {
  const open = await launch();
  await draw(open, "stroke");
  server.refuses = true;
  await save();
  expect(server.sent).toEqual([["stroke"]]);
  expect(world.actions.get(workspaceWords.sketchSaveFailed)).toBeTypeOf("function");
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
});

it("can't discard changes that a Save is already sending", async () => {
  const open = await launch();
  await draw(open, "shape");
  server.scene = [theirs("shape", 8)];
  await save();
  const strip = workspaceWords.sketchSaveConflict(1);
  expect(world.actions.get(strip)).toBeTypeOf("function");
  let answer = () => {};
  server.saving = new Promise((resolve) => (answer = resolve));
  const discard = world.actions.get(strip);
  await live(() => {
    world.save?.();
    // A tap that came before the Save had rendered.
    discard?.();
  });
  expect(kept()).toEqual([["sketch", ["shape"]]]);
  expect(world.actions.get(strip)).toBeUndefined();
  answer();
  await settle();
  expect(server.saved).toEqual([["shape"]]);
});

it("keeps a stroke it hasn't heard of when another file replaces the sketch", async () => {
  const open = await launch();
  // Drawn, but the web view's message is still on its way.
  open.strokes = [theirs("stroke", 1)];
  server.objectId = "another";
  await editElsewhere(theirs("theirs", 1));
  expect(sketchPool.state().editors.map(({ id }) => id)).toEqual([open.id]);
  await act(async () => open.postDraft(open.handed!.turn));
  await settle();
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
});

it("says again that pictures are missing only when their number changes", async () => {
  server.missingAssets = 2;
  await launch();
  const strip = workspaceWords.sketchAssetsMissing(2);
  expect(screen.textContent).toContain(strip);
  await act(async () => world.actions.get(strip)?.());
  await editElsewhere(theirs("theirs", 1));
  expect(screen.textContent).not.toContain(strip);
  // The sketch is the same, but the server has found one of them.
  server.missingAssets = 1;
  await reread();
  expect(screen.textContent).toContain(workspaceWords.sketchAssetsMissing(1));
});

it("shows the file that replaced the sketch once nothing is unsaved", async () => {
  await draw(await launch(), "stroke");
  await show(false);
  server.objectId = "replacement";
  let answer = () => {};
  server.slow = new Promise((resolve) => (answer = resolve));
  await show(true);
  const again = await page();
  answer();
  await settle();
  expect(again.ids()).toEqual(["stroke"]);
  again.strokes = [];
  // The replacement's draft is slow to read. Meanwhile nothing can be drawn on the old sketch.
  const drafts = world.sketchDrafts as SketchDrafts;
  let read = () => {};
  const slow = new Promise<void>((resolve) => (read = resolve));
  vi.spyOn(drafts, "read").mockImplementation(async () => (await slow, null));
  await live(() => {
    again.postDraft(again.handed!.turn);
    again.say({ kind: "dirty", dirty: false });
  });
  expect(sketchPool.state().editors.map(({ id }) => id)).not.toContain(again.id);
  read();
  const other = await page();
  expect(kept()).toEqual([]);
  expect(other.id).not.toBe(again.id);
  expect(other.handed).toMatchObject({ fresh: true, draft: null });
  expect(sketchPool.state().editors.map(({ id }) => id)).toEqual([other.id]);
});

it("gives the sketch to the next web view when the first read failed after a web view had started", async () => {
  const end = sketchPool.expect();
  sketchPool.prepare("file://sketch");
  sketchPool.message(sketchPool.state().editors[0]!.id, '{"kind":"started"}');
  let answer = () => {};
  const waiting = new Promise<void>((resolve) => (answer = resolve));
  const opening = launch(false);
  server.slow = waiting;
  server.down = true;
  const first = await opening;
  answer();
  await settle();
  expect(first.handed).toBeNull();
  expect(sketchPool.state().editors).toEqual([]);
  server.down = false;
  await act(async () => world.retry?.());
  const again = await page();
  expect(again.id).not.toBe(first.id);
  expect(again.handed).not.toBeNull();
  end();
});

it("restores unsaved changes after its web view is lost, in a new one", async () => {
  const first = await launch();
  await draw(first, "stroke");
  await act(async () => sketchPool.lost(first.id));
  await settle();
  expect(sketchPool.state().editors).toEqual([]);
  // The lost web view's own last message comes late.
  first.strokes = [];
  await act(async () => first.postDraft(first.handed!.turn));
  await settle();
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
  await act(async () => world.retry?.());
  const again = await page();
  expect(again.id).not.toBe(first.id);
  expect(again.ids()).toEqual(["stroke"]);
  expect(world.guard.on).toBe(true);
});

it("keeps unsaved changes when its web view is lost as the server answers", async () => {
  await draw(await launch(), "stroke");
  await show(false);
  let answer = () => {};
  server.slow = new Promise((resolve) => (answer = resolve));
  await show(true);
  const over = await page();
  const { data } = openWorkspace().state();
  const answered = vi.fn();
  const end = data!.subscribe(views.sketch("Plan.excalidraw"), () => {
    // Read, and not yet rendered.
    if (data!.state(views.sketch("Plan.excalidraw")).loading || answered.mock.calls.length) return;
    answered();
    queueMicrotask(() => sketchPool.lost(over.id));
  });
  await live(answer);
  end();
  expect(answered).toHaveBeenCalled();
  expect(sketchPool.state().editors).toEqual([]);
  await act(async () => world.retry?.());
  const again = await page();
  await act(async () => again.postDraft((again.handed ?? again.refreshed)!.turn));
  await settle();
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
  expect(again.ids()).toEqual(["stroke"]);
});

it("opens in the loaded spare at once, and in a new web view if the spare had died", async () => {
  const end = sketchPool.expect();
  sketchPool.prepare("file://sketch");
  const spare = sketchPool.state().editors[0]!.id;
  sketchPool.message(spare, '{"kind":"started"}');
  await launch(false);
  const first = world.pages.at(-1) as Page;
  expect(first.id).toBe(spare);
  expect(first.handed).toMatchObject({ draft: null });
  await unmount?.();

  sketchPool.prepare("file://sketch");
  const dead = sketchPool.state().editors[0]!.id;
  await launch(false);
  await live(() => sketchPool.lost(dead));
  const again = await page();
  expect(again.id).not.toBe(dead);
  expect(again.handed).not.toBeNull();
  await unmount?.();
  unmount = null;
  end();
});

it("keeps what it shows again when the same sketch, opened above it, let its row go", async () => {
  await draw(await launch(), "stroke");
  (world.sketchDrafts as SketchDrafts).write(world.signIn as SignIn, "home", "sketch", null, {
    had: new Set(['["stroke",1,7]']),
    given: new Set(),
    borrowed: new Map(),
    owns: true,
  });
  await settle();
  expect(kept()).toEqual([]);
  await act(async () => world.focus());
  await settle();
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
});

it.each(["missing", "too-large", "invalid"] as const)(
  "never answers for a sketch the server just found with an earlier %s",
  async (refusal) => {
    server.refusal = refusal;
    await launch();
    const refused = screen.textContent;
    expect(refused).not.toBe("");
    // Another device puts a sketch at the path.
    delete server.refusal;
    let answer = () => {};
    server.slow = new Promise((resolve) => (answer = resolve));
    await openFound();
    expect(screen.textContent).toBe("");
    answer();
    await settle();
    expect((await page()).handed).toMatchObject({ fresh: true });
    // The server's own refusal still shows.
    server.refusal = refusal;
    await launch();
    expect(screen.textContent).toBe(refused);
  },
);

it("says a sketch couldn't be read when only the one it replaced is saved", async () => {
  await launch();
  server.objectId = "replacement";
  server.down = true;
  await openFound("replacement");
  await settle();
  expect(screen.textContent).toBe(SKETCH_READ_FAILED);
});

it("keeps saying that an open sketch with changes is gone, while it is read again and when that fails", async () => {
  world.objectId = "sketch";
  const open = await launch();
  await draw(open, "stroke");
  expect(screen.textContent).toBe("");
  server.refusal = "missing";
  await reread();
  const gone = screen.textContent;
  expect(gone).not.toBe("");
  let answer = () => {};
  server.slow = new Promise((resolve) => (answer = resolve));
  server.down = true;
  await reread();
  expect(screen.textContent).toBe(gone);
  answer();
  await settle();
  expect(screen.textContent).toBe(gone);
  expect(open.ids()).toEqual(["stroke"]);
});

/** Opens the same sketch over what is on screen. `back` closes it, and the one below is in front again. */
async function openAbove() {
  const below = { unmount: unmount!, screen, focus: world.focus };
  await mount();
  const close = unmount!;
  unmount = async () => {
    await close();
    await below.unmount();
  };
  const upper = await page();
  const back = async () => {
    await close();
    ({ unmount, screen } = below);
    await act(async () => below.focus());
    await settle();
  };
  return { upper, back };
}

/** The sketch closed and opened again, in the same run of the app. */
async function reopen() {
  await unmount?.();
  await mount();
  return page();
}

/** A stroke drawn in a canvas above the one on screen, which then died. The lower one shows and keeps only its own. */
async function drawAbove() {
  const lower = await launch();
  await draw(lower, "stroke");
  const { upper, back } = await openAbove();
  expect(upper.ids()).toEqual(["stroke"]);
  await draw(upper, "newer");
  await act(async () => sketchPool.lost(upper.id));
  return { lower, upper, back };
}

it("keeps a stroke drawn in the same sketch opened above it", async () => {
  const { lower, back } = await drawAbove();
  await back();
  expect(lower.ids()).toEqual(["stroke"]);
  await draw(lower, "later");
  expect((await reopen()).ids()).toEqual(["stroke", "later", "newer"]);
  await save();
  expect(server.saved).toEqual([["stroke", "later", "newer"]]);
  expect(kept()).toEqual([]);
});

it("keeps it when the one below, under another name, posts late and the app then closes", async () => {
  const lower = await launch();
  world.path = "Renamed.excalidraw";
  const { upper } = await openAbove();
  await draw(upper, "newer");
  // Its page was stuck.
  await settle(6_000);
  await draw(lower, "stroke");
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
  expect((await launch()).ids()).toEqual(["stroke", "newer"]);
});

it("keeps every stroke of three open together", async () => {
  await draw(await launch(), "stroke");
  const second = await openAbove();
  await draw(second.upper, "second");
  const third = await openAbove();
  expect(third.upper.ids()).toEqual(["stroke", "second"]);
  await draw(third.upper, "third");
  await act(async () => sketchPool.lost(third.upper.id));
  await third.back();
  await act(async () => sketchPool.lost(second.upper.id));
  await second.back();
  expect((await launch()).ids().sort()).toEqual(["second", "stroke", "third"]);
});

it("gives strokes set aside to no canvas while another of the sketch is open", async () => {
  const { back } = await drawAbove();
  await back();
  const { reads } = server;
  const { upper } = await openAbove();
  expect(upper.ids()).toEqual(["stroke"]);
  await act(async () => sketchPool.lost(upper.id));
  await act(async () => world.retry?.());
  const again = await page();
  expect(again.ids()).toEqual(["stroke"]);
  // Both canvases hold what they'd hold with nothing set aside, down to how often they ask the server.
  expect(server.reads - reads).toBe(2);
  expect((await reopen()).ids()).toEqual(["stroke", "newer"]);
});

it("gives them to neither of two that open together, and to neither when one opens during the read", async () => {
  const { back } = await drawAbove();
  await back();
  await unmount?.();
  const roots = [
    createRoot(document.createElement("div")),
    createRoot(document.createElement("div")),
  ];
  unmount = () => act(async () => roots.forEach((root) => root.unmount()));
  const first = world.pages.length;
  await act(async () => roots.forEach((root) => root.render(h(ServerSketch))));
  await settle();
  const both = (world.pages as Page[]).slice(first);
  await act(async () => both.forEach((each) => each.start()));
  await settle();
  expect(both.map((each) => each.ids())).toEqual([["stroke"], ["stroke"]]);
  await unmount();
  // Read alone, then joined by another before its page has started.
  await mount();
  await settle();
  const alone = world.pages.at(-1) as Page;
  const { upper } = await openAbove();
  await act(async () => alone.start());
  await settle();
  expect([alone.ids(), upper.ids()]).toEqual([["stroke"], ["stroke"]]);
  expect((await reopen()).ids()).toEqual(["stroke", "newer"]);
});

it.each(["discarded", "erased"])("lets a stroke it gave back go once it's %s", async (how) => {
  const { back } = await drawAbove();
  await back();
  const again = await reopen();
  expect(again.ids()).toEqual(["stroke", "newer"]);
  if (how === "discarded") {
    await act(async () => world.guard.ask({ repeat() {} }));
    await act(async () => world.prompts.at(-1)!.at(-1)!.onPress!());
    expect((await launch()).ids()).toEqual([]);
  } else {
    again.strokes = again.strokes.slice(0, 1);
    await act(async () => again.postDraft(again.handed!.turn));
    await settle();
    expect((await launch()).ids()).toEqual(["stroke"]);
  }
});

it("never puts an old copy back over a stroke it has seen saved, before the phone has written that", async () => {
  await draw(await launch(), "bottom");
  const middle = await openAbove();
  await draw(middle.upper, "stroke");
  const top = await openAbove();
  top.upper.move("stroke");
  await save();
  expect(kept()).toEqual([]);
  const release = disk.holdCommits();
  await top.back();
  await act(async () => sketchPool.lost(middle.upper.id));
  await middle.back();
  const again = await reopen();
  release();
  expect(again.versions()).toEqual(["bottom@1"]);
});

it("never puts an old copy back over a stroke in the scene it opens with", async () => {
  const lower = await launch();
  await draw(lower, "stroke");
  const { upper } = await openAbove();
  await draw(upper, "newer");
  const saveUpper = world.save;
  await draw(lower, "later");
  upper.move("newer");
  world.save = saveUpper;
  disk.failWrites = /sketch_drafts/;
  await save();
  expect(server.scene.map((each) => `${each.id}@${each.version}`)).toEqual(["stroke@1", "newer@2"]);
  disk.failWrites = null;
  expect((await launch()).ids()).toEqual(["stroke", "later"]);
});

it("gives them back only with a scene read for them", async () => {
  const { back } = await drawAbove();
  await back();
  // Read beside another canvas, which closes before this one's page starts.
  const close = unmount!;
  await mount();
  await settle();
  const alone = world.pages.at(-1) as Page;
  const last = unmount!;
  await close();
  unmount = last;
  await act(async () => alone.start());
  await settle();
  expect(alone.ids()).toEqual(["stroke"]);
  expect((await reopen()).ids()).toEqual(["stroke", "newer"]);
});

it("never puts an old copy back over a stroke it saw saved before its page started", async () => {
  const lower = await launch();
  await draw(lower, "stroke");
  const { upper } = await openAbove();
  await draw(upper, "newer");
  await draw(lower, "later");
  // The app closed before it heard of the save, and the scene it opens with is older than that.
  const late = await launch(false);
  server.scene = [{ id: "newer", type: "freedraw", version: 2, versionNonce: 7, isDeleted: false }];
  world.path = "Renamed.excalidraw";
  const { back } = await openAbove();
  await back();
  await act(async () => late.start());
  await settle();
  expect(late.ids()).toEqual(["stroke", "later"]);
});

it("never puts an old copy back over a stroke read from the server just as its page starts", async () => {
  const { back } = await drawAbove();
  await back();
  // Its save landed, though the app never heard, and another device has changed it since.
  server.scene = [{ id: "newer", type: "freedraw", version: 2, versionNonce: 7, isDeleted: false }];
  let answer = () => {};
  server.slow = new Promise((resolve) => (answer = resolve));
  await show(false);
  await show(true);
  const late = world.pages.at(-1) as Page;
  const data = openWorkspace().state().data!;
  const view = views.sketch("Plan.excalidraw");
  const stop = data.subscribe(view, () => {
    if (!data.state(view).loading) late.start();
  });
  answer();
  await settle();
  stop();
  expect(late.versions()).toEqual(["stroke@1"]);
});

it.each(["goes back", "closes the app", "goes back, having changed those too"])(
  "keeps a change made over strokes it gave back when the person %s",
  async (then) => {
    const saved = { id: "saved", type: "freedraw", version: 1, versionNonce: 7, isDeleted: false };
    server.scene = [saved];
    await draw(await launch(), "stroke");
    const saveLower = world.save;
    const { upper, back } = await openAbove();
    await draw(upper, "newer");
    await act(async () => sketchPool.lost(upper.id));
    await back();
    world.save = saveLower;
    await save();
    const lower = await reopen();
    expect(lower.versions()).toEqual(["newer@1"]);
    const changed = then === "goes back, having changed those too";
    if (changed) {
      lower.strokes = lower.strokes.map((e) => ({ ...e, version: 2 }));
      await act(async () => lower.postDraft(lower.handed!.turn));
      await settle();
    }
    const above = await openAbove();
    expect(above.upper.versions()).toEqual([]);
    above.upper.strokes = [{ ...saved, version: 2 }];
    await act(async () => above.upper.postDraft(above.upper.handed!.turn));
    await settle();
    if (changed) {
      // Another device changes the same saved stroke, and the phone reads that.
      server.scene = server.scene.map((e) => (e.id === "saved" ? { ...e, version: 3 } : e));
      await reread();
    }
    let next: Page;
    if (then !== "closes the app") {
      await act(async () => sketchPool.lost(above.upper.id));
      await above.back();
      next = await reopen();
    } else {
      // The lower page posts what it was given only now.
      await act(async () => lower.postDraft(lower.handed!.turn));
      await settle();
      next = await launch();
    }
    expect(next.versions()).toEqual(["saved@2", changed ? "newer@2" : "newer@1"]);
  },
);

it.each(["as it loads", "after a Save conflict"])(
  "keeps an edit made over one it gave back, which changes %s",
  async (when) => {
    const stroke = { type: "freedraw", version: 1, versionNonce: 7, isDeleted: false };
    const edit = async (page: Page, id: string) => {
      page.strokes = [{ ...stroke, id, version: 2 }];
      const base = { [id]: JSON.stringify([id, 1, 7]) };
      const turn = page.handed!.turn;
      await act(async () => page.say({ kind: "draft", turn, elements: page.strokes, base }));
      await settle();
    };
    server.scene = [
      { ...stroke, id: "saved" },
      { ...stroke, id: "other" },
    ];
    const first = await launch();
    const saveFirst = world.save;
    const { upper, back } = await openAbove();
    await edit(upper, "saved");
    await act(async () => sketchPool.lost(upper.id));
    await back();
    world.save = saveFirst;
    await draw(first, "stroke");
    await save();
    const lower = await reopen();
    expect(lower.versions()).toEqual(["saved@2"]);
    if (when === "as it loads") {
      // Excalidraw can raise an element's version to repair the order.
      lower.strokes = lower.strokes.map((e) => ({ ...e, version: 3 }));
      await act(async () => lower.postDraft(lower.handed!.turn));
    } else {
      server.lost = ["saved"];
      await save();
      server.lost = [];
    }
    await settle();
    const above = await openAbove();
    await edit(above.upper, "other");
    // Another device changes the same one, and the phone reads that.
    server.scene = server.scene.map((e) => (e.id === "other" ? { ...e, version: 3 } : e));
    await reread();
    await act(async () => sketchPool.lost(above.upper.id));
    await above.back();
    expect((await reopen()).versions()).toEqual(["other@2", "saved@3"]);
  },
);
