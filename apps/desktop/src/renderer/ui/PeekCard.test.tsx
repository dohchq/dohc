// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeekCard, usePeekCardInteractive } from "./PeekCard";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PeekCard", () => {
  it("never mounts content eagerly while closed and mounts lazily on hover or keyboard focus", () => {
    const content = vi.fn(() => <span>Loaded details</span>);
    render(
      <PeekCard content={content}>
        {({ descriptionId }) => (
          <button type="button" aria-describedby={descriptionId}>
            Target
          </button>
        )}
      </PeekCard>,
    );
    expect(content).not.toHaveBeenCalled();
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();

    const trigger = screen.getByRole("button", { name: "Target" });
    fireEvent.focus(trigger);
    expect(content).toHaveBeenCalled();
    const card = screen.getByRole("tooltip", { hidden: true });
    expect(card.textContent).toBe("Loaded details");
    expect(trigger.getAttribute("aria-describedby")).toBe(card.id);

    fireEvent.blur(trigger);
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(trigger.getAttribute("aria-describedby")).toBeNull();
  });

  it("honors hoverDelayMs and cancels pending opens when the pointer leaves early", () => {
    vi.useFakeTimers();
    const content = vi.fn(() => <span>Async details</span>);
    render(
      <PeekCard hoverDelayMs={180} content={content}>
        <button type="button">Chip</button>
      </PeekCard>,
    );
    const wrapper = screen.getByRole("button", { name: "Chip" }).parentElement!;
    fireEvent.mouseEnter(wrapper);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(content).not.toHaveBeenCalled();
    fireEvent.mouseLeave(wrapper);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(content).not.toHaveBeenCalled();

    fireEvent.mouseEnter(wrapper);
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toBe("Async details");
  });

  it("does not open on pointer-induced focus and closes on navigation click", () => {
    const onOpen = vi.fn();
    render(
      <PeekCard content={() => <span>Details</span>}>
        <button type="button" onClick={onOpen}>
          Open note
        </button>
      </PeekCard>,
    );
    const trigger = screen.getByRole("button", { name: "Open note" });
    fireEvent.pointerDown(trigger);
    fireEvent.focus(trigger);
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    fireEvent.pointerUp(window);
    fireEvent.click(trigger);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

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

  it("closes on pointer press outside", () => {
    render(
      <div>
        <PeekCard content={() => <span>Card body</span>}>
          <button type="button">Chip</button>
        </PeekCard>
        <button type="button">Elsewhere</button>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "Chip" });
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole("tooltip", { hidden: true })).not.toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

  it("switches to an accessible region when content is interactive and restores trigger focus on recovery", () => {
    function InteractiveBody({ onRecover }: { onRecover: () => void }) {
      usePeekCardInteractive(true);
      return (
        <button type="button" onClick={onRecover}>
          Try again
        </button>
      );
    }
    function Host() {
      const [failed, setFailed] = useState(true);
      return (
        <PeekCard
          cardTestId="peek"
          content={() =>
            failed ? (
              <InteractiveBody onRecover={() => setFailed(false)} />
            ) : (
              <span>Recovered preview</span>
            )
          }
        >
          {({ descriptionId }) => (
            <button type="button" aria-describedby={descriptionId}>
              Chip
            </button>
          )}
        </PeekCard>
      );
    }
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "Chip" });
    fireEvent.focus(trigger);
    const card = screen.getByTestId("peek");
    expect(card.getAttribute("role")).toBe("region");
    expect(card.getAttribute("aria-label")).toBe("Preview");
    expect(trigger.getAttribute("aria-describedby")).toBeNull();

    const retry = screen.getByRole("button", { name: "Try again", hidden: true });
    retry.focus();
    fireEvent.click(retry);
    expect(card.getAttribute("role")).toBe("tooltip");
    expect(card.textContent).toBe("Recovered preview");
    expect(trigger.getAttribute("aria-describedby")).toBe(card.id);
    expect(document.activeElement).toBe(trigger);
  });
});
