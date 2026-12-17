// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { markdownToYDoc, serializeRichdocBody, yDocToMarkdown } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { MarkdownEditor } from "./MarkdownEditor";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 0)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(mode: "local" | "collaboration", markdown: string) {
  let ydoc: Y.Doc | undefined;
  if (mode === "collaboration") {
    ydoc = new Y.Doc();
    declareBodySequence(ydoc);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(markdownToYDoc(markdown)));
  }
  render(
    createElement(MarkdownEditor, {
      value: markdown,
      onDirty: vi.fn(),
      workspaceId: "workspace-1",
      path: "notes/paste.md",
      knownFiles: [],
      collab: ydoc ? { ydoc, status: "connected", peerCount: 0, synced: true } : undefined,
    }),
  );
  const { editor } = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  if (!editor) throw new Error("The editor surface has no Tiptap editor mounted.");
  return { editor, ydoc };
}

/** Dispatches a paste whose clipboard holds only plain text, as Cmd+V from a terminal does. */
function paste(target: HTMLElement, text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  const types = ["text/plain"];
  Object.defineProperty(event, "clipboardData", {
    value: {
      types,
      files: [],
      items: [],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  });
  target.dispatchEvent(event);
}

describe.each(["local", "collaboration"] as const)("plain text pasted into a %s note", (mode) => {
  it.each([
    ["emphasis", "Some **bold**, *slanted*, ~~gone~~ and `code` text"],
    ["a heading's marker", "# Title"],
    ["prose with stray asterisks", "5 * 3 * 2 and 2*3*4"],
  ])("keeps %s as text", async (_case, text) => {
    const { editor, ydoc } = await open(mode, "Start\n");
    act(() => editor.commands.focus("end"));
    act(() => paste(editor.view.dom, ` ${text}`));

    const marks = new Set<string>();
    editor.state.doc.descendants((node) => {
      for (const mark of node.marks)
        if (mark.type.name !== "literalPunctuation") marks.add(mark.type.name);
    });
    expect([...marks]).toEqual([]);
    expect(editor.state.doc.textContent).toBe(`Start ${text}`);
    const markdown = `${serializeRichdocBody(editor.getJSON())}\n`;
    if (ydoc) expect(yDocToMarkdown(ydoc)).toBe(markdown);
    const reloaded = markdownToYDoc(markdown, { linkSpelling: true, literalPunctuation: true });
    expect(yDocToMarkdown(reloaded)).toBe(markdown);
    const reread = markdownToYDoc(markdown, { linkSpelling: true, literalPunctuation: true });
    expect(reread.getXmlFragment("default").toString()).not.toMatch(/<(bold|italic|strike|code)\b/);
  });
});

describe.each(["local", "collaboration"] as const)("a URL pasted into a %s note", (mode) => {
  it("still becomes a link", async () => {
    const { editor } = await open(mode, "Start\n");
    act(() => editor.commands.focus("end"));
    act(() => paste(editor.view.dom, " see https://dohc.example/docs"));

    const links: string[] = [];
    editor.state.doc.descendants((node) => {
      const link = node.marks.find((mark) => mark.type.name === "link");
      if (link) links.push(`${node.text} ${link.attrs.href}`);
    });
    expect(links).toEqual(["https://dohc.example/docs https://dohc.example/docs"]);
  });
});
