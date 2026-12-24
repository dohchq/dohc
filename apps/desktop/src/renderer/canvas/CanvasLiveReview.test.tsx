// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasLive } from "./CanvasLive";
import type { CanvasContext, Placement } from "./types";

let settle: () => void;
const publishOwnerApp = vi.fn(async (_input: { action: string }) => ({ kind: "none" }));
const view = {
  state: {
    status: "open" as const,
    url: "http://127.0.0.1:41234/",
    partition: "persist:app-test",
    launch: 1,
    liveReload: true,
    autoUpdate: true,
    visitors: false,
    temporary: false,
  },
  viewId: "v-1",
  attach: vi.fn(),
  painted: true,
  framed: true,
  loading: false,
  relaunch: vi.fn(),
  liveReload: false,
  liveIssue: null,
  toggleLiveReload: vi.fn(() => new Promise<void>((resolve) => (settle = resolve))),
};

vi.mock("../AppView", () => ({ useAppView: () => view, AppViewBody: () => null }));
vi.mock("../bridge", () => ({
  bridge: () => ({
    getSitePackage: async () => ({ root: "apps/shop", title: "Shop" }),
    onLocalAppsChanged: () => () => {},
    onWorkspaceActivity: () => () => {},
    publishOwnerApp,
  }),
}));

const placement: Placement = {
  id: "p-1",
  source: { kind: "app", path: "apps/shop" },
  z: 1,
  bounds: { x: 0, y: 0, width: 480, height: 320 },
};
const ctx = { workspaceId: "w-1", open: vi.fn(), report: vi.fn() } as unknown as CanvasContext;
const widget = (focused = true) => (
  <WorkspaceSessionProvider workspaceId="w-1">
    <CanvasLive ctx={ctx} placement={placement} expanded={false} focused={focused} visible />
  </WorkspaceSessionProvider>
);
const checks = () =>
  publishOwnerApp.mock.calls.filter(([input]) => input.action === "checkLocal").length;

beforeEach(() => {
  view.liveReload = false;
  view.toggleLiveReload.mockClear();
  publishOwnerApp.mockClear();
});
afterEach(cleanup);

it("doesn't check an app's source while live reload starts, then checks once it is off", async () => {
  const { rerender } = render(widget());
  await act(async () => {});
  expect(view.toggleLiveReload).toHaveBeenCalledOnce();
  expect(checks()).toBe(0);
  view.liveReload = true;
  await act(async () => settle());
  expect(checks()).toBe(0);
  view.liveReload = false;
  rerender(widget(false));
  await act(async () => {});
  expect(checks()).toBe(1);
});

it("checks an app's source when live reload could not start", async () => {
  render(widget());
  await act(async () => settle());
  expect(checks()).toBe(1);
});
