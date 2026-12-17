// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { BlockMenu, resolveBlockMenuState } from "./blockControls";

afterEach(cleanup);

it("moves with its block through a scroll, and closes once the block's top leaves", () => {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit],
    content: "<p>Notes</p>",
  });
  const block = { top: 300 };
  vi.spyOn(editor.view, "coordsAtPos").mockImplementation(() => ({
    left: 40,
    right: 40,
    top: block.top,
    bottom: block.top + 16,
  }));
  const handle = document.createElement("button");
  handle.getBoundingClientRect = () => new DOMRect(10, block.top, 20, 20);
  const onClose = vi.fn();
  render(
    <BlockMenu
      state={resolveBlockMenuState(0, handle, editor.state.doc)}
      view={editor.view}
      onSelect={() => {}}
      onClose={onClose}
    />,
  );
  const menu = () => screen.getByRole("menu", { name: "Block actions" });
  const top = () => parseFloat(menu().style.top);
  const opened = top();

  block.top = 200;
  act(() => void document.body.dispatchEvent(new Event("scroll")));
  expect(onClose).not.toHaveBeenCalled();
  expect(top()).toBe(opened - 100);

  block.top = -10;
  act(() => void document.body.dispatchEvent(new Event("scroll")));
  expect(onClose).toHaveBeenCalledTimes(1);
  editor.destroy();
});

it("stays inside the window as its block scrolls toward the side it opened on", () => {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit],
    content: "<p>Notes</p>",
  });
  // The window is 768 px tall, so a block near its bottom opens its menu above.
  const block = { top: 600 };
  vi.spyOn(editor.view, "coordsAtPos").mockImplementation(() => ({
    left: 40,
    right: 40,
    top: block.top,
    bottom: block.top + 16,
  }));
  const handle = document.createElement("button");
  handle.getBoundingClientRect = () => new DOMRect(10, block.top, 20, 20);
  const onClose = vi.fn();
  render(
    <BlockMenu
      state={resolveBlockMenuState(0, handle, editor.state.doc)}
      view={editor.view}
      onSelect={() => {}}
      onClose={onClose}
    />,
  );
  const menu = () => screen.getByRole("menu", { name: "Block actions" });
  expect(menu().dataset.placement).toBe("above");

  block.top = 300;
  act(() => void document.body.dispatchEvent(new Event("scroll")));
  expect(onClose).not.toHaveBeenCalled();
  expect(parseFloat(menu().style.top)).toBeGreaterThanOrEqual(12);
  editor.destroy();
});
