// @vitest-environment jsdom
import { createElement, createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";

// A live note as the engine hands it to the editor.
function liveNote(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  declareBodySequence(doc);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(markdownToYDoc(markdown)));
  return doc;
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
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
    value: () => ({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 16)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MarkdownEditor history", () => {
  it("shares one ordered undo history across duplicate collaboration views", async () => {
    const ydoc = liveNote("seed");
    const user = userEvent.setup();
    const collab = {
      ydoc,
      status: "connected" as const,
      peerCount: 0,
      synced: true,
    };
    const editorProps = {
      value: "seed",
      onDirty: vi.fn(),
      workspaceId: "workspace-1",
      path: "notes/duplicate.md",
      knownFiles: [],
      collab,
    };
    const paneARef = createRef<MarkdownEditorHandle>();
    const paneBRef = createRef<MarkdownEditorHandle>();
    const paneAElement = () =>
      createElement(MarkdownEditor, {
        ...editorProps,
        key: "pane-a",
        ref: paneARef,
      });
    const paneBElement = () =>
      createElement(MarkdownEditor, {
        ...editorProps,
        key: "pane-b",
        ref: paneBRef,
      });
    const view = render(createElement("div", null, paneAElement()));

    try {
      const paneA = await screen.findByTestId("markdown-editor");
      expect(paneA).toBeTruthy();
      await waitFor(() => {
        expect(paneA!.textContent).toBe("seed");
      });

      await waitFor(() => {
        paneARef.current?.focus("end");
        expect(document.activeElement).toBe(paneA);
      });
      await user.keyboard("A");
      await waitFor(() => {
        expect(paneA!.textContent).toBe("seedA");
      });

      view.rerender(createElement("div", null, paneAElement(), paneBElement()));
      await waitFor(() => {
        expect(screen.getAllByTestId("markdown-editor")).toHaveLength(2);
      });
      const [, paneB] = screen.getAllByTestId("markdown-editor");
      expect(paneB).toBeTruthy();
      await waitFor(() => {
        expect(paneB!.textContent).toBe("seedA");
      });

      await waitFor(() => {
        paneBRef.current?.focus("end");
        expect(document.activeElement).toBe(paneB);
      });
      await user.keyboard("B");
      await waitFor(() => {
        expect(paneA!.textContent).toBe("seedAB");
        expect(paneB!.textContent).toBe("seedAB");
      });

      fireEvent.keyDown(paneA!, {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
      });
      await waitFor(() => {
        expect(paneA!.textContent).toBe("seedA");
        expect(paneB!.textContent).toBe("seedA");
      });

      fireEvent.keyDown(paneB!, {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
      });
      await waitFor(() => {
        expect(paneA!.textContent).toBe("seed");
        expect(paneB!.textContent).toBe("seed");
      });

      fireEvent.keyDown(paneA!, {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(paneA!.textContent).toBe("seed");
      expect(paneB!.textContent).toBe("seed");

      view.rerender(createElement("div", null, paneBElement()));
      await waitFor(() => {
        expect(screen.getAllByTestId("markdown-editor")).toHaveLength(1);
      });
      await waitFor(() => {
        paneBRef.current?.focus("end");
        expect(document.activeElement).toBe(paneB);
      });
      await user.keyboard("C");
      await waitFor(() => {
        expect(paneB!.textContent).toBe("seedC");
      });
      fireEvent.keyDown(paneB!, {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
      });
      await waitFor(() => {
        expect(paneB!.textContent).toBe("seed");
      });
    } finally {
      view.unmount();
      ydoc.destroy();
    }
  });
});

// A tiptap editor reports the user's edits through `onUpdate`. The component
// must report every one. A gate that ignored updates until an animation frame
// would make "did the app hear the edit?" a question about timing: an edit
// that arrived before the frame would be applied to ProseMirror's document
// and never reported, so the editor would show the text while the app said
// "Saved" and scheduled no save at all.
//
// Holding the frame open makes that window permanent instead of a 16ms race,
// so these tests fail deterministically if such a gate returns. Nothing about
// a frame decides whether a keystroke counts.
describe("MarkdownEditor dirty tracking", () => {
  function holdAnimationFrames(): void {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
  }

  const BODY = "# Plan\n\nBase paragraph.\n";

  function editorProps(onDirty: () => void) {
    return {
      value: BODY,
      onDirty,
      workspaceId: "workspace-1",
      path: "notes/plan.md",
      knownFiles: [],
    };
  }

  it("reports an edit that lands after the editor is rebuilt mid-session", async () => {
    holdAnimationFrames();
    const onDirty = vi.fn();
    const user = userEvent.setup();
    const ydoc = liveNote(BODY);
    const view = render(
      createElement(MarkdownEditor, {
        ...editorProps(onDirty),
        collab: { ydoc, status: "connected" as const, peerCount: 0, synced: true },
      }),
    );

    try {
      await screen.findByTestId("markdown-editor");
      view.rerender(createElement(MarkdownEditor, { ...editorProps(onDirty), collab: null }));

      const editor = await screen.findByTestId("markdown-editor");
      await waitFor(() => expect(editor.textContent).toContain("Base paragraph."));
      await user.click(editor);
      await user.type(editor, "Z");

      await waitFor(() => expect(onDirty).toHaveBeenCalled());
      expect(editor.textContent).toContain("Z");
    } finally {
      view.unmount();
      ydoc.destroy();
    }
  });
});
