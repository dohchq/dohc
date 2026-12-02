// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutomationBadge } from "./AutomationBadge";

afterEach(cleanup);

describe("AutomationBadge", () => {
  it("renders its details lazily in a top-layer PeekCard on hover or focus and closes on Escape or press outside", () => {
    const parentEscape = vi.fn();
    render(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") parentEscape();
        }}
      >
        <AutomationBadge
          testIdPrefix="chats-post"
          author={{
            authorDisplayName: "Stamp the finish date",
            authorOwnerDisplayName: "Ana",
            authorUserId: "ana",
          }}
          viewerAuthorId="ice"
        />
        <button type="button">Outside</button>
      </div>,
    );

    const badge = screen.getByTestId("chats-post-automation-badge");
    expect(badge.tabIndex).toBe(0);
    expect(badge.getAttribute("aria-label")).toBe("Automation");
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(badge.closest('[data-chat-escape-local="true"]')).toBeNull();

    badge.focus();
    fireEvent.focus(badge);
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip.getAttribute("popover")).toBe("manual");
    expect(tooltip.textContent).toContain("Stamp the finish date");
    expect(tooltip.textContent).toContain("Ran on Ana's computer");
    expect(badge.getAttribute("aria-describedby")).toBe(tooltip.id);
    expect(badge.closest('[data-chat-escape-local="true"]')).not.toBeNull();

    fireEvent.mouseLeave(badge.parentElement!);
    expect(screen.getByRole("tooltip", { hidden: true })).toBe(tooltip);

    fireEvent.keyDown(badge, { key: "Escape" });
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(badge.getAttribute("aria-describedby")).toBeNull();
    expect(badge.closest('[data-chat-escape-local="true"]')).toBeNull();
    expect(parentEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(badge);

    fireEvent.keyDown(badge, { key: "Escape" });
    expect(parentEscape).toHaveBeenCalledTimes(1);

    fireEvent.mouseEnter(badge.parentElement!);
    expect(screen.getByRole("tooltip", { hidden: true })).not.toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

  it("names each computer provenance accurately", () => {
    const cases = [
      {
        author: {
          authorDisplayName: "Local",
          automation: { automationId: "a", collectionPath: "Tasks" },
        },
        expected: "Ran on your computer",
      },
      {
        author: { authorDisplayName: "Other laptop", authorUserId: "ice" },
        expected: "Ran on another of your computers",
      },
      {
        author: { authorDisplayName: "Other person", authorUserId: "ana" },
        expected: "Ran on another computer",
      },
    ];
    for (const entry of cases) {
      render(
        <AutomationBadge testIdPrefix="chats-post" author={entry.author} viewerAuthorId="ice" />,
      );
      fireEvent.focus(screen.getByTestId("chats-post-automation-badge"));
      expect(screen.getByRole("tooltip", { hidden: true }).textContent).toContain(entry.expected);
      cleanup();
    }
  });

  it("opens its details on click without opening the containing post when non-openable", () => {
    const onOpenPost = vi.fn();
    render(
      <div onClick={onOpenPost}>
        <AutomationBadge
          testIdPrefix="chats-post"
          author={{ authorDisplayName: "Nightly digest", authorOwnerDisplayName: "Ana" }}
        />
      </div>,
    );
    fireEvent.click(screen.getByTestId("chats-post-automation-badge"));
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toContain(
      "Ran on Ana's computer",
    );
    expect(onOpenPost).not.toHaveBeenCalled();
  });

  it("opens automations.yaml on click or keyboard activation, closes the peek, and never opens the containing post", () => {
    const onOpenPost = vi.fn();
    const onOpenPath = vi.fn();
    render(
      <div onClick={onOpenPost}>
        <AutomationBadge
          testIdPrefix="chats-post"
          author={{
            authorDisplayName: "Stamp the finish date",
            automation: {
              automationId: "collection:Trip/Tasks#stamp",
              collectionPath: "Trip/Tasks",
            },
          }}
          onOpenPath={onOpenPath}
        />
      </div>,
    );

    const button = screen.getByRole("button", { name: "Open automation" });
    expect(button.getAttribute("data-testid")).toBe("chats-post-automation-badge");

    button.focus();
    fireEvent.focus(button);
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toContain(
      "Ran on your computer",
    );

    fireEvent.click(button);
    expect(onOpenPath).toHaveBeenCalledExactlyOnceWith("Trip/Tasks/automations.yaml");
    expect(onOpenPost).not.toHaveBeenCalled();
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });
});
