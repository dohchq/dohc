// @vitest-environment jsdom
import {
  act,
  createElement as h,
  useEffect,
  useImperativeHandle,
  type ReactNode,
  type Ref,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AgentStateLabel } from "./AgentStateLabel";
import { NO_FACTS, type AgentFacts, type AgentState } from "./agentState";
import { useAgentStates, useWatchAgents } from "./useAgentStates";

const world = vi.hoisted(() => ({
  entered: 0,
  claimed: 0,
  beats: 0,
  app: "active",
  /** Where the label is in a window 800 high. */
  top: 100,
  facts: null as unknown,
  listeners: new Set<() => void>(),
}));

vi.mock("react-native", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("span", null, children);
  type Measured = (x: number, y: number, width: number, height: number) => void;
  const View = ({ children, ref }: { children?: ReactNode; ref?: Ref<unknown> }) => {
    useImperativeHandle(ref, () => ({
      measureInWindow: (then: Measured) => then(0, world.top, 100, 20),
    }));
    return h("span", null, children);
  };
  return {
    Dimensions: { get: () => ({ height: 800 }) },
    AppState: {
      get currentState() {
        return world.app;
      },
    },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Pass,
    View,
  };
});
vi.mock("react-native-reanimated", () => {
  class Keyframe {
    duration = () => this;
    reduceMotion = () => this;
  }
  // Reanimated reads `entering` as a view mounts, and never again.
  const Moving = ({ children, entering }: { children?: ReactNode; entering?: unknown }) => {
    useEffect(() => void (entering && (world.entered += 1)), []);
    return h("span", null, children);
  };
  return {
    default: { View: Moving },
    Keyframe,
    ReduceMotion: {},
    useReducedMotion: () => false,
  };
});
vi.mock("../icons", () => ({ CircleCheck: () => h("i", null, "\u2713") }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../haptics", () => ({ haptics: { finished: () => (world.beats += 1) } }));
vi.mock("../account/AccountProvider", () => {
  const claim = (finish: number) => {
    if (finish <= world.claimed) return false;
    world.claimed = finish;
    return true;
  };
  const agents = {
    claim,
    unclaimed: (finish: number) => finish > world.claimed,
    facts: () => world.facts,
    subscribe(listener: () => void) {
      world.listeners.add(listener);
      return () => void world.listeners.delete(listener);
    },
    want: () => () => undefined,
    watch: () => () => undefined,
  };
  const stores = { agents };
  return { useAccountStores: () => stores };
});

let close = async () => {};
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  Object.assign(world, { entered: 0, claimed: 0, beats: 0, app: "active", top: 100 });
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const screen = document.createElement("div");
  const root = createRoot(screen);
  close = () => act(async () => root.unmount());
  return { screen, render: (node: ReactNode) => act(async () => root.render(node)) };
}

async function label() {
  const { screen, render } = await mount();
  return { screen, show: (state: AgentState | null) => render(state && h(AgentStateLabel, state)) };
}

const working: AgentState = { kind: "working", name: "Nova", text: "is working" };
const done = (finish: number): AgentState => ({
  kind: "done",
  name: "Nova",
  text: "is done",
  finish,
});

it("brings the check in with one beat, straight from working or after a gap", async () => {
  const { screen, show } = await label();
  await show(working);
  await show(done(1));
  expect(screen.textContent).toBe("\u2713Novais done");
  expect(world).toMatchObject({ entered: 1, beats: 1 });
  await show(done(1));
  expect(world).toMatchObject({ entered: 1, beats: 1 });
  await show(null);
  await show(done(2));
  expect(world).toMatchObject({ entered: 2, beats: 2 });
  // Folded away and back, the same finish.
  await show(null);
  await show(done(2));
  expect(world).toMatchObject({ entered: 2, beats: 2 });
  // Another, straight after.
  await show(done(3));
  expect(world).toMatchObject({ entered: 3, beats: 3 });
});

it("has no beat while the app isn't in the foreground, or once it's back", async () => {
  const { show } = await label();
  world.app = "inactive";
  await show(done(1));
  world.app = "active";
  await show(null);
  await show(done(1));
  expect(world.beats).toBe(0);
});

it("has no beat for a row a list draws past its edges", async () => {
  const { show } = await label();
  for (const top of [-40, 800, 1_200]) {
    world.top = top;
    await show(null);
    await show(done(1));
    expect(world.beats, String(top)).toBe(0);
  }
  world.top = 780;
  await show(null);
  await show(done(1));
  expect(world.beats).toBe(1);
});

/** A chat list with a row for each thread. */
function List({ visible, threads }: { visible: boolean; threads: string[] }) {
  const agentsIn = useAgentStates(visible);
  return threads.map((thread) => {
    const state = agentsIn([thread]);
    return state && h(AgentStateLabel, { key: thread, ...state });
  });
}

function Conversation({ visible, threads }: { visible: boolean; threads: ReadonlySet<string> }) {
  useWatchAgents(visible, threads);
  return null;
}

it("plays a finish from the screen on top only, and says it once back to the one that shows it", async () => {
  const finishes = (thread: string, finish: number) =>
    act(async () => {
      const facts: AgentFacts = {
        ...NO_FACTS,
        done: new Map([[thread, { agentId: "nova", name: "Nova", finish }]]),
      };
      world.facts = facts;
      for (const listener of world.listeners) listener();
    });
  world.facts = NO_FACTS;
  const { screen, render } = await mount();
  const [a, b] = [new Set(["t-a"]), new Set(["t-b"])];
  const stack = (top: "list" | "a" | "b") => [
    h(List, { key: "list", visible: top === "list", threads: ["t-a", "t-b"] }),
    top !== "list" && h(Conversation, { key: "a", visible: top === "a", threads: a }),
    top === "b" && h(Conversation, { key: "b", visible: true, threads: b }),
  ];
  // In b, over a, over the list: a job in a finishes where nothing shows it.
  await render(stack("b"));
  await finishes("t-a", 1);
  expect(world).toMatchObject({ entered: 0, beats: 0 });
  expect(screen.textContent).toBe("");
  await finishes("t-b", 2);
  expect(world.beats, "the reply is on screen").toBe(1);
  await finishes("t-a", 3);
  expect(world.beats).toBe(1);
  // Back at the list while it still says so.
  await render(stack("list"));
  expect(screen.textContent).toBe("\u2713Novais done");
  expect(world).toMatchObject({ entered: 1, beats: 2 });
});
