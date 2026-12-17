// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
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

  it("leaves a table cell's edit to its own Escape, and closes on the next", () => {
    const onClose = vi.fn();
    render(
      <Overlay onClose={onClose}>
        <div role="grid" tabIndex={-1} aria-label="Records">
          <div data-cell-editor="">
            <input aria-label="Title" />
          </div>
        </div>
      </Overlay>,
    );

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Title" }), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("grid", { name: "Records" }), { key: "Escape" });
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

  // The inner dialog opens after the outer one, as it does in the app.
  function Nested(props: { onCloseOuter: () => void; inner?: { onClose?: () => void } }) {
    return (
      <Overlay onClose={props.onCloseOuter}>
        <button type="button">Outer</button>
        {props.inner ? (
          <Overlay onClose={props.inner.onClose}>
            <button type="button">Inner</button>
          </Overlay>
        ) : null}
      </Overlay>
    );
  }

  it("closes only the topmost of two nested overlays on a press outside", () => {
    const onCloseOuter = vi.fn();
    const onCloseInner = vi.fn();
    const { rerender } = render(<Nested onCloseOuter={onCloseOuter} />);
    rerender(<Nested onCloseOuter={onCloseOuter} inner={{ onClose: onCloseInner }} />);
    const [outer, inner] = document.querySelectorAll<HTMLElement>('[data-dohc-modal="true"]');

    fireEvent.pointerDown(inner!);
    fireEvent.click(inner!);

    expect(onCloseInner).toHaveBeenCalledTimes(1);
    expect(onCloseOuter).not.toHaveBeenCalled();
    rerender(<Nested onCloseOuter={onCloseOuter} />);
    fireEvent.pointerDown(outer!);
    fireEvent.click(outer!);
    expect(onCloseOuter).toHaveBeenCalledTimes(1);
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

function FocusDialog({ removeOpener = false }: { removeOpener?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <section data-focus-surface="test" tabIndex={-1} data-testid="surface">
      {(!removeOpener || !open) && <button onClick={() => setOpen(true)}>Open dialog</button>}
      {open && (
        <Overlay onClose={() => setOpen(false)}>
          <button autoFocus onClick={() => setOpen(false)}>
            Done
          </button>
        </Overlay>
      )}
    </section>
  );
}

it.each(["Escape", "Done", "backdrop"])("returns dialog focus after %s", async (action) => {
  render(
    <StrictMode>
      <FocusDialog />
    </StrictMode>,
  );
  const opener = screen.getByText("Open dialog");
  opener.focus();
  fireEvent.click(opener);
  expect(document.activeElement).toBe(screen.getByText("Done"));
  if (action === "Escape") fireEvent.keyDown(document, { key: "Escape" });
  else if (action === "Done") fireEvent.click(screen.getByText("Done"));
  else pressBackdrop();
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

function backdrop(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-dohc-modal="true"]')!;
}

function pressBackdrop(): void {
  fireEvent.pointerDown(backdrop());
  fireEvent.click(backdrop());
}
