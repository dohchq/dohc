// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppViewVisitor } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasLive } from "./CanvasLive";
import { WidgetFrame } from "./WidgetSettings";
import type { CanvasContext, Placement } from "./types";

const mockView = {
  state: {
    status: "open" as const,
    url: "http://127.0.0.1:41234/",
    partition: "persist:app-test",
    launch: 1,
    liveReload: true,
    visitors: true,
  },
  viewId: "v-1",
  attach: vi.fn(),
  painted: true,
  loading: false,
  ownerPublicationId: "pub-1",
  reload: vi.fn(),
  stop: vi.fn(),
  relaunch: vi.fn(),
  openInBrowser: vi.fn(),
  navigate: vi.fn(),
  liveReload: false,
  liveIssue: null as { kind: "error" | "crashed"; message: string } | { kind: "review" } | null,
  toggleLiveReload: vi.fn(),
  visitor: undefined as AppViewVisitor | undefined,
  viewAs: vi.fn(),
};

let reviewStatus: { status: "changed" | "current" } | null = null;

vi.mock("../AppView", () => ({
  useAppView: () => mockView,
  AppViewBody: () => <div data-testid="mock-app-body" />,
}));

vi.mock("../OwnerAppPublication", () => ({
  OwnerAppReviewDialog: () => null,
  useReviewStatus: () => reviewStatus,
}));

vi.mock("../bridge", () => ({
  bridge: () => ({
    getSitePackage: vi.fn(async () => ({ root: "apps/shop", title: "Shop" })),
    onLocalAppsChanged: vi.fn(() => () => {}),
  }),
}));

afterEach(() => {
  cleanup();
  mockView.state = {
    status: "open",
    url: "http://127.0.0.1:41234/",
    partition: "persist:app-test",
    launch: 1,
    liveReload: true,
    visitors: true,
  };
  mockView.liveReload = false;
  mockView.liveIssue = null;
  mockView.visitor = undefined;
  mockView.toggleLiveReload.mockReset();
  mockView.viewAs.mockReset();
  reviewStatus = null;
});

const placement: Placement = {
  id: "p-1",
  source: { kind: "app", path: "apps/shop" },
  z: 1,
  bounds: { x: 0, y: 0, width: 480, height: 320 },
};

const ctx = {
  workspaceId: "w-1",
  open: vi.fn(),
  report: vi.fn(),
} as unknown as CanvasContext;

function renderAppWidget() {
  return render(
    <WorkspaceSessionProvider workspaceId="w-1">
      <WidgetFrame title="Shop" actions={[{ id: "remove", label: "Remove", onSelect: vi.fn() }]}>
        <CanvasLive
          ctx={ctx}
          placement={placement}
          expanded={false}
          focused={true}
          visible={true}
        />
      </WidgetFrame>
    </WorkspaceSessionProvider>,
  );
}

describe("CanvasLive app mode controls", () => {
  it("exposes Live reload and View as controls in the widget … menu without showing a bar while idle", () => {
    renderAppWidget();
    expect(screen.queryByTestId("canvas-app-mode-bar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
    const liveReloadItem = screen.getByRole("menuitemradio", { name: "Live reload", hidden: true });
    expect(liveReloadItem).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "You", hidden: true })).toBeTruthy();
    expect(
      screen.getByRole("menuitemradio", { name: "Signed-out visitor", hidden: true }),
    ).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "Visitor A", hidden: true })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "Visitor B", hidden: true })).toBeTruthy();

    fireEvent.click(liveReloadItem);
    expect(mockView.toggleLiveReload).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Visitor A", hidden: true }));
    expect(mockView.viewAs).toHaveBeenCalledWith("a");
  });

  it("shows the compact mode bar only when Live reload or Visitor Preview is active, and hides Update app while Live reload is on", () => {
    reviewStatus = { status: "changed" };
    const { rerender } = renderAppWidget();
    expect(screen.getByRole("button", { name: "Update app" })).toBeTruthy();

    mockView.liveReload = true;
    mockView.visitor = "a";
    rerender(
      <WorkspaceSessionProvider workspaceId="w-1">
        <WidgetFrame title="Shop" actions={[{ id: "remove", label: "Remove", onSelect: vi.fn() }]}>
          <CanvasLive
            ctx={ctx}
            placement={placement}
            expanded={false}
            focused={false}
            visible={true}
          />
        </WidgetFrame>
      </WorkspaceSessionProvider>,
    );

    const bar = screen.getByTestId("canvas-app-mode-bar");
    expect(bar.textContent).toContain("Viewing as Visitor A");
    expect(bar.textContent).toContain("Live reload on");
    expect(screen.queryByRole("button", { name: "Update app" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Exit preview" }));
    expect(mockView.viewAs).toHaveBeenCalledWith(undefined);

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(mockView.toggleLiveReload).toHaveBeenCalledOnce();
  });

  it("leaves a paused reload to the app's banner, keeping the visitor label and Exit preview", () => {
    mockView.liveReload = true;
    mockView.visitor = "b";
    mockView.liveIssue = { kind: "review" };
    renderAppWidget();
    const bar = screen.getByTestId("canvas-app-mode-bar");
    expect(bar.textContent).toContain("Viewing as Visitor B");
    expect(bar.textContent).not.toContain("Live reload");
    fireEvent.click(screen.getByRole("button", { name: "Exit preview" }));
    expect(mockView.viewAs).toHaveBeenCalledWith(undefined);
    expect(screen.getByRole("button", { name: "Turn off" })).toBeTruthy();
  });

  it("hides the mode bar when live reload is paused for review without visitor preview", () => {
    mockView.liveReload = true;
    mockView.liveIssue = { kind: "review" };
    renderAppWidget();
    expect(screen.queryByTestId("canvas-app-mode-bar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
    expect(screen.getByRole("menuitemradio", { name: "Live reload", hidden: true })).toBeTruthy();
  });

  it("omits Live reload and View as menu items when disallowed", () => {
    mockView.state = { ...mockView.state, liveReload: false, visitors: false };
    renderAppWidget();
    fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
    expect(screen.queryByRole("menuitemradio", { name: "Live reload", hidden: true })).toBeNull();
    expect(screen.queryByRole("menuitemradio", { name: "Visitor A", hidden: true })).toBeNull();
  });
});
