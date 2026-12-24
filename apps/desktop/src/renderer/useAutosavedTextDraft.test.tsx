// @vitest-environment jsdom

import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { documentVersionKey } from "./documentVersionKey";
import { resetOrphanedDrafts, useOrphanedDrafts } from "./orphanedDrafts";
import { loadStoredDrafts } from "./orphanedDraftStorage";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";
import {
  acquireSharedLocalDocument,
  resetSharedLocalDocumentsForTests,
} from "./sharedLocalDocument";
import { useAutosavedTextDraft } from "./useAutosavedTextDraft";
import { SeenWidgetContext, type SeenWidget } from "./canvas/seen";
import { saveShareDrafts } from "./pendingEditorDrafts";
import { RecoveryCloseGuard, resetGuardedExits } from "./RecoveryCloseGuard";

type WriteResult = Awaited<ReturnType<DohcDesktopBridge["writeWorkspaceText"]>>;
const releases: Array<() => void> = [];

function documentProps(workspaceId: string, path: string, body: string) {
  const { buffer, release } = acquireSharedLocalDocument(
    documentVersionKey(workspaceId, path, undefined),
  );
  releases.push(release);
  const contentReadTicket = buffer.beginRead();
  const contentHash = `${workspaceId}-hash`;
  buffer.initializeRead(body, contentHash, contentReadTicket);
  return {
    workspaceId,
    path,
    body,
    contentHash,
    contentReadTicket,
    contentRequestId: 1,
    latestContentRequestId: 1,
    switchReadPending: false,
    switchUnresyncedRef: { current: false },
    refreshAfterConflict: vi.fn(),
    localBuffer: buffer,
  };
}

let disk = draftFilesForTests();

beforeEach(() => {
  disk = draftFilesForTests();
  resetOrphanedDrafts();
  resetSharedLocalDocumentsForTests();
});

afterEach(() => {
  cleanup();
  resetGuardedExits();
  for (const release of releases.splice(0)) release();
  resetOrphanedDrafts();
  resetSharedLocalDocumentsForTests();
  vi.unstubAllGlobals();
});

describe("useAutosavedTextDraft", () => {
  it("tells the widget it is in which file a change from elsewhere came with", () => {
    const edited = vi.fn();
    const widget = { edited, editing: () => () => {} } as unknown as SeenWidget;
    const props = documentProps("workspace", "notes.txt", "before");
    const editor = renderHook(useAutosavedTextDraft, {
      initialProps: props,
      wrapper: ({ children }) => <SeenWidgetContext value={widget}>{children}</SeenWidgetContext>,
    });
    editor.rerender({
      ...props,
      body: "theirs",
      contentHash: "their-hash",
      contentReadTicket: props.localBuffer.beginRead(),
      contentRequestId: 2,
      latestContentRequestId: 2,
    });
    expect(editor.result.current.draft).toBe("theirs");
    expect(edited.mock.calls).toEqual([[false, "their-hash"]]);
  });
  it.each(["notes.txt", ".env", "storage-refused.txt"])(
    "captures a stalled exit for %s and fences late completion",
    async (path) => {
      vi.useFakeTimers();
      const held = deferred<WriteResult>();
      const later = deferred<WriteResult>();
      const writeWorkspaceText = vi
        .fn()
        .mockReturnValueOnce(held.promise)
        .mockReturnValueOnce(later.promise);
      vi.stubGlobal("dohcDesktop", {
        ...disk.calls,
        platform: "linux",
        writeWorkspaceText,
        onExitRound: () => () => {},
        holdQuit: async () => {},
      });
      if (path === "storage-refused.txt") disk.fail(Error("quota"));
      const close = vi.spyOn(window, "close").mockImplementation(() => {
        window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
      });
      const editor = renderHook(useAutosavedTextDraft, {
        initialProps: documentProps("workspace", path, "before"),
        wrapper: ({ children }) => <RecoveryCloseGuard>{children}</RecoveryCloseGuard>,
      });
      try {
        act(() => editor.result.current.setDraft("first edit"));
        await act(async () => {
          window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
        });
        expect(writeWorkspaceText).toHaveBeenCalledOnce();
        act(() => editor.result.current.setDraft("latest edit"));
        act(() => {
          window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(close).toHaveBeenCalledOnce();
        const persisted = path === "notes.txt";
        expect(loadStoredDrafts(Date.now())).toEqual(
          persisted ? [expect.objectContaining({ text: "latest edit" })] : [],
        );
        expect(screen.queryByTestId("recovery-close-warning") !== null).toBe(!persisted);
        expect(editor.result.current.saveState.kind).toBe("error");
        act(() => editor.result.current.setDraft("newer edit"));
        await act(async () => {
          held.resolve({ status: "written", contentHash: "first-saved" });
        });
        expect(editor.result.current.draft).toBe("newer edit");
        expect(editor.result.current.saveState.kind).not.toBe("saved-here");
        expect(writeWorkspaceText).toHaveBeenCalledTimes(2);
        expect(writeWorkspaceText.mock.calls[1]![0].text).toBe("newer edit");
        await act(async () => {
          later.resolve({ status: "written", contentHash: "newer-saved" });
        });
        expect(editor.result.current.draft).toBe("newer edit");
        expect(close).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          held.resolve({ status: "written", contentHash: "first-saved" });
          later.resolve({ status: "written", contentHash: "newer-saved" });
        });
        close.mockRestore();
        vi.useRealTimers();
      }
    },
  );
  it("holds native unload until a pending text draft is saved", async () => {
    const held = deferred<WriteResult>();
    const writeWorkspaceText = vi.fn(() => held.promise);
    vi.stubGlobal("dohcDesktop", {
      ...disk.calls,
      platform: "linux",
      writeWorkspaceText,
      onExitRound: () => () => {},
      holdQuit: async () => {},
    });
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    const editor = renderHook(useAutosavedTextDraft, {
      initialProps: documentProps("workspace", "notes.txt", "before"),
      wrapper: ({ children }) => <RecoveryCloseGuard>{children}</RecoveryCloseGuard>,
    });
    act(() => editor.result.current.setDraft("last edit"));
    const unload = new Event("beforeunload", { cancelable: true });
    act(() => {
      window.dispatchEvent(unload);
    });
    expect(unload.defaultPrevented).toBe(true);
    await waitFor(() => expect(writeWorkspaceText).toHaveBeenCalled());
    expect(close).not.toHaveBeenCalled();
    await act(async () => {
      held.resolve({ status: "written", contentHash: "saved" });
    });
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    close.mockRestore();
  });

  it("stores the pending draft when its unmount write fails", async () => {
    const heldWrite = deferred<WriteResult>();
    const writeWorkspaceText = vi
      .fn<DohcDesktopBridge["writeWorkspaceText"]>()
      .mockImplementation(() => heldWrite.promise);
    vi.stubGlobal("dohcDesktop", {
      ...disk.calls,
      platform: "linux",
      writeWorkspaceText,
    } satisfies Pick<DohcDesktopBridge, "platform" | "writeWorkspaceText">);
    const document = documentProps("workspace", "notes.txt", "disk text");
    const recovery = renderHook(() => useOrphanedDrafts("workspace", "notes.txt"));
    const editor = renderHook(useAutosavedTextDraft, { initialProps: document });
    try {
      act(() => editor.result.current.setDraft("last unsaved text\n"));
      expect(editor.result.current.getDraft()).toBe("last unsaved text\n");
      expect(writeWorkspaceText).not.toHaveBeenCalled();
      editor.unmount();
      expect(writeWorkspaceText).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace",
        relativePath: "notes.txt",
        text: "last unsaved text\n",
        expectedContentHash: "workspace-hash",
      });
      expect(loadStoredDrafts(Date.now())).toEqual([]);
      const sending = saveShareDrafts("workspace");
      await act(async () => {
        heldWrite.reject(new Error("disk unavailable"));
        await document.localBuffer.settled();
      });
      expect(await sending).toBe(false);
      await waitFor(() => {
        expect(recovery.result.current).toEqual([
          expect.objectContaining({ text: "last unsaved text\n" }),
        ]);
        expect(loadStoredDrafts(Date.now())).toEqual([
          expect.objectContaining({
            workspaceId: "workspace",
            path: "notes.txt",
            text: "last unsaved text\n",
          }),
        ]);
      });
      expect(writeWorkspaceText).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        heldWrite.resolve({ status: "written", contentHash: "saved-hash" });
        editor.unmount();
        await document.localBuffer.settled();
      });
      recovery.unmount();
    }
  });
});
