// @vitest-environment jsdom
import { workspaceWords } from "@dohc/interface-words/workspace";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServerClient } from "../server/client";
import { testServer, type Answer } from "../server/testServer";
import { SearchScreen } from "./SearchScreen";

// A large home takes minutes to get ready, so the phone locks or shows another app during the wait.

const world = vi.hoisted(() => ({
  stores: null as unknown,
  signIn: null as unknown,
  app: "active",
  listeners: new Set<() => void>(),
  type: (_text: string) => {},
}));

vi.mock("react-native", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("div", null, children);
  return {
    ActivityIndicator: () => null,
    AppState: {
      get currentState() {
        return world.app;
      },
      addEventListener: (_: string, listener: () => void) => {
        world.listeners.add(listener);
        return { remove: () => world.listeners.delete(listener) };
      },
    },
    Platform: { OS: "ios" },
    ScrollView: Pass,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Pass,
    TextInput: ({ onChangeText }: { onChangeText: (text: string) => void }) => {
      world.type = onChangeText;
      return null;
    },
    View: Pass,
  };
});
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => h("div", null, children),
  KeyboardController: {},
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useIsFocused: () => true,
  useRouter: () => ({}),
}));
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => world.stores,
  useSignIn: () => world.signIn,
}));
vi.mock("../account/ProblemLine", () => ({
  ProblemLine: ({ text }: { text: string }) => h("p", null, text),
}));
vi.mock("../canvas/CanvasSession", () => ({ useCanvasSession: () => ({ home: null }) }));
vi.mock("../canvas/connected/model", () => ({ canvasNames: () => ({}), folderName: () => "" }));
vi.mock("../icons", () => ({ Search: () => null, X: () => null }));
vi.mock("../KindGlyph", () => ({ KindGlyph: () => null }));
vi.mock("../notices/ActionPill", () => ({ ActionPill: () => null }));
vi.mock("../server/workspaceData", () => ({ views: {} }));
vi.mock("../SpringPressable", () => ({ SpringPressable: () => null }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../touch", () => ({ TOUCH: 44, ripple: () => null }));
vi.mock("../useRowPress", () => ({
  RowPressable: ({ children }: { children?: ReactNode }) => h("div", null, children),
}));
vi.mock("../workspace/fileRoute", () => ({}));
vi.mock("../workspace/ListStates", () => ({
  EmptyLine: () => null,
  NoWorkspace: () => null,
  useHeld: () => false,
}));

const preparing: Answer = { status: 200, body: { ok: true, preparing: true } };
const results = [{ path: "plan.md", title: "Lisbon plan", snippet: "" }];
const ready = { ok: true, results, indexBuilding: false, truncated: false, complete: true };
const found: Answer = { status: 200, body: { ok: true, result: ready, cursor: "0.1.1" } };

let close = async () => {};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  world.app = "active";
});
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const type = (text: string) => act(async () => world.type(text));
const turn = (app: "active" | "inactive" | "background") =>
  act(async () => {
    world.app = app;
    world.listeners.forEach((run) => run());
  });

async function openSearch(...answers: Answer[]) {
  const server = testServer();
  const path = (id: string) => `/sync/${id}/ops/searchWorkspace?preparing=1`;
  server.on("POST", path("trip"), ...answers);
  server.on("POST", path("work"), ...answers);
  const client = createServerClient({
    origin: server.origin,
    token: "token",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });
  world.signIn = { client, isCurrent: () => true };
  const open = (workspaceId: string, instance: number) => {
    world.stores = { data: { workspaceId, instance, isOpen: () => true } };
  };
  open("trip", 1);
  const screen = document.createElement("div");
  const root = createRoot(screen);
  close = () => act(async () => root.unmount());
  const render = () => act(async () => root.render(h(SearchScreen, { key: "search" })));
  await render();
  const asked = () => server.calls.map((call) => (call.body as { query: string }).query);
  return { screen, server, asked, open, render };
}

it("stops asking while the app is away, and finishes by itself on return", async () => {
  const s = await openSearch(preparing, found);
  await type("plan");
  await pass(300);
  expect(s.screen.textContent).toBe(workspaceWords.searchPreparing);
  await turn("background");
  await pass(60_000);
  expect(s.asked()).toEqual(["plan"]);
  expect(s.screen.textContent).toBe(workspaceWords.searchPreparing);
  await turn("active");
  await pass(300);
  expect(s.asked()).toEqual(["plan", "plan"]);
  expect(s.screen.textContent).toContain("Lisbon plan");

  await turn("background");
  await turn("active");
  await pass(5_000);
  expect(s.asked(), "results already shown aren't searched again").toHaveLength(2);
  expect(s.screen.textContent).toContain("Lisbon plan");
});

it("sends nothing for words typed just before the app goes away, and asks once on return", async () => {
  const waiting = await openSearch(preparing, found);
  await type("plan");
  await pass(300);
  await type("plans");
  await turn("background");
  await pass(60_000);
  expect(waiting.asked()).toEqual(["plan"]);
  await turn("active");
  await pass(5_000);
  expect(waiting.asked()).toEqual(["plan", "plans"]);
  await close();

  const first = await openSearch(found);
  await type("plan");
  await turn("inactive");
  await turn("active");
  await pass(5_000);
  expect(first.asked()).toEqual(["plan"]);
});

it("asks for the latest words on return, though the words before them were answered meanwhile", async () => {
  const s = await openSearch(preparing, found);
  await type("plan");
  await pass(1_100);
  await type("plans");
  // The wait for "plan" asks again, and would be answered, before "plans" is sent.
  await pass(150);
  await turn("background");
  await turn("active");
  await pass(300);
  expect(s.asked()).toEqual(["plan", "plans"]);
  expect(s.screen.textContent).toContain("Lisbon plan");
});

it("asks a workspace opened while the app was away only on return, and once", async () => {
  const s = await openSearch(preparing, found);
  await type("plan");
  await pass(300);
  await turn("background");
  s.open("work", 2);
  await s.render();
  await pass(5_000);
  expect(s.server.calls).toHaveLength(1);
  await turn("active");
  await pass(300);
  expect(s.server.calls.map((call) => call.path.split("/")[2])).toEqual(["trip", "work"]);
});
