// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeekCard } from "./PeekCard";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PeekCard", () => {
  it("consumes Escape to close only the peek and restores focus from inside the card", () => {
    const parentEscape = vi.fn();
    render(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") parentEscape();
        }}
      >
        <PeekCard
          content={() => (
            <button type="button" data-testid="inside-action">
              Inspect
            </button>
          )}
        >
          <button type="button">Chip</button>
        </PeekCard>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "Chip" });
    fireEvent.focus(trigger);
    const inside = screen.getByTestId("inside-action");
    inside.focus();
    fireEvent.keyDown(inside, { key: "Escape" });
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(parentEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(parentEscape).toHaveBeenCalledTimes(1);
  });

  it("stops clicks inside the popover from bubbling to an enclosing row or cell", () => {
    const onParentClick = vi.fn();
    render(
      <div onClick={onParentClick}>
        <PeekCard content={() => <span data-testid="card-text">Card body</span>}>
          <button type="button">Chip</button>
        </PeekCard>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "Chip" });
    fireEvent.mouseEnter(trigger.parentElement!);
    fireEvent.click(screen.getByTestId("card-text"));
    expect(onParentClick).not.toHaveBeenCalled();
  });
});
