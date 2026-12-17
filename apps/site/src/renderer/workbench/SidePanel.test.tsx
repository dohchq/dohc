// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidePanel } from "./SidePanel";

// Stuck-capture guards: the resize handle must mirror the tab-drag
// guards — left button only, a buttons-up move ends the drag (missed release
// outside the window), and losing pointer capture ends it too. Without these,
// hovering the handle after a lost capture keeps resizing and persists bogus
// widths.

function renderPanel(onWidthChange: (width: number) => void, width = 240) {
  render(
    <SidePanel title="Files" width={width} onWidthChange={onWidthChange}>
      <div />
    </SidePanel>,
  );
  return screen.getByTestId("sidebar-resize");
}

beforeEach(() => {
  // jsdom has no pointer-capture implementation; the guards only call these.
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => true);
  HTMLElement.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("sidebar resize guards", () => {
  it("previews every move locally and commits one clamped width on release", () => {
    const onWidthChange = vi.fn();
    const handle = renderPanel(onWidthChange);
    const panel = screen.getByTestId("side-panel");
    fireEvent.pointerDown(handle, {
      button: 0,
      buttons: 1,
      clientX: 240,
      pointerId: 1,
    });
    for (const clientX of [300, 420, 1200]) {
      fireEvent.pointerMove(handle, { buttons: 1, clientX, pointerId: 1 });
      expect(panel.style.width).toBe(`${clientX}px`);
    }
    expect(onWidthChange).not.toHaveBeenCalled();

    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(onWidthChange).toHaveBeenCalledWith(1200);
    expect(onWidthChange).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(handle, { buttons: 1, clientX: 400, pointerId: 1 });
    expect(onWidthChange).toHaveBeenCalledTimes(1);
  });
});
