// @vitest-environment jsdom
import { act, createElement as h, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AgentStateLabel } from "./AgentStateLabel";
import type { AgentState } from "./agentState";

const world = vi.hoisted(() => ({ entered: 0, claimed: 0, beats: 0, app: "active" }));

vi.mock("react-native", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("span", null, children);
  return {
    AppState: {
      get currentState() {
        return world.app;
      },
    },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Pass,
    View: Pass,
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
  const stores = { agents: { claim } };
  return { useAccountStores: () => stores };
});

let close = async () => {};
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  Object.assign(world, { entered: 0, claimed: 0, beats: 0, app: "active" });
});

async function label() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const screen = document.createElement("div");
  const root = createRoot(screen);
  close = () => act(async () => root.unmount());
  return {
    screen,
    show: (state: AgentState | null) =>
      act(async () => root.render(state && h(AgentStateLabel, state))),
  };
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
  // Scrolled away and back, the same finish.
  await show(null);
  await show(done(2));
  expect(world.beats).toBe(2);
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
