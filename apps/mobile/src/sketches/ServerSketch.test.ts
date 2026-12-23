// @vitest-environment jsdom
import { workspaceWords } from "@dohc/interface-words/workspace";
import {
  act,
  createContext,
  createElement as h,
  useCallback,
  useContext,
  useLayoutEffect,
  useSyncExternalStore,
  type Context,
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

const STROKE = { type: "freedraw", version: 1, versionNonce: 7, isDeleted: false };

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
    this.say({ kind: "dirty", dirty: this.strokes.length > 0, conflicts: 0 });
  }
  draft(): SketchDraft {
    return {
      elements: this.strokes,
      base: Object.fromEntries(this.strokes.map((each) => [each.id, null])),
    };
  }
  draw(id: string) {
    this.strokes = [...this.strokes, { ...STROKE, id }];
    this.say({ kind: "dirty", dirty: true });
    this.postDraft(this.handed?.turn ?? null);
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
}

const world = vi.hoisted(() => ({
  open: null as unknown,
  objectId: undefined as string | undefined,
  signIn: null as unknown,
  sketchDrafts: null as unknown,
  pages: [] as unknown[],
  prompts: [] as { text: string; onPress?: () => void }[][],
  guard: { on: false, ask: (_event: { repeat(): void }) => {} },
  path: "",
  /** The screen in front, and what hears of a change. */
  front: { place: 0, runs: new Set<() => void>() },
  Place: null as unknown,
  save: null as (() => void) | null,
  retry: null as (() => void) | null,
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
    useIsFocused: () => {
      const place = useContext(world.Place as Context<number>);
      return useSyncExternalStore(
        (run) => (world.front.runs.add(run), () => void world.front.runs.delete(run)),
        () => world.front.place === place,
      );
    },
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
  Strip: ({ text }: { text: string }) => h("p", null, text),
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
  elements: Stroke[];
  lost: string[];
  saved: string[][];
  saving?: Promise<void>;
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
  server = { objectId: "sketch", elements: [], lost: [], saved: [] };
  world.objectId = undefined;
  world.pages = [];
  world.prompts = [];
  world.path = "Plan.excalidraw";
});
afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** One run of the app, open at the sketch, with its web view loaded unless `load` is false. */
async function launch(load = true): Promise<Page> {
  await unmount?.();
  disk.crash();
  shown = true;
  listeners = new Set();
  const client = {
    async send(_method: string, url: string, read: (body: unknown) => unknown, body: unknown) {
      const scene = {
        ok: true,
        path: "Plan.excalidraw",
        objectId: server.objectId,
        elements: server.elements,
        appState: {},
        files: {},
        missingAssets: 0,
        ...(server.readOnly ? { readOnly: true } : {}),
      };
      if (url.endsWith("/saveSketch")) {
        const { elements } = body as { elements: Stroke[] };
        server.saved.push(elements.map((each) => each.id));
        await server.saving;
        return read({ ok: true, result: { ...scene, lostElementIds: server.lost } });
      }
      if (!url.endsWith("/readSketch")) throw new Error(`Not in this test: ${url}`);
      await server.slow;
      if (server.down) throw new ServerError("offline");
      const result = server.refusal ? { ok: false, refusal: server.refusal } : scene;
      return read({ ok: true, cursor: "0.1.0", result });
    },
  } as unknown as ServerClient;
  const signIn = {
    client,
    isCurrent: () => true,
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
  world.sketchDrafts = createSketchDrafts({ store: disk.launch(), held: () => false });
  world.open = createOpenWorkspace({ signIn, list, cache: createReadCache() });
  await mount();
  if (load) return page();
  await settle();
  return world.pages.at(-1) as Page;
}

const PLACE = createContext(0);
world.Place = PLACE;
/** Puts a screen in front, as the navigator does. */
function inFront(place: number) {
  world.front.place = place;
  for (const run of world.front.runs) run();
}

/** Opens the sketch in front of what is open. */
async function mount() {
  screen = document.createElement("div");
  const root = createRoot(screen);
  unmount = () => act(async () => root.unmount());
  const place = world.front.place + 1;
  await act(async () => {
    inFront(place);
    root.render(h(PLACE.Provider, { value: place }, h(ServerSketch)));
  });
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

it("restores unsaved changes after the app closes", async () => {
  await draw(await launch(), "stroke");
  expect((await launch()).ids()).toEqual(["stroke"]);
});

it("lets saved changes go, even when the page posts them late", async () => {
  const first = await launch();
  await draw(first, "stroke");
  const before = { turn: first.handed!.turn, strokes: first.strokes };
  await save();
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

it("keeps trying to write them without another change", async () => {
  const first = await launch();
  disk.failWrites = /sketch_drafts/;
  await draw(first, "stroke");
  expect(kept()).toEqual([]);
  disk.failWrites = null;
  await settle(5_000);
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
});

it("discards them for good even if the phone couldn't write at that moment", async () => {
  const first = await launch();
  await draw(first, "stroke");
  disk.failWrites = /sketch_drafts/;
  await act(async () => world.guard.ask({ repeat() {} }));
  await act(async () => world.prompts[0]!.at(-1)!.onPress!());
  await unmount?.();
  unmount = null;
  disk.failWrites = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(kept()).toEqual([]);
});

/** The same file opened again above the sketch on screen. Returns its page and the way back. */
async function openAbove(load = true) {
  const below = { unmount: unmount!, screen, place: world.front.place };
  await mount();
  const above = unmount!;
  const back = async () => {
    await above();
    ({ unmount, screen } = below);
    await act(async () => inFront(below.place));
    await settle();
  };
  return { upper: load ? await page() : (world.pages.at(-1) as Page), back };
}

it("hands its strokes to the same file opened above it, and takes them back with the newer ones", async () => {
  const lower = await launch();
  // Drawn as the other one opened: the page hasn't posted it yet.
  lower.strokes = [{ ...STROKE, id: "stroke" }];
  await act(async () => lower.say({ kind: "dirty", dirty: true }));
  // Renamed on another device since.
  world.path = "Renamed.excalidraw";
  const { upper, back } = await openAbove();
  expect(upper.ids()).toEqual(["stroke"]);
  expect(sketchPool.state().editors.map(({ id }) => id)).toEqual([upper.id]);
  await act(async () => lower.postDraft(lower.handed!.turn));
  await draw(upper, "newer");
  await act(async () => sketchPool.lost(upper.id));
  await back();
  const again = await page();
  expect(again.id).not.toBe(lower.id);
  expect(again.ids()).toEqual(["stroke", "newer"]);
  expect(kept()).toEqual([["sketch", ["stroke", "newer"]]]);
});

it("keeps what was drawn above a Save that was under way", async () => {
  const lower = await launch();
  await draw(lower, "stroke");
  let answer = () => {};
  server.saving = new Promise((resolve) => (answer = resolve));
  await live(() => world.save?.());
  const { upper, back } = await openAbove();
  await draw(upper, "newer");
  answer();
  await settle();
  expect(kept()).toEqual([["sketch", ["stroke", "newer"]]]);
  await act(async () => sketchPool.lost(upper.id));
  await back();
  expect((await page()).ids()).toEqual(["stroke", "newer"]);
});

it("shows what the one above it saved", async () => {
  const lower = await launch();
  await draw(lower, "stroke");
  const { upper, back } = await openAbove();
  expect(upper.ids()).toEqual(["stroke"]);
  server.elements = [...upper.strokes];
  await save();
  expect(kept()).toEqual([]);
  await back();
  const again = await page();
  expect((again.refreshed ?? again.handed)!.elements.map(({ id }) => id)).toEqual(["stroke"]);
  expect(again.ids()).toEqual([]);
  expect(world.guard.on).toBe(false);
});

/** Holds back what the page answers when its canvas is collected. Returns its answers, to send later. */
function holdAnswers(on: Page) {
  const say = on.say.bind(on);
  const held: Record<string, unknown>[] = [];
  vi.spyOn(on, "say").mockImplementation((message) =>
    message.kind === "collected" ? void held.push(message) : say(message),
  );
  return () => {
    vi.mocked(on.say).mockRestore();
    for (const message of held) on.say(message);
  };
}

it("keeps its canvas when the one above it closes before its strokes are handed over", async () => {
  const lower = await launch();
  await draw(lower, "stroke");
  const answer = holdAnswers(lower);
  const { back } = await openAbove(false);
  await back();
  await act(async () => answer());
  await settle();
  expect(sketchPool.state().editors.map(({ id }) => id)).toEqual([lower.id]);
  await draw(lower, "later");
  expect(kept()).toEqual([["sketch", ["stroke", "later"]]]);
});

it("saves what it shows when Save is tapped before its strokes are handed over", async () => {
  const lower = await launch();
  lower.strokes = [{ ...STROKE, id: "stroke" }];
  await act(async () => lower.say({ kind: "dirty", dirty: true }));
  const answer = holdAnswers(lower);
  const { back } = await openAbove(false);
  await back();
  await live(() => world.save?.());
  await act(async () => answer());
  await settle();
  expect(server.saved).toEqual([["stroke"]]);
  expect(sketchPool.state().editors.map(({ id }) => id)).toEqual([lower.id]);
});

it("waits for a handover under way when the web view above is replaced", async () => {
  const lower = await launch();
  lower.strokes = [{ ...STROKE, id: "stroke" }];
  await act(async () => lower.say({ kind: "dirty", dirty: true }));
  const answer = holdAnswers(lower);
  const { upper, back } = await openAbove();
  await act(async () => sketchPool.lost(upper.id));
  await act(async () => world.retry?.());
  const again = await page();
  expect(again.handed).toBeNull();
  await act(async () => answer());
  await settle();
  expect(again.ids()).toEqual(["stroke"]);
  await draw(again, "newer");
  await act(async () => sketchPool.lost(again.id));
  await back();
  expect((await page()).ids()).toEqual(["stroke", "newer"]);
});

it("gives a canvas the whole wait each time it is covered", async () => {
  const lower = await launch();
  holdAnswers(lower);
  await (await openAbove(false)).back();
  await settle(4_900);
  lower.strokes = [{ ...STROKE, id: "stroke" }];
  await act(async () => lower.say({ kind: "dirty", dirty: true }));
  const { upper, back } = await openAbove();
  // Past the end of the first wait, the page posts the stroke.
  await settle(400);
  await act(async () => lower.postDraft(lower.handed!.turn));
  await settle(5_000);
  expect(kept()).toEqual([["sketch", ["stroke"]]]);
  expect(upper.ids()).toEqual(["stroke"]);
  await back();
});

it("pauses a canvas that doesn't answer, and puts its strokes together with those above it", async () => {
  const lower = await launch();
  lower.strokes = [{ ...STROKE, id: "stroke" }];
  await act(async () => lower.say({ kind: "dirty", dirty: true }));
  holdAnswers(lower);
  const { upper, back } = await openAbove();
  await settle(5_000);
  await draw(upper, "newer");
  await act(async () => lower.postDraft(lower.handed!.turn));
  await settle();
  expect(kept()).toEqual([["sketch", ["newer"]]]);
  await act(async () => sketchPool.lost(upper.id));
  vi.mocked(lower.say).mockRestore();
  await back();
  const again = await page();
  expect(again.id).not.toBe(lower.id);
  expect(again.ids().sort()).toEqual(["newer", "stroke"]);
  await save();
  expect(server.saved.map((ids) => [...ids].sort())).toEqual([["newer", "stroke"]]);
  expect(kept()).toEqual([]);
});

it("starts from what is kept when its canvas never answers", async () => {
  const lower = await launch();
  await draw(lower, "stroke");
  holdAnswers(lower);
  const { upper, back } = await openAbove();
  await settle(5_000);
  await draw(upper, "newer");
  await act(async () => sketchPool.lost(upper.id));
  await back();
  await settle(5_000);
  expect((await page()).ids()).toEqual(["stroke", "newer"]);
});

it("never writes over what was kept above it when it can't read that", async () => {
  const lower = await launch();
  await draw(lower, "stroke");
  holdAnswers(lower);
  const { upper, back } = await openAbove();
  await settle(5_000);
  await draw(upper, "newer");
  await act(async () => sketchPool.lost(upper.id));
  vi.mocked(lower.say).mockRestore();
  disk.failReads = /sketch_drafts/;
  await back();
  expect(lower.ids()).toEqual(["stroke"]);
  await save();
  expect(server.saved).toEqual([["stroke"]]);
  disk.failReads = null;
  expect(kept()).toEqual([["sketch", ["stroke", "newer"]]]);
});

it("keeps its canvas when what it shows can't be kept", async () => {
  disk.failReads = /sketch_drafts/;
  const lower = await launch();
  await draw(lower, "stroke");
  disk.failReads = null;
  const { upper, back } = await openAbove();
  expect(upper.ids()).toEqual([]);
  await draw(upper, "other");
  await act(async () => sketchPool.lost(upper.id));
  await back();
  expect(sketchPool.state().editors.map(({ id }) => id)).toEqual([lower.id]);
  expect(lower.ids()).toEqual(["stroke"]);
  expect(kept()).toEqual([["sketch", ["other"]]]);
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

it("says a sketch couldn't be read when only an earlier refusal is saved", async () => {
  server.refusal = "missing";
  await launch();
  server.down = true;
  await openFound();
  await settle();
  expect(screen.textContent).toBe(SKETCH_READ_FAILED);
});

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
  const reread = async () => {
    await act(async () =>
      openWorkspace().state().data!.invalidate(views.sketch("Plan.excalidraw")),
    );
    await settle();
  };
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
