// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityPin } from "../../testPins";
import { ActivityBar } from "./ActivityBar";

afterEach(() => cleanup());

describe("ActivityBar", () => {
  it("separates panel switchers (aria-pressed + left bar) from canvas routes (aria-current, no bar)", () => {
    const onSelectView = vi.fn();
    const onOpenCanvas = vi.fn();
    const onOpenCanvasBeside = vi.fn();
    render(
      <ActivityBar
        activeView="explorer"
        sidebarVisible
        activeCanvas="graph"
        onSelectView={onSelectView}
        onOpenCanvas={onOpenCanvas}
        onOpenCanvasBeside={onOpenCanvasBeside}
      />,
    );

    const files = screen.getByTestId(activityPin("explorer"));
    const graph = screen.getByTestId(activityPin("graph"));
    expect(files.getAttribute("aria-pressed")).toBe("true");
    expect(files.getAttribute("aria-current")).toBeNull();
    expect(files.parentElement?.querySelector(".bg-ink")).not.toBeNull();

    expect(graph.getAttribute("aria-current")).toBe("page");
    expect(graph.getAttribute("aria-pressed")).toBeNull();
    expect(graph.parentElement?.querySelector(".bg-ink")).toBeNull();

    fireEvent.click(screen.getByTestId(activityPin("chats")));
    expect(onSelectView).toHaveBeenCalledWith("chats");

    fireEvent.click(screen.getByTestId(activityPin("home")));
    expect(onOpenCanvas).toHaveBeenCalledWith("home");

    fireEvent(graph, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    expect(onOpenCanvasBeside).toHaveBeenCalledWith("graph");
  });

  it("shows chat counts, moves conflict dot to Files when Sharing is hidden, and keeps footer active when disabled", () => {
    const onOpenSettings = vi.fn();
    const { rerender } = render(
      <ActivityBar
        activeView="explorer"
        sidebarVisible={false}
        activeCanvas={null}
        hasConflict
        chatsUnreadCount={4}
        onSelectView={vi.fn()}
        onOpenCanvas={vi.fn()}
        onOpenSettings={onOpenSettings}
        notices={<button type="button">Notices</button>}
        viewsDisabled
      />,
    );

    expect(screen.getByTestId(`${activityPin("chats")}-count`).textContent).toBe("4");
    expect(screen.getByTestId(`${activityPin("sharing")}-dot`)).toBeTruthy();
    expect(screen.queryByTestId(`${activityPin("explorer")}-dot`)).toBeNull();
    expect(screen.getByTestId(activityPin("explorer")).closest("[inert]")).not.toBeNull();
    expect(screen.getByTestId(activityPin("settings")).closest("[inert]")).toBeNull();

    fireEvent.click(screen.getByTestId(activityPin("settings")));
    expect(onOpenSettings).toHaveBeenCalledOnce();

    rerender(
      <ActivityBar
        activeView="explorer"
        sidebarVisible
        activeCanvas={null}
        showChats={false}
        showSharing={false}
        hasConflict
        onSelectView={vi.fn()}
        onOpenCanvas={vi.fn()}
      />,
    );
    expect(screen.queryByTestId(activityPin("chats"))).toBeNull();
    expect(screen.queryByTestId(activityPin("sharing"))).toBeNull();
    expect(screen.getByTestId(`${activityPin("explorer")}-dot`)).toBeTruthy();
  });
});
