// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { FileInspector } from "./FileInspector";
import { resetEditorEditableMarkForTests } from "./MarkdownView";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { stubEditorGlobals } from "./FileInspector.editor-fixture";
import { TEST_CONTENT_HASH, settleAfterUnmount } from "./FileInspector.draft-fixture";
import { resetSharedLocalDocumentsForTests } from "./sharedLocalDocument";
import { disposeEngineDocLeasesForTests } from "./collab/engineDocLease";

// The editor's code and the collaboration code load only when the test lets
// them, so the note can finish opening first, as it can at launch.
const code = vi.hoisted(() => {
  const gate = () => {
    let release = () => {};
    const loaded = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { loaded, release };
  };
  return { editor: gate(), collaboration: gate() };
});
vi.mock("./editor/MarkdownEditor", async (importOriginal) => {
  await code.editor.loaded;
  return importOriginal();
});
vi.mock("@dohc/ydoc-projection/body-sequence-tiptap", async (importOriginal) => {
  await code.collaboration.loaded;
  return importOriginal();
});

const NOTE = "# Plan\n\nBase paragraph.\n";
// The packaged benchmark's launch headline, with whether the editor was writable as it was marked.
function watchEditableMarks() {
  const mark = performance.mark.bind(performance);
  const marked: Array<{ path: unknown; writable: boolean }> = [];
  const spy = vi
    .spyOn(performance, "mark")
    .mockImplementation((name: string, options?: PerformanceMarkOptions) => {
      if (name === "dohc:launch:editor-editable")
        marked.push({
          path: (options?.detail as { path?: unknown } | undefined)?.path,
          writable: !!document.querySelector(
            "[data-testid='view-markdown'] .ProseMirror[contenteditable='true']",
          ),
        });
      return mark(name, options);
    });
  return { marked, restore: () => spy.mockRestore() };
}

function heldOpenBridge() {
  const serverDoc = markdownToYDoc(NOTE);
  let bind = () => {};
  const bridge = {
    platform: "linux" as const,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
      text: NOTE,
      truncated: false,
      contentHash: TEST_CONTENT_HASH,
    })),
    writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
      status: "written",
      contentHash: TEST_CONTENT_HASH,
    })),
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    })),
    readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    openEngineYDocSession: vi.fn(
      () =>
        new Promise<{ available: boolean; initialUpdate?: Uint8Array; lineageGeneration?: number }>(
          (resolve) => {
            bind = () =>
              resolve({
                available: true,
                initialUpdate: Y.encodeStateAsUpdate(serverDoc),
                lineageGeneration: 1,
              });
          },
        ),
    ),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    closeEngineYDocSession: vi.fn(async () => undefined),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
    onEngineYDocSaveState: vi.fn(() => () => undefined),
  };
  return { bridge, bind: () => act(() => bind()) };
}

// The note's pane is tall once it shows the note's text, as the read view or
// as the editor, and empty until then. `tall` holds the editor's content short
// until its nodes and images have rendered.
function stubPaneLayout(tall: () => boolean = () => true) {
  const pane = (element: Element) => element.matches("[data-testid='view-markdown']");
  const scrollHeight = vi
    .spyOn(HTMLElement.prototype, "scrollHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return pane(this) && tall() && this.textContent?.includes("Base paragraph.") ? 2_000 : 0;
    });
  const clientHeight = vi
    .spyOn(HTMLElement.prototype, "clientHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return pane(this) ? 200 : 0;
    });
  return () => {
    scrollHeight.mockRestore();
    clientHeight.mockRestore();
  };
}

afterEach(async () => {
  cleanup();
  await settleAfterUnmount();
  await disposeEngineDocLeasesForTests();
  resetSharedLocalDocumentsForTests();
  resetEditorEditableMarkForTests();
  vi.unstubAllGlobals();
});

describe("a live note whose editor code loads after it opens", () => {
  // A restored tab passes no onEditorReady, unlike a new page.
  it("keeps its read-only text and its place until the editor replaces it, with no loading rows between, and marks the editable editor once", async () => {
    stubEditorGlobals();
    const { bridge, bind } = heldOpenBridge();
    vi.stubGlobal("dohcDesktop", bridge);

    const frames: Array<{ text: boolean; rows: boolean; editor: boolean; top: number }> = [];
    const observer = new MutationObserver(() => {
      const pane = document.querySelector("[data-testid='view-markdown']");
      frames.push({
        text: !!pane?.textContent?.includes("Base paragraph."),
        rows: !!document.body.textContent?.includes("Loading editor…"),
        editor: !!pane?.querySelector("[data-testid='markdown-editor']"),
        top: pane?.scrollTop ?? 0,
      });
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    const restoreLayout = stubPaneLayout();
    const editable = watchEditableMarks();
    try {
      render(<FileInspector workspaceId="ws-1" path="a.md" />);
      await waitFor(() =>
        expect(screen.getByTestId("view-markdown").textContent).toContain("Base paragraph."),
      );
      await waitFor(() => expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
      act(() => {
        const pane = screen.getByTestId("view-markdown");
        pane.scrollTop = 600;
        pane.dispatchEvent(new Event("scroll"));
      });

      bind();
      await act(async () => {});
      expect(screen.getByTestId("view-markdown").textContent).toContain("Base paragraph.");
      expect(editable.marked).toEqual([]);

      code.editor.release();
      await act(async () => {
        await import("./editor/MarkdownEditor");
      });
      await act(async () => {});
      expect(screen.getByTestId("view-markdown").textContent).toContain("Base paragraph.");
      expect(editable.marked).toEqual([]);

      code.collaboration.release();
      await screen.findByTestId("markdown-editor");
      await waitFor(() =>
        expect(screen.getByTestId("view-markdown").textContent).toContain("Base paragraph."),
      );
      expect(editable.marked).toEqual([{ path: "a.md", writable: true }]);
    } finally {
      observer.disconnect();
      restoreLayout();
      editable.restore();
    }

    const shown = frames.findIndex((frame) => frame.text);
    expect(shown).toBeGreaterThanOrEqual(0);
    expect(frames.slice(shown).filter((frame) => frame.rows || !frame.text)).toEqual([]);
    expect(frames.find((frame) => frame.editor)?.top).toBe(600);
  });

  // The editor attaches while live editing is paused, so only the view's passive effect, after
  // MarkdownEditor applies `editable`, can mark it.
  it("marks the editor editable once, after a read-only editor becomes writable", async () => {
    stubEditorGlobals();
    const { bridge, bind } = heldOpenBridge();
    vi.stubGlobal("dohcDesktop", bridge);
    const restoreLayout = stubPaneLayout();
    const editable = watchEditableMarks();
    try {
      const view = render(
        <FileInspector workspaceId="ws-1" path="a.md" liveEditingPaused="refused" />,
      );
      await waitFor(() => expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
      bind();
      await screen.findByTestId("markdown-editor");
      await waitFor(() =>
        expect(
          screen.getByTestId("view-markdown").querySelector(".tiptap[contenteditable='false']"),
        ).not.toBeNull(),
      );
      await act(async () => {});
      expect(editable.marked).toEqual([]);

      view.rerender(<FileInspector workspaceId="ws-1" path="a.md" />);
      await waitFor(() => expect(editable.marked).toEqual([{ path: "a.md", writable: true }]));
      await act(async () => {});
      expect(editable.marked).toHaveLength(1);
    } finally {
      restoreLayout();
      editable.restore();
    }
  });
});
