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
import type { NoticeListState } from "../server/noticeStore";
import { NO_QUESTIONS } from "../server/openQuestions";
import type { OutboxState } from "../server/outbox";
import { AgentStateLabel } from "./AgentStateLabel";
import type { NoticeRecord } from "../server/notices";
import { createAgentStates, type AgentState, type AgentStates } from "./agentState";
import { Sight } from "./Sight";
import { useAgentStates, useWatchAgents } from "./useAgentStates";

const world = vi.hoisted(() => ({
  entered: 0,
  claimed: 0,
  beats: 0,
  app: "active",
  /** Where the label is in a window 800 high. */
  top: 100,
  /** Where the list it's in starts, 600 high, when it's in one. */
  list: 100,
  agents: null as AgentStates | null,
}));

vi.mock("react-native", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("span", null, children);
  type Measured = (x: number, y: number, width: number, height: number) => void;
  type Props = { children?: ReactNode; ref?: Ref<unknown>; collapsable?: false };
  const View = ({ children, ref, collapsable }: Props) => {
    useImperativeHandle(ref, () => ({
      measureInWindow: (then: Measured) =>
        collapsable === false ? then(0, world.list, 100, 600) : then(0, world.top, 100, 20),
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
  };
  const stores = { agents };
  const real = {
    get agents() {
      return world.agents;
    },
  };
  return { useAccountStores: () => (world.agents ? real : stores) };
});

let close = async () => {};
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  Object.assign(world, {
    entered: 0,
    claimed: 0,
    beats: 0,
    app: "active",
    top: 100,
    list: 100,
    agents: null,
  });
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

it("has no beat for a row past its list's edges, though still in the window", async () => {
  const { render } = await mount();
  const show = async (finish: number) => {
    await render(null);
    await render(h(Sight, null, h(AgentStateLabel, done(finish))));
  };
  for (const top of [15, 85, 700]) {
    world.top = top;
    await show(1);
    expect(world.beats, String(top)).toBe(0);
  }
  world.top = 100;
  await show(1);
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
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const none = () => () => undefined;
  let runs = ["t-a", "t-b", "t-a"].map((threadId, index) => ({
    runId: `r-${index + 1}`,
    threadId,
    messageId: "m-1",
    agentId: "nova",
    agentName: "Nova",
    leaseMs: 30_000,
  }));
  const over: NoticeRecord[] = [];
  world.agents = createAgentStates({
    workspaceId: "w1",
    scope: { origin: "https://dohc.test", accountId: "ana" },
    wakes: {
      wantRuns: none,
      runs: () => runs,
      recheckRuns: () => void (runs = runs.map((run) => ({ ...run }))),
      subscribe,
    },
    questions: { state: () => NO_QUESTIONS, subscribe, want: none, reread: () => 1 },
    notices: { state: () => ({ agentRuns: over }) as unknown as NoticeListState, subscribe },
    outbox: { state: () => null as unknown as OutboxState, subscribe },
  });
  const finishes = (run: string) =>
    act(async () => {
      runs = runs.filter((each) => each.runId !== run);
      over.push({
        workspaceId: "w1",
        target: { run },
        runResult: { outcome: "finished", askedBy: "owner" },
      } as unknown as NoticeRecord);
      for (const listener of [...listeners]) listener();
    });
  const { screen, render } = await mount();
  const [a, b] = [new Set(["t-a"]), new Set(["t-b"])];
  const stack = (top: "list" | "a" | "b") => [
    h(List, { key: "list", visible: top === "list", threads: ["t-a", "t-b"] }),
    top !== "list" && h(Conversation, { key: "a", visible: top === "a", threads: a }),
    top === "b" && h(Conversation, { key: "b", visible: true, threads: b }),
  ];
  // In b, over a, over the list: a job in a finishes where nothing shows it.
  await render(stack("b"));
  await finishes("r-1");
  expect(world).toMatchObject({ entered: 0, beats: 0 });
  expect(screen.textContent).toBe("Novais workingNovais working");
  await finishes("r-2");
  expect(world.beats, "the reply is on screen").toBe(1);
  await finishes("r-3");
  expect(world.beats).toBe(1);
  // Back at the list while it still says so of both: only the one nothing showed has its moment.
  await render(stack("list"));
  expect(screen.textContent).toBe("\u2713Novais done\u2713Novais done");
  expect(world).toMatchObject({ entered: 1, beats: 2 });
});
