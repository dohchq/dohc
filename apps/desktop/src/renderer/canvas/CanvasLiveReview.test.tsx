// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppViewVisitor } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasLive } from "./CanvasLive";
import type { CanvasContext, Placement } from "./types";

const attempts: Array<() => void> = [];
const publishOwnerApp = vi.fn(async (_input: { action: string }) => ({
  kind: "localChecked",
  review: "changed",
  approval: null,
}));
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
  visitor: undefined as AppViewVisitor | undefined,
  viewAs: vi.fn(),
  viewId: "v-1",
  attach: vi.fn(),
  painted: true,
  framed: true,
  loading: false,
  relaunch: vi.fn(),
  liveReload: false,
  liveIssue: null,
  toggleLiveReload: vi.fn(() => new Promise<void>((resolve) => void attempts.push(resolve))),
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
  view.framed = true;
  view.state = { ...view.state, launch: 1, visitors: false };
  view.visitor = undefined;
  view.viewAs.mockClear();
  attempts.length = 0;
  view.toggleLiveReload.mockClear();
  publishOwnerApp.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("names the visitor in preview and hides the preview bar for the owner", async () => {
  view.state.visitors = true;
  const { rerender } = render(widget());
  await act(async () => {});
  expect(screen.queryByTestId("canvas-app-mode-bar")).toBeNull();

  view.visitor = "b";
  rerender(widget(false));
  expect(screen.getByText("Viewing as Visitor B")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Exit preview" }));
  expect(view.viewAs).toHaveBeenCalledWith(undefined);
});

it("doesn't check an app's source while live reload starts, then checks once it is off", async () => {
  const { rerender } = render(widget());
  await act(async () => {});
  expect(view.toggleLiveReload).toHaveBeenCalledOnce();
  expect(checks()).toBe(0);
  view.liveReload = true;
  await act(async () => attempts[0]!());
  expect(checks()).toBe(0);
  view.liveReload = false;
  rerender(widget(false));
  await act(async () => {});
  expect(checks()).toBe(1);
});

it("checks an app's source when live reload could not start", async () => {
  render(widget());
  await act(async () => {});
  expect(checks()).toBe(0);
  await act(async () => attempts[0]!());
  expect(checks()).toBe(1);
  expect(screen.getByRole("button", { name: "Review update" })).toBeTruthy();
});

it("offers the update for an app whose page never finishes loading", async () => {
  vi.useFakeTimers();
  view.framed = false;
  render(widget());
  await act(() => vi.advanceTimersByTimeAsync(9_999));
  expect(checks()).toBe(0);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(view.toggleLiveReload).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Review update" })).toBeTruthy();
});

it("keeps offering the update when an earlier launch's live reload answers late", async () => {
  vi.useFakeTimers();
  const { rerender } = render(widget());
  view.framed = false;
  view.state = { ...view.state, launch: 2 };
  rerender(widget(false));
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.getByRole("button", { name: "Review update" })).toBeTruthy();
  await act(async () => attempts[0]!());
  expect(screen.getByRole("button", { name: "Review update" })).toBeTruthy();
});
