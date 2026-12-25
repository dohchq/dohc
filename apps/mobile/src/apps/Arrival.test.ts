// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Arrival, type OnShown } from "./Arrival";

const world = vi.hoisted(() => ({
  beats: 0,
  app: "active",
  reduced: false,
  scale: { value: 1 as unknown },
  styles: [] as unknown[],
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return world.app;
    },
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children, style }: { children?: ReactNode; style: unknown[] }) => {
      world.styles = style.filter(Boolean);
      return h("div", null, children);
    },
  },
  useAnimatedStyle: () => "land",
  useReducedMotion: () => world.reduced,
  useSharedValue: () => world.scale,
  withSequence: (...steps: unknown[]) => steps,
  withSpring: (to: number) => to,
  withTiming: (to: number) => to,
}));
vi.mock("../haptics", () => ({ haptics: { finished: () => (world.beats += 1) } }));

let close = async () => {};
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  Object.assign(world, { beats: 0, app: "active", reduced: false, scale: { value: 1 } });
});

async function launch(approved: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  close = () => act(async () => root.unmount());
  let shown: OnShown = () => undefined;
  const children = (onShown: OnShown) => {
    shown = onShown;
    return null;
  };
  await act(async () => root.render(h(Arrival, { approved, children })));
  return (onTop = true) => act(async () => shown(onTop));
}

it("lands an app just approved once, with one beat", async () => {
  const shown = await launch(true);
  expect(world).toMatchObject({ beats: 0, scale: { value: 1 } });
  await shown();
  await shown();
  expect(world).toMatchObject({ beats: 1, scale: { value: [0.97, 1] } });
});

it("opens any other app with neither, and no transform on its view", async () => {
  await (
    await launch(false)
  )();
  expect(world).toMatchObject({ beats: 0, scale: { value: 1 }, styles: [{ flex: 1 }] });
});

it("moves nothing under Reduce Motion, and keeps its beat", async () => {
  world.reduced = true;
  await (
    await launch(true)
  )();
  expect(world).toMatchObject({ beats: 1, scale: { value: 1 }, styles: [{ flex: 1 }] });
});

it("arrives without the moment behind another screen or app, and doesn't save it for later", async () => {
  const covered = await launch(true);
  await covered(false);
  await covered();
  expect(world.beats).toBe(0);
  await close();
  const away = await launch(true);
  world.app = "inactive";
  await away();
  world.app = "active";
  await away();
  expect(world).toMatchObject({ beats: 0, scale: { value: 1 } });
});
