// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { mountLiveBodyEditor } from "./browser-editor.js";
import { markdownToYDoc, yDocToMarkdown } from "./import-export.js";

vi.hoisted(() =>
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value:
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  }),
);

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
});

it("writes nothing into a change from someone else that arrives just after Enter on an Android phone", () => {
  const doc = markdownToYDoc("Alpha line\n\nBravo line\n\nCharlie line\n");
  const elsewhere = new Y.Doc();
  Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(doc));
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "relay") Y.applyUpdate(elsewhere, update, "relay");
  });
  const held: Uint8Array[] = [];
  elsewhere.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "relay") held.push(update);
  });
  const element = document.createElement("div");
  document.body.append(element);
  const unwritten = vi.fn();
  const editor = mountLiveBodyEditor(element, {
    doc,
    label: "Shared file editor",
    canEdit: () => true,
    edit(change) {
      change();
      return true;
    },
    unwritten,
  });
  try {
    const textbox = element.querySelector<HTMLElement>('[role="textbox"]')!;
    const [, bravo, charlie] = textbox.querySelectorAll("p");
    editor.focus();
    window.getSelection()!.collapse(charlie!.firstChild!, 7);
    document.dispatchEvent(new Event("selectionchange"));
    elsewhere.getText("sequence").insert(1 + "Alpha line".length, " Z", {});

    textbox.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.getSelection()!.collapse(bravo!.firstChild!, 0);
    for (const update of held) Y.applyUpdate(doc, update, "relay");
    document.dispatchEvent(new Event("selectionchange"));

    expect(unwritten).not.toHaveBeenCalled();
    expect(yDocToMarkdown(elsewhere)).toBe(yDocToMarkdown(doc));
    expect(yDocToMarkdown(doc)).toContain("Alpha line Z");
  } finally {
    editor.destroy();
    element.remove();
  }
});
