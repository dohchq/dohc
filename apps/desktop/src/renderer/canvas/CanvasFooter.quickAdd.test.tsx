// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { closeTopMenu } from "../ui/useDismiss";
import { CanvasFooter } from "./CanvasFooter";
import type { CanvasContext } from "./types";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function footer() {
  vi.stubGlobal("dohcDesktop", { platform: "darwin" });
  render(
    <CanvasFooter
      ctx={
        {
          workspaceId: "ws",
          folder: "canvas-1",
          files: [],
          folders: [],
        } as unknown as CanvasContext
      }
      id="canvas-1"
      expanded={false}
      picker={null}
      createLabel="New canvas"
      tabs={[{ id: "canvas-1", title: "Shop", pinned: false, actions: () => [] }]}
      moveCanvas={vi.fn()}
      select={vi.fn()}
      create={vi.fn()}
      creating={false}
      add={vi.fn()}
      focusMode={false}
      toggleFocus={vi.fn()}
    >
      {null}
    </CanvasFooter>,
  );
  return screen.getByRole("button", { name: "Add" });
}

it("lets ⌘W close Quick add opened from the keyboard, but not one shown on hover", () => {
  const plus = footer();
  fireEvent.pointerEnter(plus.parentElement!, { pointerType: "mouse" });
  expect(document.querySelector(".cv-quick")).not.toBeNull();
  expect(closeTopMenu()).toBe(false);
  fireEvent.pointerLeave(plus.parentElement!, { pointerType: "mouse" });

  act(() => plus.focus());
  fireEvent.keyDown(plus, { key: "ArrowUp" });
  expect(document.querySelector(".cv-quick")).not.toBeNull();
  let closed = false;
  act(() => {
    closed = closeTopMenu();
  });
  expect(closed).toBe(true);
  expect(document.querySelector(".cv-quick")).toBeNull();
  expect(document.activeElement).toBe(plus);
});
