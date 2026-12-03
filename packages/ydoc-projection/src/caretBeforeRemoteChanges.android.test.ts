// @vitest-environment jsdom
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { mountLiveBodyEditor } from "./browser-editor.js";
import { markdownToYDoc, yDocToMarkdown } from "./import-export.js";
import { admitBodySequenceNotes } from "./liveDocumentValidation.js";

vi.hoisted(() =>
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value:
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  }),
);

beforeAll(() => {
  admitBodySequenceNotes(true);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
});
afterAll(() => admitBodySequenceNotes(false));

function appendToFirstLine(doc: Y.Doc, format: number, inserted: string): void {
  if (format === 1) {
    const text = (doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.insert(text.length, inserted);
    return;
  }
  const sequence = doc.getText("sequence");
  let index = 0;
  for (const { insert } of sequence.toDelta() as Array<{ insert: string | object }>) {
    if (typeof insert === "string" && insert.includes("Alpha line")) {
      sequence.insert(index + insert.indexOf("Alpha line") + "Alpha line".length, inserted);
      return;
    }
    index += typeof insert === "string" ? insert.length : 1;
  }
}

it.each([1, 2])(
  "writes nothing into a change from someone else that arrives just after Enter on an Android phone, in format %i",
  (format) => {
    const doc = markdownToYDoc("Alpha line\n\nBravo line\n\nCharlie line\n", {
      bodySequence: format === 2,
    });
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
      elsewhere.transact(() => appendToFirstLine(elsewhere, format, " Z"));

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
  },
);
