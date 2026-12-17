// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DohcDesktopBridge,
  EngineYDocSaveStateEvent,
  RetryEngineYDocSaveResult,
  SaveFailureReason,
  SyncStatusResult,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { documentVersionKey } from "../documentVersionKey";
import { resetOrphanedDrafts } from "../orphanedDrafts";
import { draftFilesForTests } from "../orphanedDraftFiles.testHarness";
import {
  acquireSharedLocalDocument,
  resetSharedLocalDocumentsForTests,
} from "../sharedLocalDocument";
import { useAutosavedTextDraft } from "../useAutosavedTextDraft";
import { NoticeCenter } from "../workbench/NoticeCenter";
import { WorkspaceSyncStatus } from "../workbench/WorkspaceSyncStatus";
import { ConnectionNotices } from "./connectionNotices";
import { errorDetails } from "./copyDetails";
import {
  REPLACED_DOCUMENT_SAVED,
  REPLACED_DOCUMENT_UNSAVED,
  reportDocumentReplacement,
  useDocumentSaveNotices,
} from "./useDocumentSaveNotices";
import { useShellError } from "./useShellError";

type WriteResult = Awaited<ReturnType<DohcDesktopBridge["writeWorkspaceText"]>>;
const listeners = new Set<(event: EngineYDocSaveStateEvent) => void>();
const retryEngineYDocSave =
  vi.fn<
    (payload: {
      workspaceId: string;
      path: string;
      recreateFile?: true;
    }) => Promise<RetryEngineYDocSaveResult>
  >();
const writeWorkspaceText = vi.fn<DohcDesktopBridge["writeWorkspaceText"]>();
const open = vi.fn<(path: string) => void>();
const openSystemPrivacySettings = vi.fn(async () => undefined);

const SYNCED: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  liveSessionsGeneration: 0,
  historyRecordingUnavailable: false,
  historyShareView: false,
};

// The shell's title bar status, error list and notice center, with no editor
// mounted unless a test gives one: a closing settle reports after its tab
// has gone.
function Shell(props: { workspaceId?: string; folderLocked?: boolean; children?: ReactNode }) {
  const workspaceId = props.workspaceId ?? "ws-1";
  const shell = useShellError(workspaceId);
  const failedSaves = useDocumentSaveNotices({
    workspaceId,
    folderLocked: props.folderLocked ?? false,
    report: shell.reportShellFailure,
    clear: shell.clearIdentity,
    open,
  });
  return (
    <>
      <WorkspaceSyncStatus syncStatus={SYNCED} failedSaves={failedSaves} />
      <ConnectionNotices
        notices={shell.shellErrors.map((error) => ({
          id: error.id,
          ...(error.title ? { title: error.title } : {}),
          ...(error.tone ? { tone: error.tone } : {}),
          message: error.message,
          copy: { report: errorDetails(error.details ?? []) },
          atMs: error.atMs,
          canRetry: error.retry !== null,
          seen: error.seen,
        }))}
        reportFailure={shell.reportShellFailure}
        onRetry={shell.retryShellError}
        onHide={shell.hideShellError}
        onDismiss={shell.dismissShellError}
      />
      {props.children}
    </>
  );
}

function ActionNotices() {
  const shell = useShellError("ws-1");
  useDocumentSaveNotices({
    workspaceId: "ws-1",
    report: shell.reportShellFailure,
    clear: shell.clearIdentity,
    open,
  });
  return (
    <NoticeCenter
      workspaceId="ws-1"
      host="corner"
      activeAgentRun={null}
      onOpenHistory={() => {}}
      workspaceErrors={shell.shellErrors.map((error) => ({
        id: error.id,
        ...(error.title ? { title: error.title } : {}),
        message: error.message,
        copy: {
          report: errorDetails([
            ["Error", error.message],
            ["Title", error.title],
            ...(error.details ?? []),
          ]),
        },
        atMs: error.atMs,
        canRetry: error.retry !== null,
        ...(error.action ? { actionLabel: error.action.label } : {}),
        seen: error.seen,
      }))}
      onRetryWorkspaceError={shell.retryShellError}
      onWorkspaceErrorAction={shell.runShellErrorAction}
      onHideWorkspaceError={shell.hideShellError}
      onDismissWorkspaceError={shell.dismissShellError}
    />
  );
}

const releases: Array<() => void> = [];

// A plain-text file as FileInspector hands it to its editor.
function textFile(workspaceId: string, path: string, body: string) {
  const { buffer, release } = acquireSharedLocalDocument(
    documentVersionKey(workspaceId, path, undefined),
  );
  releases.push(release);
  const contentReadTicket = buffer.beginRead();
  const contentHash = `${path}-hash`;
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

// Closes a text file's tab and waits for the write it makes on the way out,
// so nothing the editor does outlives its test.
async function closeEditor(editor: { unmount: () => void }, file: ReturnType<typeof textFile>) {
  await act(async () => {
    editor.unmount();
    await file.localBuffer.settled();
  });
}

// What the renderer receives when main's write rejects: Electron prefixes
// the channel to the error's text.
const writeRejected = (text: string) =>
  new Error(`Error invoking remote method 'workspace:write-text': ${text}`);
const READ_ONLY_ON_DISK =
  "Error [EPERM]: EPERM: operation not permitted, rename 'data.csv.tmp' -> 'data.csv'";
const titleBar = () => screen.getByTestId("sync-status");

const emit = (event: Partial<EngineYDocSaveStateEvent>) =>
  act(() => {
    for (const listener of [...listeners]) {
      listener({
        sessionId: "session-1",
        workspaceId: "ws-1",
        path: "notes/a.md",
        state: { kind: "saving" },
        seq: 1,
        ...event,
      });
    }
  });
const failed = (reason: SaveFailureReason = "read-only"): Partial<EngineYDocSaveStateEvent> => ({
  state: { kind: "error", reason: "dohc could not confirm the file was saved.", issueId: null },
  saveFailure: { reason },
});

describe("document save notices", () => {
  beforeEach(() => {
    retryEngineYDocSave.mockResolvedValue("settled");
    vi.stubGlobal("dohcDesktop", {
      platform: "win32",
      ...draftFilesForTests().calls,
      onEngineYDocSaveState: (listener: (event: EngineYDocSaveStateEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      retryEngineYDocSave,
      writeWorkspaceText,
      openSystemPrivacySettings,
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
  });

  afterEach(() => {
    cleanup();
    listeners.clear();
    for (const release of releases.splice(0)) release();
    resetSharedLocalDocumentsForTests();
    resetOrphanedDrafts();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    writeWorkspaceText.mockReset();
  });

  const rows = async (user: ReturnType<typeof userEvent.setup>, path = "notes/a.md") => {
    await user.click(screen.getByTestId("notice-center-toggle"));
    const found = within(screen.getByRole("dialog", { name: "Notices" })).queryAllByText(
      `Could not save ${path}`,
    );
    await user.keyboard("{Escape}");
    return found;
  };

  it("saves again by itself once the workspace folder opens again", async () => {
    const view = render(<Shell folderLocked />);
    emit(failed());
    expect(retryEngineYDocSave).not.toHaveBeenCalled();

    view.rerender(<Shell folderLocked={false} />);
    expect(retryEngineYDocSave).toHaveBeenCalledWith({ workspaceId: "ws-1", path: "notes/a.md" });
  });

  it("keeps the warning, and opens nothing, when the note's tab closed before the folder opened", async () => {
    const user = userEvent.setup();
    retryEngineYDocSave.mockResolvedValue("closed");
    const view = render(<Shell folderLocked />);
    emit({ ...failed(), closing: true });

    view.rerender(<Shell folderLocked={false} />);
    await act(async () => {});
    expect(retryEngineYDocSave).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(await rows(user)).toHaveLength(1);
  });

  it.each(["closed", "settled"] as const)(
    "keeps a failed note in Notices and the title bar until its save arrives after a %s retry",
    async (outcome) => {
      const user = userEvent.setup();
      const retry = deferred<RetryEngineYDocSaveResult>();
      retryEngineYDocSave.mockReturnValueOnce(retry.promise);
      render(<Shell />);
      emit({ ...failed(), closing: outcome === "closed" });
      await user.click(screen.getByTestId("notice-center-toggle"));
      const row = screen.getByRole("dialog", { name: "Notices" });
      await user.click(within(row).getByRole("button", { name: "Try again" }));
      expect(retryEngineYDocSave).toHaveBeenCalledOnce();
      await user.keyboard("{Escape}");
      expect(await rows(user)).toHaveLength(1);

      await act(async () => retry.resolve(outcome));
      expect(open).toHaveBeenCalledTimes(outcome === "closed" ? 1 : 0);
      expect(titleBar().textContent).toBe("Could not save 1 file");
      expect(await rows(user)).toHaveLength(1);

      const sessionId = outcome === "closed" ? "reopened" : "session-1";
      emit({ sessionId, state: { kind: "saving" } });
      expect(await rows(user)).toHaveLength(1);
      emit({ sessionId, state: { kind: "saved-here" } });
      expect(titleBar().textContent).toBe("Saved on this computer");
      expect(screen.queryByTestId("connection-notices")).toBeNull();
    },
  );

  it("files one toast and one row with Try again and the cause in Copy, keeps one row, and clears it on a save", async () => {
    const user = userEvent.setup();
    const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(<Shell />);

    emit(failed());
    const toast = screen.getByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("Could not save notes/a.md");
    expect(toast.textContent).toContain(
      "dohc can't write to this file or its folder. Check their permissions.",
    );
    expect(within(toast).getByRole("button", { name: "Try again" })).toBeTruthy();
    await user.click(within(toast).getByRole("button", { name: "Details" }));
    await user.click(within(toast).getByRole("button", { name: "Copy details" }));
    expect(copied.mock.calls[0]![0]).toContain("Cause: Permission denied.");
    expect(copied.mock.calls[0]![0]).toContain("File: notes/a.md");
    expect(await rows(user)).toHaveLength(1);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      emit({ state: { kind: "saving" } });
      emit(failed());
    }
    expect(screen.getAllByTestId("workspace-shell-error")).toHaveLength(1);
    expect(await rows(user)).toHaveLength(1);

    emit({ state: { kind: "saved-here" } });
    expect(screen.queryByTestId("connection-notices")).toBeNull();
  });

  it("leaves another workspace's title bar and Notices alone when a save fails late", async () => {
    const late = deferred<WriteResult>();
    writeWorkspaceText
      .mockRejectedValue(writeRejected(READ_ONLY_ON_DISK))
      .mockRejectedValueOnce(writeRejected(READ_ONLY_ON_DISK))
      .mockReturnValueOnce(late.promise);
    const shell = render(<Shell workspaceId="ws-1" />);
    const document = textFile("ws-1", "notes.txt", "before");
    const editor = renderHook(useAutosavedTextDraft, { initialProps: document });
    act(() => editor.result.current.setDraft("first"));
    await act(async () => {
      await editor.result.current.saveNow();
    });
    expect(titleBar().textContent).toBe("Could not save 1 file");

    act(() => editor.result.current.setDraft("second"));
    let saving: Promise<void> | undefined;
    act(() => {
      saving = editor.result.current.saveNow();
    });
    shell.rerender(<Shell workspaceId="ws-2" />);
    expect(titleBar().textContent).toBe("Saved on this computer");
    expect(screen.queryByTestId("connection-notices")).toBeNull();

    await act(async () => {
      late.reject(writeRejected(READ_ONLY_ON_DISK));
      await saving;
    });
    expect(writeWorkspaceText).toHaveBeenCalledTimes(2);
    expect(document.localBuffer.getSnapshot().saveState.kind).toBe("error");
    expect(titleBar().textContent).toBe("Saved on this computer");
    expect(screen.queryByTestId("connection-notices")).toBeNull();

    await closeEditor(editor, document);
    expect(writeWorkspaceText).toHaveBeenCalledTimes(3);
    expect(titleBar().textContent).toBe("Saved on this computer");
    expect(screen.queryByTestId("connection-notices")).toBeNull();
  });

  it("files a replaced document's unsaved earlier edits with Try again and copy, then says where they are", async () => {
    const user = userEvent.setup();
    const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const retry = vi.fn();
    const failure = {
      setAsideFailed: true,
      cause: new Error("Storage refused the earlier edits."),
      retry,
    };
    const noticeRows = async (text: string) => {
      await user.click(screen.getByTestId("notice-center-toggle"));
      const found = within(screen.getByRole("dialog", { name: "Notices" })).queryAllByText(text, {
        exact: false,
      });
      await user.keyboard("{Escape}");
      return found;
    };
    render(<Shell />);

    act(() => reportDocumentReplacement("ws-1", "notes/a.md", true, failure));
    act(() => reportDocumentReplacement("ws-2", "notes/b.md", true, failure));
    const toast = screen.getByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("notes/a.md");
    expect(toast.textContent).toContain(REPLACED_DOCUMENT_UNSAVED);
    await user.click(within(toast).getByRole("button", { name: "Details" }));
    await user.click(within(toast).getByRole("button", { name: "Copy details" }));
    expect(copied.mock.calls[0]![0]).toContain("File: notes/a.md");
    expect(await noticeRows(REPLACED_DOCUMENT_UNSAVED)).toHaveLength(1);

    await user.click(
      within(screen.getByTestId("workspace-shell-error")).getByRole("button", {
        name: "Try again",
      }),
    );
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("connection-notices")).toBeNull();

    act(() => reportDocumentReplacement("ws-1", "notes/a.md", true, failure));
    act(() => reportDocumentReplacement("ws-1", "notes/a.md", true, failure));
    expect(screen.getAllByTestId("workspace-shell-error")).toHaveLength(1);
    expect(await noticeRows(REPLACED_DOCUMENT_UNSAVED)).toHaveLength(1);

    act(() => reportDocumentReplacement("ws-1", "notes/a.md", true, null));
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    expect(screen.getAllByTestId("workspace-shell-notice")).toHaveLength(1);
    expect(screen.getByTestId("workspace-shell-notice").textContent).toContain(
      REPLACED_DOCUMENT_SAVED,
    );
    await user.click(
      within(screen.getByTestId("workspace-shell-notice")).getByRole("button", {
        name: "Dismiss workspace notice",
      }),
    );
    expect(screen.queryByTestId("workspace-shell-notice")).toBeNull();
    expect(await noticeRows(REPLACED_DOCUMENT_UNSAVED)).toHaveLength(0);
    expect(await noticeRows(REPLACED_DOCUMENT_SAVED)).toHaveLength(1);
    await user.click(screen.getByTestId("notice-center-toggle"));
    await user.click(
      within(screen.getByRole("dialog", { name: "Notices" })).getByRole("button", {
        name: "Dismiss notice",
      }),
    );
    expect(screen.queryByTestId("connection-notices")).toBeNull();

    act(() =>
      reportDocumentReplacement("ws-1", "notes/a.md", false, { ...failure, setAsideFailed: false }),
    );
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
      "dohc could not replace this page.",
    );
    act(() => reportDocumentReplacement("ws-1", "notes/a.md", false, null));
    expect(screen.queryByTestId("connection-notices")).toBeNull();
    expect(titleBar().textContent).toBe("Saved on this computer");
  });

  it("warns once that a saved text file holds a likely secret token, clears it when the token goes, and never warns for a .env file", async () => {
    const token = `ghp_${"a".repeat(30)}`;
    writeWorkspaceText.mockResolvedValue({ status: "written", contentHash: "saved-hash" });
    render(<ActionNotices />);
    const save = async (
      editor: { result: { current: ReturnType<typeof useAutosavedTextDraft> } },
      text: string,
    ) => {
      act(() => editor.result.current.setDraft(text));
      await act(async () => {
        await editor.result.current.saveNow();
      });
    };
    const note = textFile("ws-1", "notes/keys.txt", "empty");
    const editor = renderHook(useAutosavedTextDraft, { initialProps: note });
    await save(editor, `token=${token}`);
    expect(writeWorkspaceText).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: `token=${token}` }),
    );
    const toast = screen.getByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("notes/keys.txt has a GitHub token");
    expect(toast.textContent).toContain("Move it to a .env file");
    expect(toast.textContent).not.toContain(token);

    await save(editor, `token=${token}\nmore`);
    expect(screen.getAllByTestId("workspace-shell-error")).toHaveLength(1);

    await save(editor, "token=moved");
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    await closeEditor(editor, note);

    const env = textFile("ws-1", ".env", "OLD=1");
    const envEditor = renderHook(useAutosavedTextDraft, { initialProps: env });
    await save(envEditor, `TOKEN=${token}`);
    expect(writeWorkspaceText).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: `TOKEN=${token}` }),
    );
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    await closeEditor(envEditor, env);
  });
});
