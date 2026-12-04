// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityBar } from "./ActivityBar";
import { VIEW_IDS } from "./workbenchState";

afterEach(cleanup);

describe("ActivityBar", () => {
  it("keeps plain Chats label with no badge when unread count is 0", () => {
    render(
      <ActivityBar
        views={VIEW_IDS}
        activeView="explorer"
        sidebarVisible
        hasConflict={false}
        chatsUnreadCount={0}
        onSelectView={vi.fn()}
      />,
    );
    const chats = screen.getByTestId("activity-chats");
    expect(chats.getAttribute("aria-label")).toBe("Chats");
    expect(chats.getAttribute("title")).toBe("Chats");
    expect(screen.queryByTestId("activity-chats-count")).toBeNull();
  });

  it("shows exact unread counts up to 9 and caps display at 9+ while keeping exact accessible name", () => {
    const { rerender } = render(
      <ActivityBar
        views={VIEW_IDS}
        activeView="explorer"
        sidebarVisible
        hasConflict={false}
        chatsUnreadCount={4}
        onSelectView={vi.fn()}
      />,
    );
    const chats = screen.getByTestId("activity-chats");
    expect(screen.getByTestId("activity-chats-count").textContent).toBe("4");
    expect(chats.getAttribute("aria-label")).toBe("Chats, 4 unread");
    expect(chats.getAttribute("title")).toBe("Chats, 4 unread");

    rerender(
      <ActivityBar
        views={VIEW_IDS}
        activeView="chats"
        sidebarVisible
        hasConflict={false}
        chatsUnreadCount={14}
        onSelectView={vi.fn()}
      />,
    );
    expect(screen.getByTestId("activity-chats-count").textContent).toBe("9+");
    expect(chats.getAttribute("aria-label")).toBe("Chats, 14 unread");
    expect(chats.getAttribute("title")).toMatch(/^Chats, 14 unread \(.+\)$/);
    expect(screen.queryByTestId("activity-explorer-count")).toBeNull();
    expect(screen.queryByTestId("activity-search-count")).toBeNull();
  });

  it("shows a dot for Group activity alone, and a number wins over it", () => {
    const { rerender } = render(
      <ActivityBar
        views={VIEW_IDS}
        activeView="explorer"
        sidebarVisible
        hasConflict={false}
        chatsUnreadCount={0}
        chatsActivity
        onSelectView={vi.fn()}
      />,
    );
    const chats = screen.getByTestId("activity-chats");
    expect(screen.getByTestId("activity-chats-dot")).toBeTruthy();
    expect(screen.queryByTestId("activity-chats-count")).toBeNull();
    expect(chats.getAttribute("aria-label")).toBe("Chats, unread messages");

    rerender(
      <ActivityBar
        views={VIEW_IDS}
        activeView="explorer"
        sidebarVisible
        hasConflict={false}
        chatsUnreadCount={2}
        chatsActivity
        onSelectView={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("activity-chats-dot")).toBeNull();
    expect(screen.getByTestId("activity-chats-count").textContent).toBe("2");
    expect(chats.getAttribute("aria-label")).toBe("Chats, 2 unread");
  });
});
