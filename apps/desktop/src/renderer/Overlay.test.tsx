// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Overlay } from "./Overlay";

afterEach(cleanup);

describe("Overlay", () => {
  it("stays open on a press outside while a field holds what it can't save, and focuses it", () => {
    const onClose = vi.fn();
    render(
      <Overlay onClose={onClose}>
        <button type="button">First</button>
        <input aria-label="Held" data-unsaved />
      </Overlay>,
    );
    screen.getByRole("button", { name: "First" }).focus();

    pressBackdrop();

    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Held" }));
  });

  it("traps Tab focus inside the panel, wrapping both directions", () => {
    render(
      <Overlay onClose={() => undefined}>
        <button type="button">First</button>
        <button type="button">Last</button>
      </Overlay>,
    );
    const first = screen.getByText("First");
    const last = screen.getByText("Last");

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("shows the dialog that opened last on top, wherever it is in the page, and dims once", () => {
    const later = vi.fn();
    const question = (
      <Overlay key="question" scrim="on-top" panelProps={{ "data-testid": "question" }}>
        Question
      </Overlay>
    );
    const file = (
      <Overlay key="file" onClose={later} panelProps={{ "data-testid": "file" }}>
        File
      </Overlay>
    );
    const { rerender } = render(<>{[question]}</>);
    const frame = (id: string) => screen.getByTestId(id).parentElement!;
    expect(frame("question").className).toContain("bg-scrim");

    rerender(<>{[file, question]}</>);
    expect(Number(frame("file").style.zIndex)).toBeGreaterThan(
      Number(frame("question").style.zIndex),
    );
    expect(document.activeElement).toBe(screen.getByTestId("file"));
    expect(frame("question").className).not.toContain("bg-scrim");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(later).toHaveBeenCalledOnce();

    rerender(<>{[question]}</>);
    expect(frame("question").className).toContain("bg-scrim");
  });
});

function backdrop(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-dohc-modal="true"]')!;
}

function pressBackdrop(): void {
  fireEvent.pointerDown(backdrop());
  fireEvent.click(backdrop());
}
