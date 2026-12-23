// @vitest-environment jsdom
import { act, createContext, createElement as h, useCallback, useContext, useEffect, useLayoutEffect, useSyncExternalStore, type Context, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { appendFileSync } from "node:fs";
import { afterEach, beforeEach, it, vi } from "vitest";
import { sketchPool } from "../pages/editorPool";
import { ServerError } from "../server/client";
import { createOpenWorkspace } from "../server/openWorkspace";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { createReadCache } from "../server/workspaceData";
import { ServerSketch } from "./ServerSketch";
import { createSketchDrafts } from "./sketchDrafts";

const MODE = process.env.FUZZ_MODE ?? "real"; // real | delay
const DEPTH = Number(process.env.FUZZ_DEPTH ?? 2);
const RENAME = process.env.FUZZ_RENAME === "1";
const SEEDS = Number(process.env.FUZZ_SEEDS ?? 500);
const FROM = Number(process.env.FUZZ_FROM ?? 1);
const TRACE = process.env.FUZZ_TRACE === "1";
const OUT = process.env.FUZZ_OUT!;
const NOSAVEERR = process.env.FUZZ_SIMPLE === "1";

type Any = any;
const world = vi.hoisted(() => ({
  open: null as Any, signIn: null as Any, sketchDrafts: null as Any,
  front: { place: 0, runs: new Set<() => void>() }, Place: null as Any,
  paths: {} as Record<number, string>, guards: {} as Record<number, Any>, saves: {} as Record<number, Any>,
  retries: {} as Record<number, Any>, prompts: [] as Any[], pages: [] as Any[], log: [] as string[], rnd: null as Any, refusals: 0,
}));
const log = (s: string) => world.log.push(`${Date.now() % 1e7} ${s}`);
const STROKE = { type: "freedraw", version: 1, versionNonce: 7, isDeleted: false };

class Page {
  loaded = false; turn: number | null = null; server = new Set<string>(); strokes: Any[] = []; timer: Any = null; pending: number[] = [];
  /** Whether its frames still run when covered (during the transition). */
  constructor(readonly id: number, readonly place: number) {
    setTimeout(() => this.say({ kind: "started" }), world.rnd.pick([0, 0, 50, 400]));
  }
  alive() { return sketchPool.state().editors.some((e) => e.id === this.id); }
  say(m: Any) { sketchPool.message(this.id, JSON.stringify(m)); }
  dirty() { return this.strokes.length > 0; }
  draft() { return { elements: this.strokes, base: Object.fromEntries(this.strokes.map((e) => [e.id, null])) }; }
  keep() { if (this.timer || this.turn === null) return; this.timer = setTimeout(() => { this.timer = null; if (!this.alive()) return; log(`p${this.id}@${this.place} post ${this.ids()} t${this.turn}`); this.say({ kind: "draft", turn: this.turn, ...this.draft() }); }, 500); }
  ids() { return this.strokes.map((e) => e.id).join(","); }
  hangs = MODE === "hang" && world.rnd.chance(0.6);
  collect(token: number) {
    if (this.hangs && world.front.place !== this.place) { log(`p${this.id}@${this.place} will not answer`); world.refusals++; return; }
    const answer = () => { if (!this.alive()) return; log(`p${this.id}@${this.place} collected ${this.ids()}`); this.say({ kind: "collected", token, ...this.draft() }); };
    if (MODE === "delay" || MODE === "hang") { setTimeout(answer, world.rnd.pick(MODE === "hang" ? [16, 100, 100, 1500] : [16, 16, 300, 1500, 4000, 6000])); return; }
    // An animation frame: soon in front or during the push, else once in front again.
    if (world.front.place === this.place || world.rnd.chance(0.5)) setTimeout(answer, 16);
    else { const run = () => { if (world.front.place !== this.place) return; world.front.runs.delete(run); setTimeout(answer, 16); }; world.front.runs.add(run); }
  }
  injectJavaScript(script: string) {
    if (!this.alive()) return;
    const token = /Collect\?\.\((\d+)\)/.exec(script)?.[1];
    if (token) this.collect(Number(token));
    const m = /(Load|ApplySaved|Refresh)\?\.\((.*)\); true;$/.exec(script);
    if (!m) return;
    const next = JSON.parse(m[2]!);
    const server = new Set<string>(next.elements.map((e: Any) => e.id));
    if (m[1] === "Refresh" && this.dirty()) {
      if (this.strokes.some((e) => !server.has(e.id))) { this.say({ kind: "dirty", dirty: true, conflicts: 0 }); return; }
      this.strokes = [];
    } else if (m[1] !== "Refresh") this.strokes = (next.draft?.elements ?? []).filter((e: Any) => !server.has(e.id));
    this.server = server; this.turn = next.turn; this.loaded = true;
    log(`p${this.id}@${this.place} ${m[1]} draft=${this.ids()} server=${[...server]} t${this.turn}`);
    if (m[1] === "Load") this.say({ kind: "painted" });
    this.say({ kind: "dirty", dirty: this.dirty(), conflicts: 0 });
    this.keep();
  }
  draw(id: string) { this.strokes = [...this.strokes, { ...STROKE, id }]; this.say({ kind: "dirty", dirty: true }); this.keep(); }
}

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: (_t: string, _b: string, buttons: Any) => world.prompts.push(buttons) },
  Platform: { OS: "ios" }, StyleSheet: { create: (s: unknown) => s }, useColorScheme: () => "light",
  View: ({ children, pointerEvents }: Any) => h("div", { "data-touches": pointerEvents }, children),
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: {} }));
vi.mock("react-native-teleport", () => ({
  PortalHost: ({ name }: { name: string }) => {
    const place = useContext(world.Place as Context<number>);
    useLayoutEffect(() => {
      const page = new Page(Number(name.split("-").at(-1)), place);
      world.pages.push(page);
      return sketchPool.attach(page.id, (s) => page.injectJavaScript(s));
    }, [name]);
    return null;
  },
}));
let uuid = 0;
vi.mock("expo-crypto", () => ({ randomUUID: () => `r${++uuid}` }));
vi.mock("expo-router", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("div", null, children);
  const usePlace = () => useContext(world.Place as Context<number>);
  const Button = ({ onPress }: Any) => { world.saves[usePlace()] = onPress; return null; };
  const useIsFocused = () => { const place = usePlace(); return useSyncExternalStore((run) => (world.front.runs.add(run), () => void world.front.runs.delete(run)), () => world.front.place === place); };
  return {
    Stack: { Screen: () => null, Toolbar: Object.assign(Pass, { Button, Menu: Object.assign(() => null, {}), View: Pass }) },
    useIsFocused,
    useFocusEffect: (run: () => void) => { const f = useIsFocused(); useEffect(() => (f ? run() : undefined), [f, run]); },
    useLocalSearchParams: () => ({ path: world.paths[usePlace()], workspace: "home" }),
    usePreventRemove: (on: boolean, ask: Any) => { world.guards[usePlace()] = { on, ask }; },
    useRouter: () => ({}),
  };
});
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => { const { data } = useSyncExternalStore(world.open.subscribe, world.open.state) as Any; return { data, sketchDrafts: world.sketchDrafts }; },
  useSignIn: () => world.signIn,
}));
vi.mock("../icons", () => ({}));
vi.mock("../AndroidHeader", () => ({}));
vi.mock("../chats/Workspaces", () => ({ useShownWorkspaces: () => ({ current: null }) }));
vi.mock("../home/FileNameSheet", () => ({ useFileLifecycle: () => ({ deletingPath: null }) }));
vi.mock("../notices/Toast", () => ({ useShowToast: () => () => {} }));
vi.mock("../pages/editorFile", () => ({ isOutOfSpace: () => false }));
vi.mock("../pages/pageParts", () => ({ PageLoading: () => null, pageStyles: {}, Strip: ({ text }: Any) => h("p", null, text) }));
vi.mock("../server/phoneShareLinks", () => ({}));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../workspace/ListStates", () => ({
  NoWorkspace: () => null,
  ScreenFailure: ({ text, onRetry }: Any) => { world.retries[useContext(world.Place as Context<number>)] = onRetry ?? null; return h("p", { "data-failure": "1" }, text); },
  useWorkspaceGap: () => null,
}));
vi.mock("../workspace/useView", () => ({
  useKeptContentProblem: () => null, useProblemText: () => () => "",
  useView: (view: Any) => {
    const data = world.open.state().data as Any;
    const subscribe = useCallback((run: () => void) => data.subscribe(view, run), [data, view]);
    return { retry: () => void data.refresh(view), state: useSyncExternalStore(subscribe, () => data.state(view)) };
  },
}));
vi.mock("./sketchFile", () => ({ cachedSketchHtmlUri: () => "file://sketch", sketchHtmlUri: async () => "file://sketch" }));

const PLACE = createContext(0);
world.Place = PLACE;
const settle = async (ms = 0) => { let left = ms; do { const step = Math.min(left, left > 1000 ? 100 : 20); await act(() => vi.advanceTimersByTimeAsync(step)); left -= step; } while (left > 0); };

function random(seed: number) {
  let a = seed * 2654435761;
  const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, chance: (p: number) => next() < p, pick: <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

interface Screen { place: number; el: HTMLElement; root: ReturnType<typeof createRoot> }
let stack: Screen[];
let disk: KeptDisk;
let server: { elements: Any[]; renamed: boolean };

async function launch() {
  for (const s of [...stack].reverse()) await act(async () => s.root.unmount());
  stack = [];
  disk.crash();
  const rnd = world.rnd;
  const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((ok, no) => {
    const t = setTimeout(ok, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); no(new Error("aborted")); });
  });
  const client = {
    async send(_m: string, url: string, read: Any, body: Any, opts?: Any) {
      const signal = opts?.signal as AbortSignal | undefined;
      const scene = () => ({ ok: true, path: body.path, objectId: "sketch", elements: server.elements, appState: {}, files: {}, missingAssets: 0 });
      const gone = server.renamed && body.path !== "Renamed.excalidraw";
      if (url.endsWith("/saveSketch")) {
        const kind = NOSAVEERR ? "ok" : rnd.pick(["ok", "ok", "ok", "down", "landed-then-down", "refused", "part"]);
        const ms = rnd.pick([0, 100, 1000, 3000]);
        log(`save ${kind} ${ms}ms ${body.elements.map((e: Any) => e.id)}`);
        await wait(ms / 2, signal);
        if (kind === "down") throw new ServerError("offline");
        if (kind === "refused" || gone) { await wait(ms / 2, signal); return read({ ok: true, result: { ok: false, refusal: "missing" } }); }
        const lost = kind === "part" ? body.elements.slice(-1).map((e: Any) => e.id) : [];
        const have = new Set(server.elements.map((e) => e.id));
        server.elements = [...server.elements, ...body.elements.filter((e: Any) => !have.has(e.id) && !lost.includes(e.id))];
        await wait(ms / 2, signal);
        if (kind === "landed-then-down") throw new ServerError("offline");
        return read({ ok: true, result: { ...scene(), lostElementIds: lost } });
      }
      if (!url.endsWith("/readSketch")) throw new ServerError("offline");
      const answer = gone ? { ok: false, refusal: "missing" } : scene();
      await wait(rnd.pick([0, 0, 100, 2000]), signal);
      if (rnd.chance(0.1)) throw new ServerError("offline");
      return read({ ok: true, cursor: "0.1.0", result: answer });
    },
  };
  world.signIn = { client, isCurrent: () => true, origin: "https://example.test", userId: "someone" };
  const list = { state: () => ({ status: "ready", workspaces: [{ workspaceId: "home", name: "home", canOpen: true, role: "owner", showOnPhone: true }] }), subscribe: () => () => {}, reload() {}, setShowOnPhone() {} };
  world.sketchDrafts = createSketchDrafts({ store: disk.launch(), held: () => false });
  world.open = createOpenWorkspace({ signIn: world.signIn, list: list as Any, cache: createReadCache() });
  await open(server.renamed ? "Renamed.excalidraw" : "Plan.excalidraw");
}
function inFront(place: number) { world.front.place = place; for (const run of [...world.front.runs]) run(); }
async function open(path: string) {
  const place = (stack.at(-1)?.place ?? 0) + 1;
  world.paths[place] = path; world.guards[place] = null; world.saves[place] = null; world.retries[place] = null;
  const el = document.createElement("div"); const root = createRoot(el);
  stack.push({ place, el, root });
  await act(async () => { inFront(place); root.render(h(PLACE.Provider, { value: place }, h(ServerSketch))); });
}
async function pop() {
  const top = stack.pop()!; const below = stack.at(-1)!;
  // One commit on the phone: the upper goes and the lower is focused.
  if (process.env.FUZZ_POP === "focus") { await act(async () => inFront(below.place)); await settle(world.rnd.pick([0, 20, 350])); await act(async () => top.root.unmount()); }
  else await act(async () => { top.root.unmount(); inFront(below.place); });
}
const pageOf = (place: number) => (world.pages as Page[]).filter((p) => p.place === place && p.alive()).at(-1);
const kept = () => disk.sql("SELECT draft FROM sketch_drafts").flatMap((r) => JSON.parse(String(r.draft)).elements.map((e: Any) => e.id)) as string[];

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  world.pages = []; world.prompts = []; world.log = []; world.front.runs.clear(); world.front.place = 0; stack = [];
  disk = keptDisk(); server = { elements: [], renamed: false };
});
afterEach(async () => {
  for (const s of [...stack].reverse()) await act(async () => s.root.unmount());
  vi.useRealTimers(); vi.unstubAllGlobals();
});

it.each(Array.from({ length: SEEDS }, (_, i) => FROM + i))("seed %i", async (seed) => {
  const rnd = (world.rnd = random(seed));
  const drawn: string[] = []; const discarded = new Set<string>();
  let n = 0; let covers = 0; let draws = 0; let unkeptDraws = 0; let nkSave = 0; let nkDiscard = 0; let nkLeave = 0; let returned = 0; world.refusals = 0; const killed = new Set<string>(); const bad: string[] = [];
  const only = () => { const h = new Set([...kept(), ...server.elements.map((e) => e.id)]); return (world.pages as Page[]).filter((p) => p.alive() && p.turn === null).flatMap((p) => p.strokes.map((e) => e.id)).filter((id) => !h.has(id)); };
  await launch();
  await settle(rnd.pick([0, 100, 3000]));
  const steps = 12 + Math.floor(rnd.next() * 24);
  for (let i = 0; i < steps; i += 1) {
    const top = stack.at(-1)!; const page = pageOf(top.place);
    const touches = top.el.querySelector("[data-touches]")?.getAttribute("data-touches") === "auto";
    const canDraw = page?.loaded && touches;
    const op = rnd.pick(["draw", "draw", "draw", "draw", "cover", "cover", "back", "back", "save", "save", "lost", "retry", "retry", "relaunch"]);
    if (op === "draw" && canDraw) { const id = `s${++n}`; draws += 1; drawn.push(id); if (page!.turn === null) unkeptDraws += 1; log(`draw ${id} on p${page!.id}@${top.place}`); await act(async () => page!.draw(id)); }
    else if (op === "cover" && stack.length < DEPTH) {
      covers += 1;
      if (RENAME && !server.renamed && rnd.chance(0.5)) { server.renamed = true; log("renamed"); }
      log("cover"); await open(server.renamed ? "Renamed.excalidraw" : "Plan.excalidraw");
    } else if (op === "back" && stack.length > 1) {
      const guard = world.guards[top.place];
      if (!guard?.on) { log("back"); await pop(); }
      else {
        const choice = rnd.pick(["save", "discard", "cancel"]);
        log(`back, asked: ${choice}`); const nk = page?.turn === null; const keptBefore = kept(); if (nk) { nkLeave++; if (choice === "discard") nkDiscard++; if (choice === "save") nkSave++; }
        let left = false; world.prompts = [];
        await act(async () => guard.ask({ repeat: () => void (left = true) }));
        const [cancel, save, discard] = world.prompts[0]!;
        if (choice === "discard") { for (const id of [...(page?.strokes.map((e) => e.id) ?? []), ...(page?.turn === null ? [] : kept())]) discarded.add(id); await act(async () => discard.onPress()); }
        else if (choice === "save") { await act(async () => save.onPress()); await settle(11000); }
        else cancel.onPress?.();
        await settle();
        if (nk && choice === "discard" && JSON.stringify(kept()) !== JSON.stringify(keptBefore)) bad.push("discard above changed kept");
        if (left) { const low = pageOf(stack.at(-2)!.place); const had = low?.strokes.map((e) => e.id) ?? []; log("left"); await pop(); if (nk) { returned++; await settle(200); const now = pageOf(stack.at(-1)!.place); const sv = new Set(server.elements.map((e) => e.id)); if (low?.alive() && now === low && had.some((id) => !sv.has(id) && !low.strokes.some((e) => e.id === id))) bad.push("lower lost its strokes on return"); } }
      }
    } else if (op === "save" && world.guards[top.place]?.on && touches) { log(`tap save@${top.place}`); if (page?.turn === null) nkSave++; await act(async () => { world.saves[top.place]?.(); if (rnd.chance(0.2)) world.saves[top.place]?.(); }); }
    else if (op === "lost" && page) { await settle(600); if (page.alive()) { if (page.turn === null) for (const e of page.strokes) killed.add(e.id); log(`lost p${page.id}`); await act(async () => sketchPool.lost(page.id)); } }
    else if (op === "retry" && top.el.querySelector("[data-failure]") && world.retries[top.place]) { log("try again"); await act(async () => world.retries[top.place]()); }
    else if (op === "relaunch" && rnd.chance(0.4)) { await settle(600); for (const id of only()) killed.add(id); log("relaunch"); await launch(); }
    else continue;
    await settle(MODE === "hang" && op === "cover" ? rnd.pick([100, 1000, 4990, 5200, 5200, 7500, 7500]) : rnd.pick([0, 16, 100, 400, 600, 1000, 3000]));
  }
  // Drain: go back to the bottom, saving or discarding, so every refusing canvas is returned to.
  for (let g = 0; stack.length > 1 && g < 30; g += 1) {
    await settle(rnd.pick([0, 100, 6000]));
    const top = stack.at(-1)!; const page = pageOf(top.place); const guard = world.guards[top.place];
    if (!guard?.on) { log("drain back"); await pop(); continue; }
    const discard = rnd.chance(0.3); const nk = page?.turn === null; world.prompts = []; let left = false;
    await act(async () => guard.ask({ repeat: () => void (left = true) }));
    if (discard) for (const id of [...(page?.strokes.map((e) => e.id) ?? []), ...(nk ? [] : kept())]) discarded.add(id);
    log(`drain ${discard ? "discard" : "save"} nk=${nk}`); if (nk) { nkLeave++; discard ? nkDiscard++ : nkSave++; }
    await act(async () => world.prompts[0]![discard ? 2 : 1].onPress()); await settle(11000);
    if (left) { await pop(); if (nk) returned++; }
  }
  await settle(12_000);
  const top = stack.at(-1)!;
  const before = world.pages.length;
  await settle(3_000);
  const churn = world.pages.length - before;
  const page = pageOf(top.place);
  const stuck = !page?.loaded && !top.el.querySelector("[data-failure]");
  log("end");
  const have = new Set([...kept(), ...server.elements.map((e) => e.id)]);
  const shown = new Set(stack.flatMap((s) => pageOf(s.place)?.strokes.map((e) => e.id) ?? []));
  const gone = drawn.filter((id) => !have.has(id) && !discarded.has(id) && !shown.has(id));
  const lost = gone.filter((id) => !killed.has(id));
  const killedLost = gone.filter((id) => killed.has(id));
  const onlyShown = drawn.filter((id) => !have.has(id) && !discarded.has(id) && shown.has(id));
  const frontNoKeep = page?.loaded && page.turn === null && stack.length === 1;
  appendFileSync(OUT, JSON.stringify({ seed, draws, covers, lost, stuck, churn, killedLost, onlyShown, bad, frontNoKeep, unkeptDraws, nkSave, nkDiscard, nkLeave, returned, refusals: world.refusals, ...(TRACE || killedLost.length || bad.length || onlyShown.length || lost.length || stuck || churn ? { log: world.log } : {}) }) + "\n");
});
