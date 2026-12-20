// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileInspector } from "./FileInspector";
import { NO_REFRESH_CAUSES } from "./refreshCauses";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import {
  codeEditorText,
  typeInMarkdownEditor,
  findTextEditorContent,
  ONE_FRAME_MS,
  advanceAutosaveDebounce,
  useAutoAdvancingFakeTimers,
  stubEditorGlobals,
  findSourceEditor,
} from "./FileInspector.editor-fixture";
import {
  settleAfterUnmount,
  resetOrphanedDraftsAndSettle,
  TEST_CONTENT_HASH,
} from "./FileInspector.draft-fixture";

import { deferred } from "../testing/deferred";
import {
  EDITOR_WRITE_STALL_MS,
  hasPendingEditorDrafts,
  settlePendingEditorDrafts,
} from "./pendingEditorDrafts";
import { loadStoredDrafts } from "./orphanedDraftStorage";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";

setupFileInspectorTests();

const MAX_FRAME_PUMPS = 5;

// user-event resolves a click or keystroke only once CodeMirror's own
// requestAnimationFrame-driven view update settles. Fake timers never
// advance on their own, so pump frames while the action is still pending
// instead of hanging forever waiting for a tick nothing will deliver.
async function settleUserEventAction<T>(pending: Promise<T>): Promise<T> {
  let done = false;
  // Both branches, not just fulfillment: this derived promise must not
  // become an unhandled rejection when `pending` itself rejects. The
  // caller's own `return pending` below is where a rejection is meant to
  // surface.
  pending.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (let i = 0; i < MAX_FRAME_PUMPS && !done; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONE_FRAME_MS);
    });
  }
  if (!done) {
    throw new Error(
      `user-event action did not settle within MAX_FRAME_PUMPS=${MAX_FRAME_PUMPS} frames`,
    );
  }
  return pending;
}

// data-testid="markdown-editor" names the editing surface, and both editing
// surfaces carry it: the source CodeMirror host in FileInspector and the
// WYSIWYG ProseMirror div in MarkdownEditor. Wait for the CodeMirror host when
// a test needs source mode. The test ids are pinned by e2e and must not change.

// Typing arms an 800ms autosave, and unmounting (tab close, tab switch: the
// inspector is keyed by the active tab) must not clear the timer without
// flushing, which would silently drop the draft. The unmount cleanup must
// fire the pending draft through writeWorkspaceText.
describe("markdown editor unmount flush", () => {
  const disk = draftFilesForTests();
  const bridgeMock = {
    platform: "linux" as const,
    ...disk.calls,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
      text: "# Hello\n",
      truncated: false as const,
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
    writeWorkspaceAsset: vi.fn<DohcDesktopBridge["writeWorkspaceAsset"]>(async () => undefined),
  };

  beforeEach(() => {
    stubEditorGlobals();
    resetOrphanedDrafts();
    disk.clear();
    bridgeMock.readWorkspaceText.mockReset().mockResolvedValue({
      text: "# Hello\n",
      truncated: false,
      contentHash: TEST_CONTENT_HASH,
    });
    bridgeMock.writeWorkspaceText.mockReset().mockResolvedValue({
      status: "written",
      contentHash: TEST_CONTENT_HASH,
    });
    bridgeMock.writeWorkspaceAsset.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("dohcDesktop", bridgeMock);
  });

  afterEach(async () => {
    // Real timers before cleanup: settleAfterUnmount below awaits real
    // promise settlement, which a still-fake, still-frozen clock would hang.
    vi.useRealTimers();
    cleanup();
    await settleAfterUnmount();
    await resetOrphanedDraftsAndSettle();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it.each([true])(
    "captures the latest local Markdown edit when its exit writer stalls (edit after capture: %s)",
    async (editAfterCapture) => {
      const held = deferred<Awaited<ReturnType<DohcDesktopBridge["writeWorkspaceText"]>>>();
      const latest = deferred<Awaited<ReturnType<DohcDesktopBridge["writeWorkspaceText"]>>>();
      bridgeMock.writeWorkspaceText
        .mockReturnValueOnce(held.promise)
        .mockReturnValueOnce(latest.promise);
      const user = userEvent.setup();
      render(<FileInspector workspaceId="ws-1" path="a.md" />);
      await screen.findByTestId("view-markdown");
      const richEditor = await screen.findByTestId("markdown-editor");
      expect(richEditor.classList.contains("dohc-code-editor")).toBe(false);
      await typeInMarkdownEditor(user, richEditor, "Draft!");
      vi.useFakeTimers();
      try {
        let drained = false;
        const drain = settlePendingEditorDrafts().then((result) => {
          drained = result;
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledOnce();
        await settleUserEventAction(
          typeInMarkdownEditor(user, screen.getByTestId("markdown-editor"), "Newest!"),
        );
        expect(drained).toBe(false);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(EDITOR_WRITE_STALL_MS);
        });
        await drain;
        expect(drained).toBe(true);
        expect(hasPendingEditorDrafts()).toBe(false);
        expect(loadStoredDrafts(Date.now())).toEqual([
          expect.objectContaining({ path: "a.md", text: expect.stringContaining("Newest!") }),
        ]);
        const newestText = editAfterCapture ? "Later!" : "Newest!";
        if (editAfterCapture) {
          await settleUserEventAction(
            typeInMarkdownEditor(user, screen.getByTestId("markdown-editor"), newestText),
          );
          expect(hasPendingEditorDrafts()).toBe(true);
        }
        await act(async () => {
          held.resolve({ status: "written", contentHash: "late-save" });
        });
        expect(screen.getByTestId("markdown-save-state").dataset.state).toBe("saving");
        expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(2);
        expect(bridgeMock.writeWorkspaceText.mock.calls[1]![0].text).toContain(newestText);
        expect(screen.getByTestId("markdown-editor").textContent).toContain(newestText);
        vi.useRealTimers();
        fireEvent.click(screen.getByTestId("markdown-edit-toggle"));
        expect(codeEditorText(await findSourceEditor())).toContain(newestText);
        await act(async () => {
          latest.resolve({ status: "written", contentHash: "latest-save" });
        });
        await waitFor(() =>
          expect(screen.getByTestId("markdown-save-state").dataset.state).toBe("recovery"),
        );
        expect(codeEditorText(await findSourceEditor())).toContain(newestText);
        expect(loadStoredDrafts(Date.now())).toEqual([
          expect.objectContaining({ text: expect.stringContaining("Newest!") }),
        ]);
      } finally {
        await act(async () => {
          held.resolve({ status: "written", contentHash: "late-save" });
          latest.resolve({ status: "written", contentHash: "latest-save" });
        });
        vi.useRealTimers();
      }
    },
  );

  it("materializes the final WYSIWYG body when its owner unmounts before debounce", async () => {
    const user = userEvent.setup();
    const view = render(<FileInspector workspaceId="ws-1" path="a.md" />);
    await screen.findByTestId("view-markdown");
    const editor = await screen.findByTestId("markdown-editor");
    expect(editor.classList.contains("dohc-code-editor")).toBe(false);
    await user.type(editor, "Latest");
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

    view.unmount();

    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1);
    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "a.md",
      text: "# LatestHello\n\n",
      expectedContentHash: TEST_CONTENT_HASH,
    });
  });

  it("does not expose a retained same-path body or hash after switching workspaces", async () => {
    const firstHash = "1".repeat(64);
    const secondHash = "2".repeat(64);
    let resolveSecondRead!: () => void;
    const heldSecondRead = new Promise<{
      text: string;
      truncated: false;
      contentHash: string;
    }>((resolve) => {
      resolveSecondRead = () =>
        resolve({
          text: "Workspace B",
          truncated: false,
          contentHash: secondHash,
        });
    });
    bridgeMock.readWorkspaceText.mockImplementation((payload) =>
      payload.workspaceId === "ws-1"
        ? Promise.resolve({
            text: "Workspace A",
            truncated: false,
            contentHash: firstHash,
          })
        : heldSecondRead,
    );
    const user = userEvent.setup();
    const view = render(<FileInspector workspaceId="ws-1" path="notes/plain.txt" />);
    await waitFor(() => {
      const content = screen.getByTestId("view-text-editor").querySelector(".cm-content");
      expect(content).toBeInstanceOf(HTMLElement);
      expect(content!.textContent).toContain("Workspace A");
    });

    view.rerender(<FileInspector workspaceId="ws-2" path="notes/plain.txt" />);
    expect(screen.queryByTestId("view-text-editor")).toBeNull();
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecondRead();
      await heldSecondRead;
    });
    const content = await waitFor(() => {
      const next = screen.getByTestId("view-text-editor").querySelector(".cm-content");
      expect(next).toBeInstanceOf(HTMLElement);
      expect(next!.textContent).toContain("Workspace B");
      return next as HTMLElement;
    });
    await user.click(content);
    await user.keyboard("{End} edit");
    view.unmount();
    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledWith({
      workspaceId: "ws-2",
      relativePath: "notes/plain.txt",
      text: "Workspace B edit",
      expectedContentHash: secondHash,
    });
  });

  it("sets aside the newest plain-text draft when the file changes during its write", async () => {
    useAutoAdvancingFakeTimers();
    const initialHash = "4".repeat(64);
    const externalHash = "5".repeat(64);
    const freshHash = "6".repeat(64);
    bridgeMock.readWorkspaceText
      .mockResolvedValueOnce({
        text: "Base",
        truncated: false,
        contentHash: initialHash,
      })
      .mockResolvedValue({
        text: "External",
        truncated: false,
        contentHash: externalHash,
      });
    let resolveConflict!: () => void;
    const heldConflict = new Promise<{
      status: "conflict";
      currentContentHash: string;
    }>((resolve) => {
      resolveConflict = () => resolve({ status: "conflict", currentContentHash: externalHash });
    });
    bridgeMock.writeWorkspaceText
      .mockImplementationOnce(() => heldConflict)
      .mockResolvedValue({ status: "written", contentHash: freshHash });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const view = render(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, mount: 1 }}
      />,
    );
    const content = await findTextEditorContent();
    await user.click(content);
    await user.keyboard("{End} One");
    await advanceAutosaveDebounce();
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1));
    expect(bridgeMock.writeWorkspaceText.mock.calls[0]?.[0]).toEqual({
      workspaceId: "ws-1",
      relativePath: "notes/plain.txt",
      text: "Base One",
      expectedContentHash: initialHash,
    });

    await user.keyboard(" Two");
    expect(content.textContent).toContain("Base One Two");
    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, mount: 2 }}
      />,
    );
    await waitFor(() => expect(bridgeMock.readWorkspaceText).toHaveBeenCalledTimes(2));
    expect(content.textContent).toContain("Base One Two");

    await act(async () => {
      resolveConflict();
      await heldConflict;
    });
    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(content.textContent).toBe("External"));
    await screen.findByTestId("orphaned-draft-notice");
    fireEvent.click(screen.getByTestId("orphaned-draft-copy"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe("Base One Two"));
    expect(screen.getByTestId("view-text-save-state").getAttribute("data-state")).toBe("error");

    await advanceAutosaveDebounce();
    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1);
    await user.click(content);
    await user.keyboard("{End} Fresh");
    await advanceAutosaveDebounce();
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(2));
    expect(bridgeMock.writeWorkspaceText.mock.calls[1]?.[0]).toEqual({
      workspaceId: "ws-1",
      relativePath: "notes/plain.txt",
      text: "External Fresh",
      expectedContentHash: externalHash,
    });
    expect(screen.queryByTestId("orphaned-draft-notice")).not.toBeNull();

    await user.click(screen.getByTestId("recovery-dismiss"));
    await user.click(screen.getByTestId("recovery-dismiss-confirm"));
    await waitFor(() => expect(screen.queryByTestId("orphaned-draft-notice")).toBeNull());
    expect(screen.getByTestId("view-text-save-state").getAttribute("data-state")).toBe("saved");
    view.unmount();
  });
  it("sets a plain-text draft aside once when the app exits during a write the file's change refuses", async () => {
    useAutoAdvancingFakeTimers();
    const externalHash = "5".repeat(64);
    bridgeMock.readWorkspaceText
      .mockResolvedValueOnce({ text: "Base", truncated: false, contentHash: "4".repeat(64) })
      .mockResolvedValue({ text: "External", truncated: false, contentHash: externalHash });
    const write = deferred<Awaited<ReturnType<DohcDesktopBridge["writeWorkspaceText"]>>>();
    bridgeMock.writeWorkspaceText.mockImplementationOnce(() => write.promise);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const view = render(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, mount: 1 }}
      />,
    );
    const content = await findTextEditorContent();
    await user.click(content);
    await user.keyboard("{End} One");
    await advanceAutosaveDebounce();
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1));
    // Someone else's change to the file arrives while the write waits.
    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, mount: 2 }}
      />,
    );
    await waitFor(() => expect(bridgeMock.readWorkspaceText).toHaveBeenCalledTimes(2));

    // Quitting waits for the write, which the change refuses.
    const exit = settlePendingEditorDrafts();
    await act(async () => {
      write.resolve({ status: "conflict", currentContentHash: externalHash });
      await exit;
    });
    await waitFor(() => expect(content.textContent).toBe("External"));
    expect(loadStoredDrafts(Date.now()).map((draft) => draft.text)).toEqual(["Base One"]);
  });

  // History saved the text, then the file changed before the text reached it.
  async function closeDuringKeptSave(typedDuringSave: string) {
    useAutoAdvancingFakeTimers();
    const externalHash = "5".repeat(64);
    bridgeMock.readWorkspaceText
      .mockResolvedValueOnce({ text: "Base", truncated: false, contentHash: "4".repeat(64) })
      .mockResolvedValue({ text: "External", truncated: false, contentHash: externalHash });
    const kept = deferred<Awaited<ReturnType<DohcDesktopBridge["writeWorkspaceText"]>>>();
    bridgeMock.writeWorkspaceText.mockReturnValueOnce(kept.promise);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, mount: 1 }}
      />,
    );
    const content = await findTextEditorContent();
    await user.click(content);
    await user.keyboard("{End} One");
    await advanceAutosaveDebounce();
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1));
    if (typedDuringSave) await user.keyboard(typedDuringSave);
    const closing = settlePendingEditorDrafts();
    await act(async () => {
      kept.resolve({ status: "conflict", currentContentHash: externalHash, keptInHistory: true });
    });
    expect(await closing).toBe(true);
    await waitFor(() => expect(content.textContent).toBe("External"));
    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1);
  }

  it("says History kept a save the file changed under, and sets nothing aside", async () => {
    await closeDuringKeptSave("");
    const chip = screen.getByTestId("view-text-save-state");
    expect(chip.getAttribute("data-state")).toBe("kept-in-history");
    expect(chip.textContent).toContain("Kept in History");
    expect(screen.queryByTestId("orphaned-draft-notice")).toBeNull();
    expect(loadStoredDrafts(Date.now())).toEqual([]);
  });

  it("sets aside what the person typed after a save History kept", async () => {
    await closeDuringKeptSave(" Two");
    await screen.findByTestId("orphaned-draft-notice");
    expect(loadStoredDrafts(Date.now())).toEqual([
      expect.objectContaining({ path: "notes/plain.txt", text: "Base One Two" }),
    ]);
  });
});
