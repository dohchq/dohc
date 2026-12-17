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
