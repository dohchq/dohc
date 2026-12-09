// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityPin } from "../../testPins";
import { ActivityBar } from "./ActivityBar";

afterEach(() => cleanup());

describe("ActivityBar", () => {
  it("separates panel switchers (aria-pressed + left bar) from Graph (aria-current, no bar)", () => {
    const onSelectView = vi.fn();
    const onViewPointed = vi.fn();
    const onOpenGraph = vi.fn();
    const onOpenGraphBeside = vi.fn();
    render(
      <ActivityBar
        activeView="explorer"
        sidebarVisible
        graphActive
        onSelectView={onSelectView}
        onViewPointed={onViewPointed}
        onOpenGraph={onOpenGraph}
        onOpenGraphBeside={onOpenGraphBeside}
      />,
    );

    const files = screen.getByTestId(activityPin("explorer"));
    const graph = screen.getByTestId(activityPin("graph"));
    expect(screen.queryByTestId(activityPin("home"))).toBeNull();
    expect(files.getAttribute("aria-pressed")).toBe("true");
    expect(files.getAttribute("aria-current")).toBeNull();
    expect(files.parentElement?.querySelector(".bg-ink")).not.toBeNull();

    expect(graph.getAttribute("aria-current")).toBe("page");
    expect(graph.getAttribute("aria-pressed")).toBeNull();
    expect(graph.parentElement?.querySelector(".bg-ink")).toBeNull();

    fireEvent.click(screen.getByTestId(activityPin("chats")));
    expect(onSelectView).toHaveBeenCalledWith("chats");

    fireEvent.click(screen.getByTestId(activityPin("history")));
    expect(onSelectView).toHaveBeenCalledWith("history");

    const sharing = screen.getByTestId(activityPin("sharing"));
    fireEvent.pointerEnter(sharing);
    expect(onViewPointed).toHaveBeenCalledWith("sharing");
    fireEvent.click(sharing);
    expect(onSelectView).toHaveBeenCalledWith("sharing");

    fireEvent.click(graph);
    expect(onOpenGraph).toHaveBeenCalledOnce();

    fireEvent(graph, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    expect(onOpenGraphBeside).toHaveBeenCalledOnce();
  });

  it("shows chat counts, moves conflict dot and label to Files when Sharing is hidden, and keeps footer active when disabled", () => {
    const onOpenSettings = vi.fn();
    const { rerender } = render(
      <ActivityBar
        activeView="explorer"
        sidebarVisible={false}
        graphActive={false}
        hasConflict
        chatsUnreadCount={4}
        onSelectView={vi.fn()}
        onOpenGraph={vi.fn()}
        onOpenSettings={onOpenSettings}
        notices={<button type="button">Notices</button>}
        viewsDisabled
      />,
    );

    expect(screen.getByTestId(`${activityPin("chats")}-count`).textContent).toBe("4");
    expect(screen.getByTestId(`${activityPin("sharing")}-dot`)).toBeTruthy();
    expect(screen.getByTestId(activityPin("sharing")).getAttribute("aria-label")).toBe(
      "Sharing, sync conflict",
    );
    expect(screen.queryByTestId(`${activityPin("explorer")}-dot`)).toBeNull();
    expect(screen.getByTestId(activityPin("explorer")).closest("[inert]")).not.toBeNull();
    expect(screen.getByTestId(activityPin("settings")).closest("[inert]")).toBeNull();

    fireEvent.click(screen.getByTestId(activityPin("settings")));
    expect(onOpenSettings).toHaveBeenCalledOnce();

    rerender(
      <ActivityBar
        activeView="explorer"
        sidebarVisible
        graphActive={false}
        showChats={false}
        showSharing={false}
        hasConflict
        onSelectView={vi.fn()}
        onOpenGraph={vi.fn()}
      />,
    );
    expect(screen.queryByTestId(activityPin("chats"))).toBeNull();
    expect(screen.queryByTestId(activityPin("sharing"))).toBeNull();
    expect(screen.getByTestId(`${activityPin("explorer")}-dot`)).toBeTruthy();
    expect(screen.getByTestId(activityPin("explorer")).getAttribute("aria-label")).toBe(
      "Files, sync conflict",
    );
    expect(screen.getByTestId(activityPin("explorer")).getAttribute("title")).toContain(
      "\nSync conflict",
    );
  });
});
