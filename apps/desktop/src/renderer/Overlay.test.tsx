// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Overlay } from "./Overlay";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Overlay", () => {
  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(
      <Overlay onClose={onClose}>
        <button type="button">First</button>
        <button type="button">Second</button>
      </Overlay>,
    );

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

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
});

function backdrop(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-dohc-modal="true"]')!;
}

function pressBackdrop(): void {
  fireEvent.pointerDown(backdrop());
  fireEvent.click(backdrop());
}
