// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useFocusReturn, useFocusSurface } from "./focusReturn";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("returns focus once in the Escape close commit", async () => {
  function Menu() {
    const [open, setOpen] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    useFocusReturn(open, root);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open menu</button>
        {open && (
          <div
            ref={root}
            onKeyDown={(event) => {
              if (event.key === "Escape") setOpen(false);
            }}
          >
            <button>Menu item</button>
          </div>
        )}
      </>
    );
  }
  render(<Menu />);
  const opener = screen.getByText("Open menu");
  opener.focus();
  fireEvent.click(opener);
  const item = screen.getByText("Menu item");
  item.focus();
  const focus = vi.spyOn(opener, "focus");
  fireEvent.keyDown(item, { key: "Escape" });
  expect(screen.queryByText("Menu item")).toBeNull();
  expect(document.activeElement).toBe(opener);
  opener.blur();
  await act(async () => {});
  expect(focus).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(document.body);
});

function Workspace({ name }: { name: string }) {
  const root = useRef<HTMLDivElement>(null);
  useFocusReturn(true, root, () => document.querySelector('[data-focus-surface="workspace"]'));
  useFocusSurface(root, () => root.current);
  return (
    <div ref={root} tabIndex={-1} data-focus-surface="workspace" data-testid={name}>
      <button>Work in {name}</button>
    </div>
  );
}
it("lands in the new workspace when the focused workspace is replaced", async () => {
  const view = render(<Workspace key="A" name="A" />);
  screen.getByText("Work in A").focus();
  view.rerender(<Workspace key="B" name="B" />);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("B")));
});

it("returns to the surface after its focused editor is replaced", async () => {
  function Editor({ path }: { path: string }) {
    const root = useRef<HTMLElement>(null);
    useFocusSurface(root, () => root.current);
    return (
      <section ref={root} tabIndex={-1} data-testid="editor">
        <textarea key={path} aria-label={path} />
      </section>
    );
  }
  const view = render(<Editor path="first.md" />);
  screen.getByRole("textbox").focus();
  view.rerender(<Editor path="second.md" />);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("editor")));
});
it("does not steal focus when a removed child had already yielded it", async () => {
  function Surface({ show }: { show: boolean }) {
    const root = useRef<HTMLElement>(null);
    useFocusSurface(root, () => root.current);
    return (
      <>
        <section ref={root} tabIndex={-1}>
          {show && <button>Transient</button>}
        </section>
        <button>Destination</button>
      </>
    );
  }
  const view = render(<Surface show />);
  screen.getByText("Transient").focus();
  screen.getByText("Destination").focus();
  view.rerender(<Surface show={false} />);
  await waitFor(() => expect(screen.queryByText("Transient")).toBeNull());
  expect(document.activeElement).toBe(screen.getByText("Destination"));
});

it("keeps a deliberate blur when the previously focused child is later removed", async () => {
  function Surface({ show }: { show: boolean }) {
    const root = useRef<HTMLElement>(null);
    useFocusSurface(root, () => root.current);
    return (
      <section ref={root} tabIndex={-1}>
        {show && <button>Transient</button>}
      </section>
    );
  }
  const view = render(<Surface show />);
  const child = screen.getByText("Transient");
  child.focus();
  child.blur();
  // A removal in the same script would be Chromium's blur before a detach.
  await act(async () => {});
  expect(document.activeElement).toBe(document.body);
  view.rerender(<Surface show={false} />);
  await act(async () => {});
  expect(document.activeElement).toBe(document.body);
});

it("does not restore focus after the window blurs and a focused child is removed", async () => {
  function Surface({ show }: { show: boolean }) {
    const root = useRef<HTMLElement>(null);
    useFocusSurface(root, () => root.current);
    return (
      <section ref={root} tabIndex={-1}>
        {show && <button>Transient</button>}
      </section>
    );
  }
  const view = render(<Surface show />);
  const child = screen.getByText("Transient");
  child.focus();
  fireEvent.pointerDown(child);
  fireEvent.focusOut(child, { relatedTarget: null });
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  fireEvent(window, new Event("blur"));
  expect(document.activeElement).toBe(child);
  view.rerender(<Surface show={false} />);
  await act(async () => {});
  expect(document.activeElement).toBe(document.body);
});
