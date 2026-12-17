// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { Markdown } from "@tiptap/markdown";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktopMarkdownExtensions } from "../editor/extensions";
import { WikilinkPicker } from "../editor/WikilinkPicker";
import { canvasFolderLabel, canvasPages } from "./canvasPages";

const fair = "canvas-40474969-0000-4000-8000-000000000000";
const shop = "canvas-8b1f0c2e-0000-4000-8000-000000000000";
const titles = new Map([
  [fair, "Print fair"],
  [shop, "Shop"],
]);
const files = [
  { path: `${fair}/canvas.dohc.json`, kind: "file" as const },
  { path: `${fair}/Notes.md`, kind: "file" as const },
  { path: `${fair}/Packing.md`, kind: "file" as const },
  { path: `${shop}/Packing.md`, kind: "file" as const },
  { path: `${shop}/Stock.md`, kind: "file" as const },
];

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0 }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function pick(query: string, name: RegExp) {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      Markdown.configure({ indentation: { style: "space", size: 2 } }),
    ],
    content: `[[${query}`,
    contentType: "markdown",
  });
  editor.commands.setTextSelection(1 + `[[${query}`.length);
  render(
    createElement(WikilinkPicker, {
      state: { open: true, from: 1, query },
      files: canvasPages(files, [fair, shop], `${fair}/Notes.md`, titles),
      view: editor.view,
      onDismiss: vi.fn(),
    }),
  );
  const option = screen.getByRole("option", { name });
  const shown = option.textContent;
  fireEvent.click(option);
  const text = editor.getText();
  editor.destroy();
  cleanup();
  return { shown, text };
}

it("links a note from the `[[` list by name and shows its canvas, never the folder id", () => {
  const beside = pick("Pack", /Print fair/);
  expect(beside.text).toBe("[[Packing]]");
  expect(beside.shown).toContain("Print fair");
  expect(beside.shown).not.toContain("canvas-");

  // Only one note in the home is called Stock, so its name alone reaches it.
  const elsewhere = pick("Sto", /Stock/);
  expect(elsewhere.text).toBe("[[Stock]]");
  expect(elsewhere.shown).toContain("Shop");

  // Packing beside the note takes the bare name, so Shop's needs its path.
  const shared = pick("Pack", /Shop/);
  expect(shared.text).toBe(`[[${shop}/Packing]]`);
  expect(shared.shown).not.toContain("canvas-");
});

it("names a canvas folder by its canvas's title", () => {
  expect(canvasFolderLabel(fair, titles)).toBe("Print fair");
  expect(canvasFolderLabel(`${shop}/photos`, titles)).toBe("Shop/photos");
  expect(canvasFolderLabel("trips", titles)).toBeUndefined();
  expect(canvasFolderLabel("", titles)).toBeUndefined();
});
