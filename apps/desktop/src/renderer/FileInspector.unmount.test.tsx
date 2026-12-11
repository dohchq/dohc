// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileInspector } from "./FileInspector";
import { NO_REFRESH_CAUSES } from "./refreshCauses";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import * as orphanedDraftsModule from "./orphanedDrafts";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { getSharedLocalDocument } from "./sharedLocalDocument";

// A note stays read-only until its lossy-note check answers and the engine
// open that follows it settles.
async function waitForEditable(): Promise<void> {
  await waitFor(() => {
    const toggle = screen.getByTestId("markdown-edit-toggle");
    expect(toggle.hasAttribute("disabled")).toBe(false);
    expect(toggle.getAttribute("aria-disabled")).not.toBe("true");
  });
}
import { documentVersionKey } from "./documentVersionKey";
import {
  codeEditorText,
  appendCodeEditorText,
  typeInMarkdownEditor,
  findTextEditorContent,
  ONE_FRAME_MS,
  advanceAutosaveDebounce,
  useAutoAdvancingFakeTimers,
  stubEditorGlobals,
  findSourceEditor,
  findEnabledMarkdownEditToggle,
} from "./FileInspector.editor-fixture";
import {
  settleAfterUnmount,
  resetOrphanedDraftsAndSettle,
  TEST_CONTENT_HASH,
} from "./FileInspector.draft-fixture";
import { type DraftFlush } from "./useAutosavedTextDraft";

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
      const onSaveStateChange = vi.fn();
      render(
        <FileInspector workspaceId="ws-1" path="a.md" onSaveStateChange={onSaveStateChange} />,
      );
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
        expect(onSaveStateChange).toHaveBeenLastCalledWith(
          expect.objectContaining({ kind: "saving" }),
        );
        expect(screen.getByTestId("markdown-save-state").dataset.state).not.toBe("saved");
        expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(2);
        expect(bridgeMock.writeWorkspaceText.mock.calls[1]![0].text).toContain(newestText);
        expect(screen.getByTestId("markdown-editor").textContent).toContain(newestText);
        vi.useRealTimers();
        fireEvent.click(screen.getByTestId("markdown-edit-toggle"));
        expect(codeEditorText(await findSourceEditor())).toContain(newestText);
        await act(async () => {
          latest.resolve({ status: "written", contentHash: "latest-save" });
        });
        expect(onSaveStateChange).toHaveBeenLastCalledWith(
          expect.objectContaining({ kind: "saved-here" }),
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

  it("writes a list property still being typed and a pending body edit when the editor goes", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValueOnce({
      text: "---\nid: note-1\ntitle: Plan\ntags:\n  - kyoto\n---\n\n# Plan\n",
      truncated: false,
      contentHash: TEST_CONTENT_HASH,
    });
    const user = userEvent.setup();
    const view = render(<FileInspector workspaceId="ws-1" path="a.md" />);

    await screen.findByTestId("view-markdown");
    await waitForEditable();
    const editor = await screen.findByTestId("markdown-editor");
    await user.click(editor);
    await user.type(editor, "Draft!");
    await user.type(screen.getByLabelText("Property tags value"), ", nara");
    view.unmount();

    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1);
    const written = bridgeMock.writeWorkspaceText.mock.calls[0]?.[0].text;
    expect(written).toContain("tags:\n  - kyoto\n  - nara\n");
    expect(written).toContain("Draft!");
  });

  it("does not expose properties editing for truncated markdown reads", async () => {
    const user = userEvent.setup();
    bridgeMock.readWorkspaceText.mockResolvedValueOnce({
      text: "---\nid: note-1\ntitle: Plan\nstatus: draft\n---\n\n# Plan\n",
      truncated: true,
      contentHash: null,
    });
    const view = render(<FileInspector workspaceId="ws-1" path="large.md" />);

    await screen.findByTestId("view-markdown");

    expect(screen.getByTestId("truncated-notice")).toBeTruthy();
    expect(screen.queryByTestId("properties-panel")).toBeNull();
    const editToggle = screen.getByTestId("markdown-edit-toggle") as HTMLButtonElement;
    expect(editToggle.getAttribute("aria-disabled")).toBe("true");
    await user.click(editToggle);
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
    view.unmount();
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it.each([{ label: "Markdown", path: "queued-unmount.md", markdown: true }])(
    "does not republish a stale $label unmount snapshot over a newer peer draft",
    async ({ path, markdown }) => {
      const initial = markdown ? "# Hello\n\n" : "Hello";
      bridgeMock.readWorkspaceText.mockResolvedValue({
        text: initial,
        truncated: false,
        contentHash: TEST_CONTENT_HASH,
      });
      let resolveFirstWrite!: (value: { status: "written"; contentHash: string }) => void;
      const firstWrite = new Promise<{
        status: "written";
        contentHash: string;
      }>((resolve) => {
        resolveFirstWrite = resolve;
      });
      bridgeMock.writeWorkspaceText.mockImplementationOnce(() => firstWrite);
      const buffer = getSharedLocalDocument(documentVersionKey("ws-1", path, undefined));
      useAutoAdvancingFakeTimers();
      try {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        const view = render(<FileInspector workspaceId="ws-1" path={path} />);
        if (markdown) {
          await screen.findByTestId("view-markdown");
          await user.click(await findEnabledMarkdownEditToggle());
        }
        const surface = markdown
          ? screen.getByTestId("markdown-editor")
          : await findTextEditorContent();

        if (markdown) {
          appendCodeEditorText(surface as HTMLElement, " first");
        } else {
          await user.click(surface);
          await user.keyboard("{End} first");
        }
        await advanceAutosaveDebounce();
        await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1));

        if (markdown) {
          appendCodeEditorText(surface as HTMLElement, " queued");
        } else {
          await user.keyboard("{End} queued");
        }
        // Discriminating assertion: auto-advance could in principle have
        // already expired the second debounce and enqueued a normal
        // autosave writer, which would satisfy the assertions below for the
        // wrong reason (a timer-driven write, not the unmount flush this
        // test pins). Assert it hasn't: this fails loudly instead of
        // passing through that path.
        expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1);
        view.unmount();

        const peerBody = markdown ? "# Peer newest\n" : "Peer newest";
        const peerSource = {};
        buffer.publishDraft(peerBody, peerSource);
        resolveFirstWrite({ status: "written", contentHash: "b".repeat(64) });
        await firstWrite;

        await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(2));
        expect(bridgeMock.writeWorkspaceText.mock.calls[1]?.[0]).toMatchObject({
          text: peerBody,
          expectedContentHash: "b".repeat(64),
        });
        expect(buffer.getSnapshot()).toMatchObject({
          body: peerBody,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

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
    let flush: (() => Promise<void>) | null = null;
    const registerFlush = (next: (() => Promise<void>) | null) => {
      flush = next;
    };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const view = render(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, mount: 1 }}
        registerDraftFlush={registerFlush}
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
        registerDraftFlush={registerFlush}
      />,
    );
    await waitFor(() => expect(bridgeMock.readWorkspaceText).toHaveBeenCalledTimes(2));
    expect(content.textContent).toContain("Base One Two");

    await waitFor(() => expect(flush).not.toBeNull());
    const flushPromise = flush!();
    const flushResult = flushPromise.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    await act(async () => {
      resolveConflict();
      await heldConflict;
    });
    expect(await flushResult).toBe("rejected");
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
    await expect(flush!()).rejects.toThrow("The file changed on disk while dohc saved it.");
    expect(screen.queryByTestId("orphaned-draft-notice")).not.toBeNull();

    await user.click(screen.getByTestId("recovery-dismiss"));
    await user.click(screen.getByTestId("recovery-dismiss-confirm"));
    await waitFor(() => expect(screen.queryByTestId("orphaned-draft-notice")).toBeNull());
    await expect(flush!()).resolves.toBeUndefined();
    expect(screen.getByTestId("view-text-save-state").getAttribute("data-state")).toBe("saved");
    view.unmount();
  });

  it("recovers a queued plain-text unmount draft when its I/O write rejects", async () => {
    const initialHash = "e".repeat(64);
    const firstHash = "f".repeat(64);
    bridgeMock.readWorkspaceText
      .mockResolvedValueOnce({
        text: "Base",
        truncated: false,
        contentHash: initialHash,
      })
      .mockResolvedValue({
        text: "Base One",
        truncated: false,
        contentHash: firstHash,
      });
    let resolveFirst!: () => void;
    const heldFirst = new Promise<{ status: "written"; contentHash: string }>((resolve) => {
      resolveFirst = () => resolve({ status: "written", contentHash: firstHash });
    });
    bridgeMock.writeWorkspaceText
      .mockImplementationOnce(() => heldFirst)
      .mockRejectedValueOnce(new Error("disk unavailable"));
    let flush: DraftFlush | null = null;
    const user = userEvent.setup();
    const view = render(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        registerDraftFlush={(next) => {
          flush = next;
        }}
      />,
    );
    const content = await findTextEditorContent();
    await user.click(content);
    await user.keyboard("{End} One");
    await waitFor(() => expect(flush).not.toBeNull());
    const firstFlush = flush!().catch(() => undefined);
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1));
    await user.keyboard(" Two");
    view.unmount();
    expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst();
      await heldFirst;
      await firstFlush;
    });
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(2));
    render(<FileInspector workspaceId="ws-1" path="notes/plain.txt" />);
    await screen.findByTestId("orphaned-draft-notice");
    fireEvent.click(screen.getByTestId("orphaned-draft-copy"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe("Base One Two"));
  });

  it("sets aside an early edit built on a read the document already moved past", async () => {
    type ReadResult = { text: string; truncated: false; contentHash: string };
    const newerHash = "2".repeat(64);
    let resolveOlder!: (value: ReadResult) => void;
    let resolveNewer!: (value: ReadResult) => void;
    const older = new Promise<ReadResult>((resolve) => {
      resolveOlder = resolve;
    });
    const newer = new Promise<ReadResult>((resolve) => {
      resolveNewer = resolve;
    });
    bridgeMock.readWorkspaceText
      .mockImplementationOnce(() => older)
      .mockImplementationOnce(() => newer);
    const capture = vi.spyOn(orphanedDraftsModule, "captureOrphanedDraft");
    const olderCell = () =>
      (screen.queryAllByLabelText("Row 1 column 1") as HTMLInputElement[]).find(
        (input) => input.value === "1",
      );
    let observer: MutationObserver | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const view = render(
        <>
          <FileInspector workspaceId="ws-1" path="data/table.csv" />
          <FileInspector workspaceId="ws-1" path="data/table.csv" />
        </>,
      );
      await waitFor(() => expect(bridgeMock.readWorkspaceText).toHaveBeenCalledTimes(2));
      await act(async () => {
        resolveNewer({ text: "a\n2", truncated: false, contentHash: newerHash });
        await newer;
      });
      const buffer = getSharedLocalDocument(
        documentVersionKey("ws-1", "data/table.csv", undefined),
      );
      await waitFor(() => expect(buffer.getSnapshot().body).toBe("a\n2"));

      // Edit the older pane the moment its cells appear, before its effects.
      const edited = new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("The older pane's cells did not appear within 10 s.")),
          10_000,
        );
        observer = new MutationObserver(() => {
          const cell = olderCell();
          if (!cell) return;
          clearTimeout(timer);
          observer?.disconnect();
          fireEvent.change(cell, { target: { value: "10" } });
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
      // Outside act, so React commits the table and runs its effects in
      // separate tasks, as it does in the app.
      resolveOlder({ text: "a\n1", truncated: false, contentHash: "1".repeat(64) });
      await edited;

      expect(capture).toHaveBeenCalledWith("ws-1", "data/table.csv", "a\n10");
      expect(buffer.getSnapshot()).toMatchObject({ body: "a\n2", contentHash: newerHash });
      await waitFor(() =>
        expect(
          (screen.getAllByLabelText("Row 1 column 1") as HTMLInputElement[]).map(
            (input) => input.value,
          ),
        ).toEqual(["2", "2"]),
      );
      view.unmount();
      expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
    } finally {
      clearTimeout(timer);
      observer?.disconnect();
      capture.mockRestore();
    }
  });

  it("does not capture the v2 plain-text draft when v1 settles after the view closes", async () => {
    const firstHash = "9".repeat(64);
    const secondHash = "a".repeat(64);
    let reads = 0;
    bridgeMock.readWorkspaceText.mockImplementation(async () => {
      reads += 1;
      return reads === 1
        ? { text: "Version one", truncated: false, contentHash: firstHash }
        : { text: "Version two", truncated: false, contentHash: secondHash };
    });
    let resolveFirst!: () => void;
    const heldFirst = new Promise<{ status: "written"; contentHash: string }>((resolve) => {
      resolveFirst = () => resolve({ status: "written", contentHash: firstHash });
    });
    bridgeMock.writeWorkspaceText
      .mockImplementationOnce(() => heldFirst)
      .mockResolvedValue({ status: "written", contentHash: secondHash });
    const user = userEvent.setup();
    const view = render(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, version: 1 }}
      />,
    );
    const firstContent = await findTextEditorContent();
    await user.click(firstContent);
    await user.keyboard("{End} v1");
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(1));

    view.rerender(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, version: 2 }}
      />,
    );
    await waitFor(() => expect(reads).toBe(2));
    const secondBuffer = getSharedLocalDocument(documentVersionKey("ws-1", "notes/plain.txt", 2));
    await waitFor(() =>
      expect(secondBuffer.getSnapshot()).toMatchObject({
        initialized: true,
        contentHash: secondHash,
      }),
    );
    const secondContent = await findTextEditorContent();
    await user.click(secondContent);
    await user.keyboard("{Control>}a{/Control}Version two v2");
    await waitFor(() =>
      expect(secondBuffer.getSnapshot()).toMatchObject({
        body: "Version two v2",
        dirty: true,
      }),
    );
    view.unmount();

    render(
      <FileInspector
        workspaceId="ws-1"
        path="notes/plain.txt"
        refreshCauses={{ ...NO_REFRESH_CAUSES, version: 2, mount: 1 }}
      />,
    );

    await act(async () => {
      resolveFirst();
      await heldFirst;
    });
    expect(screen.queryByTestId("orphaned-draft-notice")).toBeNull();
    await waitFor(() => expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledTimes(2));
    expect(bridgeMock.writeWorkspaceText.mock.calls[1]?.[0].text).toBe("Version two v2");
  });
});
