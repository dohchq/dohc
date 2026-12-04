// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECKPOINT_FAILURE_MESSAGE,
  IMPORT_FAILURE_MESSAGE,
} from "../../workspaces/typingRecoveryWords";
import { ipcErrorMessage } from "../ipcError";
import { SHELL_ERROR_MAX_CHARS, TRIED_AGAIN, UNDO_ENDED, useShellError } from "./useShellError";
import { STALL_MS } from "../ui/useShownAfter";
import { formatClock } from "../time";
import {
  SyncedDeletionRevivalError,
  SyncedDeletionStaleError,
} from "../../workspaces/syncedDeletionRefusal";
import { shareCaptureNoticeState } from "../../workspaces/shareCaptureNotice";
import { CreationPartialError } from "@dohc/cli/creation";
import { errorDetails, TextNotSavedError } from "./copyDetails";
import { SHARE_CHAT_REFUSED } from "../../notices/settlementRefusal";
import { flushDatasetSourceCapture } from "../../workspaces/datasetSourceCapture";
import {
  CollectionMoveUnfinishedError,
  ipcWireError,
  VOLUME_SHARES_NEW_FILES_WORDS,
} from "../../ipc/errorWords";
import { sharedViewRefusal, sharedViewRefusalWords } from "../../testing/sharedViewRefusal.fixture";
import { createOwnedProjectionRepairer } from "../../workspaces/ownedProjectionRepair";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

describe("useShellError", () => {
  it("cuts a long message at its limit with no space before the …", () => {
    const { result } = renderHook(() => useShellError("ws-a", vi.fn()));
    act(() =>
      result.current.reportShellFailure({
        message: `${"a".repeat(SHELL_ERROR_MAX_CHARS - 2)} ${"b".repeat(10)}`,
      }),
    );
    expect(result.current.shellErrors[0]?.message).toBe(
      `${"a".repeat(SHELL_ERROR_MAX_CHARS - 2)}…`,
    );
  });

  it.each(["refresh first", "search first"])(
    "shows one plain refusal from workspace search: %s",
    async (order) => {
      const error = new Error(
        `Error invoking remote method 'desktop:search-workspace': ${String(ipcWireError(await sharedViewRefusal()))}`,
      );
      const retry = vi.fn();
      const { result } = renderHook(() => useShellError("ws-a", retry));
      const refresh = () =>
        result.current.reportShellFailure({
          message: sharedViewRefusalWords,
          retry,
          noDismiss: true,
          kind: "share-collision-record",
          identity: "share-collision-record",
        });
      const read = () => result.current.reportSearchError(error, vi.fn());
      act(() => {
        if (order === "refresh first") {
          refresh();
          read();
        } else {
          read();
          refresh();
        }
      });
      expect(result.current.shellErrors, "One refusal has one Notices row").toHaveLength(1);
      expect(result.current.shellErrors[0]).toMatchObject({
        identity: "share-collision-record",
        kind: "share-collision-record",
        noDismiss: true,
        message: sharedViewRefusalWords,
        seen: false,
        retry,
      });
      const first = result.current.shellErrors[0]!;
      act(() => result.current.hideShellError(first.id));
      act(read);
      expect(result.current.shellErrors).toHaveLength(1);
      expect(result.current.shellErrors[0]).toMatchObject({
        id: first.id,
        message: sharedViewRefusalWords,
        seen: true,
      });
      act(() => result.current.retryShellError(first.id));
      expect(retry).toHaveBeenCalledOnce();
      expect(result.current.shellErrors).toHaveLength(1);
      act(() => result.current.clearIdentity("share-collision-record"));
      expect(result.current.shellErrors).toEqual([]);
    },
  );

  it.each(["cause", "message"] as const)(
    "shows one plain Apps listing refusal through its %s",
    async (field) => {
      const error = new Error(
        `Error invoking remote method 'desktop:list-sites': ${String(ipcWireError(await sharedViewRefusal()))}`,
      );
      const retry = vi.fn();
      const { result } = renderHook(() => useShellError("ws-a", retry));
      const report = () =>
        result.current.reportShellFailure(
          field === "cause"
            ? {
                message: "Could not load apps.",
                cause: error,
                identity: "apps-list",
                title: "Could not load",
              }
            : { message: error.message, identity: "apps-list" },
        );
      act(report);
      expect(
        result.current.shellErrors[0]?.identity,
        "A refused read uses the shared-view row",
      ).toBe("share-collision-record");
      expect(result.current.shellErrors[0]).toMatchObject({
        message: sharedViewRefusalWords,
        noDismiss: true,
        retry,
      });
      expect(result.current.shellErrors[0]?.title).toBeUndefined();
      act(report);
      expect(result.current.shellErrors).toHaveLength(1);
      expect(result.current.shellErrors[0]?.message).toBe(sharedViewRefusalWords);
    },
  );

  it.each(["reader first", "refresh first"])(
    "copies only a refresh's filesystem cause on the shared-view row: %s",
    (order) => {
      const wrapped = new Error(
        `Error invoking remote method 'desktop:list-sites': CapturePartialFailureError [share-collision-record]: ${sharedViewRefusalWords}`,
      );
      const cause = [["Cause", "EBUSY: resource busy or locked"]] as const;
      const retry = vi.fn();
      const { result } = renderHook(() => useShellError("ws-a", retry));
      const refresh = (details?: typeof cause) =>
        result.current.reportShellFailure({
          message: sharedViewRefusalWords,
          ...(details ? { details } : {}),
          retry,
          noDismiss: true,
          kind: "share-collision-record",
          identity: "share-collision-record",
          repeat: true,
        });
      const read = () =>
        result.current.reportShellFailure({
          message: "Could not load apps.",
          cause: wrapped,
          identity: "apps-list",
          title: "Could not load",
        });
      const row = () => {
        expect(result.current.shellErrors, "One refusal has one Notices row").toHaveLength(1);
        return result.current.shellErrors[0]!;
      };
      let reader: ReturnType<typeof row> | undefined;
      if (order === "reader first") {
        act(read);
        reader = row();
        expect(reader.details, "A reader alone gives no Cause").toBeUndefined();
      }
      act(() => refresh(cause));
      const first = row();
      expect(first.details, "A refresh adds its filesystem cause").toEqual(cause);
      if (reader)
        expect(first, "A refresh keeps the reader's row").toMatchObject({
          id: reader.id,
          atMs: reader.atMs,
          seen: reader.seen,
        });
      act(read);
      expect(row(), "A later reader keeps the refresh's Cause").toMatchObject({
        id: first.id,
        message: sharedViewRefusalWords,
        details: cause,
      });
      expect(row().title).toBeUndefined();
      act(() => refresh());
      expect(row().details, "A refresh with no filesystem cause has no Cause").toBeUndefined();
    },
  );

  it("shows a mounted share's search refusal on the general row in an ordinary workspace", async () => {
    const error = new Error(
      `Error invoking remote method 'desktop:search-workspace': ${String(ipcWireError(await sharedViewRefusal()))}`,
    );
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() => result.current.reportSearchError(error, retry));
    expect(result.current.shellErrors).toHaveLength(1);
    const row = result.current.shellErrors[0]!;
    expect(row, "The general row keeps the caller's retry and kind").toMatchObject({
      message: sharedViewRefusalWords,
      retry,
      kind: "workspace-search",
    });
    expect(row.details, "The general row copies no wire text").toBeUndefined();
    expect(row.noDismiss, "An ordinary workspace can dismiss the refusal").toBeUndefined();
  });

  it("shows a projection repair refusal on the shared-view row", async () => {
    const refusal = await sharedViewRefusal();
    const rootPath = "/refused-projection";
    const repair = createOwnedProjectionRepairer({
      projectionStatus: vi.fn(async () => ({ state: "current" as const })),
      reconcile: vi.fn(async () => {
        throw refusal;
      }),
    });
    const received = await repair({
      rootPath,
      target: { kind: "standalone", workspaceId: "ws-a" },
    }).catch(
      (error) =>
        new Error(
          `Error invoking remote method 'desktop:list-sites': ${String(ipcWireError(error))}`,
        ),
    );
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a", retry));
    act(() => result.current.reportShellError("Could not load apps.", received));
    expect(
      result.current.shellErrors[0]?.identity,
      "A projection repair uses the shared-view row",
    ).toBe("share-collision-record");
    expect(result.current.shellErrors[0]).toMatchObject({
      message: sharedViewRefusalWords,
      noDismiss: true,
      retry,
    });
  });

  it("drops a late History refusal from the previous workspace", () => {
    const { result, rerender } = renderHook(({ workspaceId }) => useShellError(workspaceId), {
      initialProps: { workspaceId: "before" },
    });
    const oldReport = result.current.reportShellError;
    rerender({ workspaceId: "after" });
    act(() => oldReport("Could not restore this file.", new SyncedDeletionRevivalError("old.txt")));
    expect(result.current.shellErrors).toEqual([]);
    act(() =>
      result.current.reportShellError(
        "Could not restore this file.",
        new SyncedDeletionRevivalError("current.txt"),
      ),
    );
    expect(result.current.shellErrors[0]!.title).toContain("current.txt");
  });
  it("keeps a History deletion refusal in the toast and Notices when the toast closes", () => {
    const { result } = renderHook(() => useShellError("guard-history"));
    const retry = vi.fn();
    act(() =>
      result.current.reportShellError(
        "Could not restore this file.",
        new SyncedDeletionRevivalError("tasks/trip.txt", undefined, true),
        retry,
      ),
    );
    const notice = result.current.shellErrors[0]!;
    expect(notice.title).toBe("dohc cannot bring back trip.txt, because that could stop sync");
    expect(notice.message).toBe("Copy its text from its History into a file with a new name.");
    expect(notice.details).toContainEqual([
      "Reason",
      "A sync conflict between your computers removes trip.txt. Bringing it back could stop sync between them.",
    ]);
    expect(notice.seen).toBe(false);
    expect(notice.retry).toBeNull();
    act(() => result.current.hideShellError(notice.id));
    expect(result.current.shellErrors[0]).toMatchObject({
      id: notice.id,
      seen: true,
      message: notice.message,
    });
  });
  it.each([
    [
      "a conflict choice",
      new SyncedDeletionRevivalError("tasks/trip.txt"),
      "Choose Keep this machine's copy, then copy its text from its History into a file with a new name. When your other computer shows a conflict for trip.txt, keep the removal there.",
      "trip.txt is removed on this computer and was changed on your other computer. Bringing it back could stop sync between your computers.",
    ],
    [
      "a History restore",
      new SyncedDeletionRevivalError("tasks/trip.txt", undefined, true),
      "Copy its text from its History into a file with a new name.",
      "A sync conflict between your computers removes trip.txt. Bringing it back could stop sync between them.",
    ],
    [
      "a conflict whose file changed after it appeared",
      new SyncedDeletionStaleError("tasks/trip.txt"),
      "Move your newer lines into the new file, and leave trip.txt and its copies alone. Your other files keep syncing.",
      "trip.txt changed on this computer after the conflict appeared, so either choice would overwrite the newer lines.",
    ],
  ])(
    "copies one instruction for a refused synced deletion: %s",
    (_, error, instruction, reason) => {
      const { result } = renderHook(() => useShellError("guard-copy"));
      act(() => result.current.reportShellError("dohc could not apply that choice.", error));
      const notice = result.current.shellErrors[0]!;
      expect(notice.message).toBe(instruction);
      expect(notice.details).toEqual([["Reason", reason]]);
    },
  );

  it("toasts each copy once, restores its row on restart, and clears it on open", () => {
    const open = vi.fn();
    const copies = [["n.md", "n (kept copy).md", "copy-n-1"]] as const;
    const first = renderHook(() => useShellError("ws-a"));
    act(() => first.result.current.showOutsideCopies(copies, open));
    const row = first.result.current.shellErrors[0]!;
    expect(row).toMatchObject({
      title: "Kept a copy of n.md",
      seen: false,
      retry: null,
      message: "It changed outside dohc. That change is now in n (kept copy).md.",
      action: { label: "Open copy", ends: true },
    });
    first.unmount();
    const second = renderHook(() => useShellError("ws-a"));
    act(() => second.result.current.showOutsideCopies(copies, open));
    expect(second.result.current.shellErrors[0]).toMatchObject({ seen: true });
    act(() => second.result.current.runShellErrorAction(second.result.current.shellErrors[0]!.id));
    expect(open).toHaveBeenCalledWith("n (kept copy).md");
    expect(second.result.current.shellErrors).toHaveLength(0);
    second.unmount();
    const third = renderHook(() => useShellError("ws-a"));
    act(() => third.result.current.showOutsideCopies(copies, open));
    expect(third.result.current.shellErrors).toHaveLength(0);
  });

  it("does not toast an older copy again when a newer copy disappears", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const open = vi.fn();
    const first = ["n.md", "n (kept copy).md", "copy-n-1"] as const;
    const second = ["n.md", "n (kept copy 2).md", "copy-n-2"] as const;
    act(() => result.current.showOutsideCopies([first], open));
    act(() => result.current.showOutsideCopies([first, second], open));
    act(() => result.current.showOutsideCopies([first], open));
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]).toMatchObject({ seen: true });
    expect(result.current.shellErrors[0]!.message).toContain(first[1]);
  });

  it("toasts a new receipt that reuses an older copy's file name", () => {
    const first = renderHook(() => useShellError("ws-a"));
    act(() =>
      first.result.current.showOutsideCopies([["n.md", "n (kept copy).md", "old"]], vi.fn()),
    );
    first.unmount();
    const next = renderHook(() => useShellError("ws-a"));
    act(() =>
      next.result.current.showOutsideCopies([["n.md", "n (kept copy).md", "new"]], vi.fn()),
    );
    expect(next.result.current.shellErrors).toHaveLength(1);
    expect(next.result.current.shellErrors[0]!.seen).toBe(false);
  });

  it("keeps one row per original, replaces it with the newest copy, and remembers dismissal", () => {
    const { result, unmount } = renderHook(() => useShellError("ws-a"));
    const open = vi.fn();
    const copies = [
      ["n.md", "n (kept copy).md", "copy-n-1"],
      ["m.md", "m (kept copy).md", "copy-m-1"],
    ] as const;
    act(() => result.current.showOutsideCopies(copies, open));
    expect(result.current.shellErrors).toHaveLength(2);
    act(() =>
      result.current.showOutsideCopies(
        [...copies, ["n.md", "n (kept copy 2).md", "copy-n-2"]],
        open,
      ),
    );
    expect(result.current.shellErrors).toHaveLength(2);
    const row = result.current.shellErrors.find((row) => row.identity === "outside-copy:n.md")!;
    expect(row.message).toContain("n (kept copy 2).md");
    expect(row.seen).toBe(false);
    act(() => result.current.dismissShellError(row.id));
    unmount();
    const next = renderHook(() => useShellError("ws-a"));
    act(() =>
      next.result.current.showOutsideCopies(
        [...copies, ["n.md", "n (kept copy 2).md", "copy-n-2"]],
        open,
      ),
    );
    expect(next.result.current.shellErrors).toHaveLength(1);
    expect(next.result.current.shellErrors[0]!.title).toBe("Kept a copy of m.md");
  });

  it("renders and stores nothing again when a status repeats its copies", () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useShellError("ws-a");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    // Each status answer carries a new array, so each call builds its own.
    const repeat = (copies: () => (readonly [string, string, string])[]) => {
      act(() => result.current.showOutsideCopies(copies(), vi.fn()));
      const rows = result.current.shellErrors,
        rendered = renders,
        writes = setItem.mock.calls.length;
      act(() => result.current.showOutsideCopies(copies(), vi.fn()));
      expect(result.current.shellErrors).toBe(rows);
      expect(renders).toBe(rendered);
      expect(setItem).toHaveBeenCalledTimes(writes);
    };
    repeat(() => []);
    repeat(() => [["n.md", "n (kept copy).md", "copy-n-1"]]);
    setItem.mockRestore();
  });

  it("keeps a held source error in Notices with the repair words and retry", async () => {
    const capture = {
      deferredWrites: [],
      running: true,
      settled: true,
      degraded: false,
      heldFiles: [
        {
          workspaceId: "ws-a",
          sourceVersionId: "main",
          objectId: "object",
          path: "sources/note.md",
          observedSha256: "digest",
          observedSize: 4,
          reason: "ydoc-resolution-not-representable" as const,
          observedAtMs: 1,
          attemptCount: 1,
          retryRequested: false,
        },
      ],
    };
    const adapter = { reconcileCapture: async () => capture, flushCapture: async () => capture };
    const failure = await flushDatasetSourceCapture(adapter, new AbortController().signal, [
      "sources/note.md",
    ]).catch((error) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw Error("Expected a held source refusal");
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellError(
        "dohc could not prepare this Collection change.",
        new Error(`Error invoking remote method 'dataset': Error: ${failure.message}`),
        retry,
      ),
    );
    const notice = result.current.shellErrors[0]!;
    expect(notice.message).toBe(
      "dohc could not prepare this Collection change. dohc cannot use \"sources/note.md\" for this change. dohc cannot read this file's Markdown. Common causes are nested lists in a synced workspace or deeply nested quotes. Your outside edit is still in the file on disk. Copy it first, then restore the file's earlier contents. If dohc still cannot read the file, add a newline at the end. For nested lists, make the edit in dohc after the file opens again.",
    );
    expect(notice.seen).toBe(false);
    expect(notice.retry).toBe(retry);
    act(() => result.current.hideShellError(notice.id));
    expect(result.current.shellErrors[0]).toMatchObject({ id: notice.id, seen: true });
    act(() => result.current.shellErrors[0]!.retry!());
    expect(retry).toHaveBeenCalledOnce();
  });
  it("keeps one row for where schedules run: a warning while another computer runs them, an error with Try again while none does", () => {
    const retry = vi.fn();
    const takeOver = vi.fn();
    const { result } = renderHook(() => useShellError("ws"));
    act(() =>
      result.current.showScheduleHostNotice({
        message: "This workspace's schedules run on Ice's laptop, not this computer.",
        failed: false,
        retry,
        takeOver,
      }),
    );
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]).toMatchObject({
      tone: "warning",
      retry: null,
      seen: false,
      action: { label: "Take over now", ends: true },
    });
    act(() =>
      result.current.showScheduleHostNotice({
        message: "No computer runs this workspace's schedules.",
        failed: true,
        cause: "EACCES: permission denied",
        retry,
        takeOver,
      }),
    );
    expect(result.current.shellErrors).toHaveLength(1);
    const failed = result.current.shellErrors[0]!;
    expect(failed.tone).toBeUndefined();
    expect(failed.retry).toBe(retry);
    expect(failed.details).toEqual([["Cause", "EACCES: permission denied"]]);
    act(() => result.current.runShellErrorAction(failed.id));
    expect(takeOver).toHaveBeenCalledOnce();
    act(() =>
      result.current.showScheduleHostNotice({
        message: "No computer runs this workspace's schedules.",
        failed: true,
        retry,
        takeOver,
      }),
    );
    act(() => result.current.showScheduleHostNotice(null));
    expect(result.current.shellErrors).toEqual([]);
  });
  it("routes an additional Notice action independently of its primary action", () => {
    const first = vi.fn();
    const discard = vi.fn();
    const { result } = renderHook(() => useShellError("workspace"));
    act(() =>
      result.current.reportShellFailure({
        message: "Kept typing",
        action: {
          label: "Copy your typing",
          run: first,
          additional: [{ label: "Discard your typing", run: discard }],
        },
      }),
    );
    const id = result.current.shellErrors[0]!.id;
    act(() => result.current.runShellErrorAction(id, 1));
    expect(discard).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    act(() => result.current.runShellErrorAction(id));
    expect(first).toHaveBeenCalledOnce();
  });
  it("hides only the persisted dismissal's matching restriction key", () => {
    const snapshot = { paths: ["tasks/local.yaml"], unchecked: false, checked: 1 };
    const dismissed = {
      ...snapshot,
      dismissedKey: shareCaptureNoticeState([], snapshot, false).key,
    };
    const { result } = renderHook(() => useShellError("restriction-dismissal-key"));
    act(() => result.current.reportShareCapture("share", [], dismissed, false));
    expect(result.current.shellErrors).toHaveLength(0);
    act(() => result.current.reportShareCapture("share", [], dismissed, true));
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]!.message).toContain("They are kept on this computer.");
    expect(result.current.shellErrors[0]!.seen).toBe(false);
    act(() =>
      result.current.reportShareCapture(
        "share",
        [],
        {
          ...snapshot,
          dismissedKey: shareCaptureNoticeState([], snapshot, true).key,
        },
        true,
      ),
    );
    expect(result.current.shellErrors).toHaveLength(0);
  });

  it("keeps a dismissed capture Notice dismissed across remounts until the path set changes", () => {
    const first = renderHook(() => useShellError("capture-notice-workspace"));
    const paths = ["tasks/locked.md", "tasks/another.md"];
    act(() => first.result.current.reportShareCapture("share-a", paths));
    const notice = first.result.current.shellErrors[0]!;
    expect(notice.identity).toBe("share-capture:capture-notice-workspace:share-a");
    expect(notice.title).toBe("Changes kept on this computer");
    expect(notice.message).toBe(
      "dohc could not confirm these changes reached the share. They are kept on this computer. Copy these files to another workspace.",
    );
    expect(notice.message).not.toContain(paths[0]);
    expect(errorDetails(notice.details!)).toContain(
      "File: tasks/another.md\nFile: tasks/locked.md",
    );
    act(() => first.result.current.hideShellError(notice.id));
    act(() => first.result.current.reportShareCapture("share-a", [...paths].reverse()));
    expect(first.result.current.shellErrors[0]).toMatchObject({ id: notice.id, seen: true });
    act(() => first.result.current.dismissShellError(notice.id));
    act(() => first.result.current.reportShareCapture("share-a", [...paths, paths[0]!]));
    expect(first.result.current.shellErrors).toHaveLength(0);
    first.unmount();
    const reopened = renderHook(() => useShellError("capture-notice-workspace"));
    act(() => reopened.result.current.reportShareCapture("share-a", paths));
    expect(reopened.result.current.shellErrors).toHaveLength(0);
    act(() => reopened.result.current.reportShareCapture("share-a", [paths[0]!]));
    expect(reopened.result.current.shellErrors).toHaveLength(1);
    expect(reopened.result.current.shellErrors[0]!.seen).toBe(false);
    act(() => reopened.result.current.reportShareCapture("share-a", []));
    expect(reopened.result.current.shellErrors).toHaveLength(0);
    act(() => reopened.result.current.reportShareCapture("share-a", null));
    expect(reopened.result.current.shellErrors).toHaveLength(1);
    expect(reopened.result.current.shellErrors[0]!.message).toBe(
      "dohc could not check this share's files. Copy any files you changed to another workspace now.",
    );
    expect(reopened.result.current.shellErrors[0]!.details).toBeUndefined();
    act(() =>
      reopened.result.current.reportShareCapture("share-a", [], {
        paths: ["tasks/draft.md"],
        unchecked: true,
        checked: 0,
      }),
    );
    expect(reopened.result.current.shellErrors).toHaveLength(1);
    expect(reopened.result.current.shellErrors[0]!.message).toBe(
      "dohc checked only some of this share's files. dohc could not confirm these changes reached the share. They are kept on this computer. Copy these files and any others you changed to another workspace now.",
    );
    expect(reopened.result.current.shellErrors[0]!.details).toEqual([
      ["File", "tasks/draft.md", "tasks/draft.md".length],
    ]);
  });

  it("describes a partial check with no names without claiming changes exist", () => {
    const { result } = renderHook(() => useShellError("partial-empty-share"));
    act(() =>
      result.current.reportShareCapture(
        "share",
        [],
        { paths: [], unchecked: true, checked: 256 },
        false,
      ),
    );
    expect(result.current.shellErrors[0]).toMatchObject({
      title: "Share check incomplete",
      message:
        "dohc checked only some of this share's files. Copy any files you changed to another workspace now.",
      details: undefined,
    });
  });

  it.each([true, false])(
    "keeps separate partial creations and replaces only the retried creation (record: %s)",
    (record) => {
      const { result } = renderHook(() => useShellError("ws-a"));
      const firstRetry = vi.fn();
      const secondRetry = vi.fn();
      const updatedRetry = vi.fn();
      const partial = (name: string, failedStage: "settle" | "close" = "settle") =>
        new CreationPartialError({
          kind: "partial",
          created: [record ? `tasks/${name}.md` : `${name}/frontend.js`],
          failedStage,
          reason: `${name}: ${failedStage} failed`,
          retry: {
            mode: "resume",
            instruction: "Try again.",
            ...(record ? { recordId: `rec_${name.repeat(26)}` } : {}),
          },
        });
      act(() => {
        result.current.reportShellError("Creation failed.", partial("a"), firstRetry);
        result.current.reportShellError("Creation failed.", partial("b"), secondRetry);
      });
      expect(result.current.shellErrors).toHaveLength(2);
      act(() =>
        result.current.reportShellError("Creation failed.", partial("a", "close"), updatedRetry),
      );
      expect(result.current.shellErrors).toHaveLength(2);
      const [second, updated] = result.current.shellErrors;
      expect(errorDetails(second!.details!)).toContain("Reason: b: settle failed");
      expect(errorDetails(updated!.details!)).toContain("Reason: a: close failed");
      act(() => result.current.retryShellError(second!.id));
      act(() => result.current.retryShellError(updated!.id));
      expect(secondRetry).toHaveBeenCalledOnce();
      expect(updatedRetry).toHaveBeenCalledOnce();
      expect(firstRetry).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "keeps partial creation facts in copy details and offers the human retry (record: %s)",
    (record) => {
      const retry = vi.fn();
      const partial = {
        kind: "partial" as const,
        created: [record ? "tasks/retry.md" : "form/frontend.js"],
        failedStage: "settle" as const,
        reason: "settle failed",
        retry: {
          mode: "resume" as const,
          ...(record ? { recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa" } : {}),
          instruction: "Try again with the same record ID and fields.",
        },
      };
      const error = new CreationPartialError(partial);
      const { result } = renderHook(() => useShellError("ws-a"));
      act(() => result.current.reportShellError("Creation failed.", error, retry));
      const notice = result.current.shellErrors[0]!;
      expect(notice.message).toBe(
        record
          ? "dohc created the record file but could not finish the record."
          : "dohc created form files but could not finish the form.",
      );
      const copied = errorDetails(notice.details!);
      expect(copied).toContain(`Created: ${partial.created[0]}`);
      expect(copied).toContain("Reason: settle failed");
      expect(copied).toContain(`Next: ${partial.retry.instruction}`);
      if (record) expect(copied).toContain(`Record ID: ${partial.retry.recordId}`);
      expect(notice.message).not.toContain("rec_");
      act(() => result.current.retryShellError(notice.id));
      expect(retry).toHaveBeenCalledOnce();
    },
  );

  it("offers copy details as the next action when creation cannot resume", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const paths = Array.from(
      { length: 4 },
      (_, index) => `${"long-folder/".repeat(20)}file-${index}.js`,
    );
    const error = new CreationPartialError({
      kind: "partial",
      created: paths,
      failedStage: "revision",
      reason: "Collection rules changed.",
      retry: {
        mode: "remove-and-retry",
        instruction: "Review the listed files in Files, then remove them.",
      },
    });
    act(() => result.current.reportShellError("Creation failed.", error));
    expect(result.current.shellErrors[0]).toMatchObject({
      message: "dohc created form files; copy the details to review them in Files.",
      retry: null,
    });
    const copied = errorDetails(result.current.shellErrors[0]!.details!);
    for (const path of paths) expect(copied).toContain(`Created: ${path}`);
    expect(copied).toContain(`Next: ${error.partial.retry.instruction}`);
  });

  it("shows each persisted refusal as a toast and keeps its row through retry", () => {
    const retry = vi.fn();
    const { result, rerender } = renderHook(({ workspace }) => useShellError(workspace), {
      initialProps: { workspace: "ws-a" },
    });
    const notice = {
      noticeId: "refusal-1",
      kind: "sync-refusal",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "A change needs your review",
      body: 'dohc could not apply the resolution for "doc.md". Review its conflict.',
      target: {},
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    };
    act(() => result.current.showSyncRefusals([notice], retry));
    expect(result.current.shellErrors[0]).toMatchObject({
      message: notice.body,
      seen: false,
      retry,
    });
    act(() => result.current.hideShellError(notice.noticeId));
    act(() => result.current.showSyncRefusals([notice], retry));
    expect(result.current.shellErrors[0]!.seen).toBe(true);
    act(() => result.current.retryShellError(notice.noticeId));
    expect(retry).toHaveBeenCalledOnce();
    expect(result.current.shellErrors).toHaveLength(1);
    rerender({ workspace: "ws-b" });
    expect(result.current.shellErrors).toEqual([]);
  });

  it("titles every refusal's toast", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const notice = {
      noticeId: "refusal-1",
      kind: "sync-refusal",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "A change needs your review",
      body: "dohc could not update “doc.md”. Review the file, then try sync again.",
      target: {},
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    };
    act(() => result.current.showSyncRefusals([notice], vi.fn()));
    expect(result.current.shellErrors[0]).toMatchObject({
      title: notice.title,
      message: notice.body,
    });
  });

  it("toasts a set-aside chat message once, when it happens, and leaves only its row after a restart", () => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    const notice = (noticeId: string, createdAtMs: number) => ({
      noticeId,
      kind: "sync-refusal",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "The server did not accept a chat message",
      body: "dohc set it aside and sent the messages after it. Send it again if you still need it.",
      detail: `${SHARE_CHAT_REFUSED}\nWorkspace: ws-a`,
      target: {},
      createdAtMs,
      readAtMs: null,
      postedHere: true,
    });
    // One from before this window started, as after a restart, and one that happens now.
    const before = notice("before", Math.floor(performance.timeOrigin) - 60_000),
      now = notice("now", Date.now());
    act(() => result.current.showSyncRefusals([before, now], retry));
    expect(result.current.shellErrors.find((error) => error.id === "before")).toMatchObject({
      title: before.title,
      seen: true,
      read: false,
      retry: null,
    });
    expect(result.current.shellErrors.find((error) => error.id === "now")).toMatchObject({
      title: now.title,
      seen: false,
      retry: null,
    });
  });

  it("opens the current file for a terminal binding refusal instead of retrying sync, and reads it", () => {
    const retry = vi.fn();
    const open = vi.fn();
    const read = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    const reason =
      "This file's name, location, or sharing changed before this save arrived. Open the file to continue.";
    const notice = {
      noticeId: "renamed-save",
      kind: "sync-refusal",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "dohc skipped an earlier save",
      body: reason,
      detail: reason,
      target: { path: "renamed.md" },
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    };
    act(() => result.current.showSyncRefusals([notice], retry, open, undefined, read));
    expect(result.current.shellErrors[0]).toMatchObject({ retry: null, action: { label: "Open" } });
    act(() => result.current.runShellErrorAction(notice.noticeId));
    expect(open).toHaveBeenCalledWith("renamed.md");
    expect(read).toHaveBeenCalledWith("renamed-save");
    expect(retry).not.toHaveBeenCalled();
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]).toMatchObject({ seen: true, read: true });
  });

  it("shows a held local save as a warning whose Open note reads it", () => {
    const retry = vi.fn();
    const open = vi.fn();
    const read = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    const notice = {
      noticeId: "held-save",
      kind: "markdown-write-held",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "Held a change to note.md",
      body: "Saving it would also change parts dohc can't show.",
      target: { path: "note.md" },
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    };
    act(() => result.current.showSyncRefusals([notice], retry, open, undefined, read));
    expect(result.current.shellErrors[0]).toMatchObject({
      title: notice.title,
      message: notice.body,
      tone: "warning",
      retry: null,
      action: { label: "Open note" },
    });
    act(() => result.current.runShellErrorAction(notice.noticeId));
    expect(open).toHaveBeenCalledWith("note.md");
    expect(read).toHaveBeenCalledWith("held-save");
    expect(result.current.shellErrors[0]).toMatchObject({ seen: true, read: true });
    expect(retry).not.toHaveBeenCalled();
  });

  it("keeps a held notice read when its persisted mark arrives, then removes the completed hold", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const notice = {
      noticeId: "held-save",
      kind: "markdown-write-held",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "Held a change to note.md",
      body: "Saving it would also change parts dohc can't show.",
      target: { path: "note.md" },
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    };
    const retry = vi.fn();
    act(() => result.current.showSyncRefusals([notice], retry));
    expect(result.current.shellErrors[0]).toMatchObject({ seen: false, read: false });
    act(() => result.current.showSyncRefusals([{ ...notice, readAtMs: 2 }], retry));
    expect(result.current.shellErrors[0]).toMatchObject({ seen: true, read: true });
    act(() => result.current.showSyncRefusals([{ ...notice, readAtMs: 2 }], retry));
    expect(result.current.shellErrors[0]?.seen).toBe(true);
    act(() => result.current.showSyncRefusals([], retry));
    expect(result.current.shellErrors).toEqual([]);
  });

  it("opens History when author names did not sync, instead of retrying sync, and reads it", () => {
    const retry = vi.fn();
    const openHistory = vi.fn();
    const read = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    const reason =
      "dohc could not verify who changed this file. The file will share without author names.";
    const notice = {
      noticeId: "unattributed",
      kind: "sync-refusal",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "Some author names did not sync for “n.md”",
      body: "dohc could not confirm who made one or more saves to this file, so it did not sync their author names. Other History entries keep theirs.",
      detail: `${reason}\nWorkspace: ws-a`,
      target: { path: "n.md" },
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    };
    act(() => result.current.showSyncRefusals([notice], retry, vi.fn(), openHistory, read));
    expect(result.current.shellErrors[0]).toMatchObject({
      title: notice.title,
      message: notice.body,
      tone: "warning",
      retry: null,
      action: { label: "Open History" },
    });
    act(() => result.current.runShellErrorAction(notice.noticeId));
    expect(openHistory).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith("unattributed");
    expect(result.current.shellErrors[0]).toMatchObject({ seen: true, read: true });
    expect(retry).not.toHaveBeenCalled();
  });

  it("copies a refused save's whole path, so two files with one name can be told apart", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const deep = "folder/".repeat(80);
    const notice = (noticeId: string, path: string) => ({
      noticeId,
      kind: "sync-refusal",
      workspaceId: "ws-a",
      store: "local" as const,
      recipientShareId: null,
      senderKind: null,
      senderLabel: null,
      title: "Some author names did not sync for “n.md”",
      body: "dohc could not confirm who made one or more saves to this file, so it did not sync their author names. Other History entries keep theirs.",
      detail:
        "dohc could not verify who changed this file. The file will share without author names.\nWorkspace: ws-a",
      target: { path },
      createdAtMs: 1,
      readAtMs: null,
      postedHere: true,
    });
    act(() =>
      result.current.showSyncRefusals(
        [notice("a", `${deep}notes/n.md`), notice("b", `${deep}archive/n.md`)],
        vi.fn(),
      ),
    );
    const copied = result.current.shellErrors.map((error) => errorDetails(error.details ?? []));
    expect(copied[0]).toContain(`File: ${deep}notes/n.md\n`);
    expect(copied[1]).toContain(`File: ${deep}archive/n.md\n`);
  });

  it("runs a retry exactly once, even under Strict Mode, and drops the row", () => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"), { wrapper: strict });
    act(() =>
      result.current.reportShellError("Could not refresh history.", new Error("timeout"), retry),
    );
    expect(result.current.shellErrors).toHaveLength(1);
    const id = result.current.shellErrors[0]!.id;

    act(() => result.current.retryShellError(id));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.current.shellErrors).toEqual([]);
  });

  it("keeps a share's collision-record row through its retry", () => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellFailure({
        message: "dohc did not update these shared files.",
        retry,
        noDismiss: true,
        kind: "share-collision-record",
        identity: "share-collision-record",
      }),
    );
    act(() => result.current.retryShellError(result.current.shellErrors[0]!.id));
    expect(retry).toHaveBeenCalledOnce();
    expect(result.current.shellErrors.map((error) => error.message)).toEqual([
      "dohc did not update these shared files.",
    ]);
  });

  it("keeps a newer report of the same failure when an older row's retry cannot run", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellFailure({
        message: "dohc could not finish disconnecting.",
        retry: () => false,
      }),
    );
    const older = result.current.shellErrors[0]!;
    const newer = vi.fn();
    act(() => {
      result.current.reportShellFailure({
        message: "dohc could not finish disconnecting.",
        retry: newer,
      });
      result.current.retryShellError(older.id);
    });
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]!.retry).toBe(newer);
  });

  it("keeps every row in place when a retry cannot run, so a same-time newer toast stays shown", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const { result } = renderHook(() => useShellError("ws-a"));
      act(() =>
        result.current.reportShellFailure({
          message: "dohc could not finish disconnecting.",
          retry: () => false,
        }),
      );
      act(() =>
        result.current.reportShellFailure({
          message: "dohc could not reach this server.",
          retry: vi.fn(),
        }),
      );
      const before = result.current.shellErrors;
      act(() => result.current.retryShellError(before[0]!.id));
      expect(result.current.shellErrors).toEqual(before);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps the row a retry files again before it returns", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const report = (): void =>
      result.current.reportShellFailure({
        message: "Could not load History.",
        identity: "about-history:a.md",
        retry: report,
        repeat: true,
      });
    act(report);
    act(() => result.current.retryShellError(result.current.shellErrors[0]!.id));
    expect(result.current.shellErrors.map((error) => error.message)).toEqual([
      "Could not load History.",
    ]);
  });

  it("offers to keep the Collections here, then retries what was refused, unless the person cancels", async () => {
    const keepCollectionsHere = vi.fn(async () => ({ kept: true }));
    vi.stubGlobal("dohcDesktop", { keepCollectionsHere });
    try {
      const retry = vi.fn();
      const { result } = renderHook(() => useShellError("ws-a"));
      const words =
        "dohc doesn't know which computer keeps this workspace's Collections. To keep them on this computer, choose Use this computer in dohc.";
      act(() =>
        result.current.reportShellError(
          "Could not create the Collection.",
          new Error(
            `Error invoking remote method 'desktop:dataset': CollectionsRefusalError [collections-unclaimed]: ${words}`,
          ),
          retry,
        ),
      );
      const row = result.current.shellErrors[0]!;
      expect(row.message).toBe(`Could not create the Collection. ${words}`);
      expect(row.action?.label).toBe("Use this computer");
      expect(row.retry, "only keeping them here helps").toBeNull();
      await act(async () => {
        result.current.runShellErrorAction(row.id);
      });
      expect(keepCollectionsHere).toHaveBeenCalledWith({ workspaceId: "ws-a" });
      expect(retry).toHaveBeenCalledOnce();
      expect(result.current.shellErrors).toEqual([]);
      keepCollectionsHere.mockResolvedValueOnce({ kept: false });
      act(() =>
        result.current.reportShellError(
          "Could not create the Collection.",
          new Error(
            "Error invoking remote method 'desktop:dataset': CollectionsRefusalError [collections-elsewhere] [computer=Laptop]: These Collections are on Laptop.",
          ),
          retry,
        ),
      );
      const elsewhere = result.current.shellErrors[0]!;
      expect(elsewhere.action?.label).toBe("Use this computer");
      await act(async () => {
        result.current.runShellErrorAction(elsewhere.id);
      });
      expect(retry).toHaveBeenCalledOnce();
      for (const code of ["collections-missing", "collections-changed"]) {
        act(() =>
          result.current.reportShellError(
            "Could not create the Collection.",
            new Error(
              `Error invoking remote method 'desktop:dataset': CollectionsRefusalError [${code}]: Words.`,
            ),
          ),
        );
        expect(result.current.shellErrors.at(-1)!.action).toBeUndefined();
      }
      // Nothing on this computer changes where a joined computer's Collections are.
      act(() =>
        result.current.reportShellError(
          "Could not create the Collection.",
          new Error(
            "Error invoking remote method 'desktop:dataset': CollectionsRefusalError [collections-joined]: Another computer keeps this workspace's Collections. Open this workspace there to use them.",
          ),
          retry,
        ),
      );
      expect(result.current.shellErrors.at(-1)).toMatchObject({ retry: null });
      expect(result.current.shellErrors.at(-1)!.action).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers Send as proposal on a direct-write row and clears those rows when it runs", () => {
    const send = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.showDirectWriteNotice({
        kind: "direct-write-stale",
        message: "stale",
        retry: null,
        send: { label: "Send as proposal", run: send },
      }),
    );
    act(() =>
      result.current.showDirectWriteNotice({
        kind: "direct-write-refused",
        message: "refused",
        retry: null,
        send: { label: "Send as proposal", run: send },
      }),
    );
    act(() =>
      result.current.showDirectWriteNotice({
        kind: "direct-write-failed",
        message: "failed",
        retry: vi.fn(),
        send: null,
      }),
    );
    expect(result.current.shellErrors.map((error) => [error.kind, error.action?.label])).toEqual([
      ["direct-write-stale", "Send as proposal"],
      ["direct-write-refused", "Send as proposal"],
      ["direct-write-failed", undefined],
    ]);
    act(() => result.current.runShellErrorAction(result.current.shellErrors[1]!.id));
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.current.shellErrors.map((error) => error.kind)).toEqual(["direct-write-failed"]);
  });

  it("runs a success notice's undo once and drops the row", () => {
    const undo = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"), { wrapper: strict });
    act(() => result.current.showSuccessNotice('Deleted "Stamp"', undo));
    expect(result.current.shellErrors[0]).toMatchObject({
      tone: "success",
      retry: null,
      action: { label: "Undo" },
    });
    const id = result.current.shellErrors[0]!.id;

    act(() => result.current.runShellErrorAction(id));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(result.current.shellErrors).toEqual([]);
  });

  it("replaces a row that says the same thing or has the same kind", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() => result.current.reportShellError("Could not refresh history.", new Error("a")));
    act(() => result.current.reportShellError("Could not refresh history.", new Error("a")));
    expect(result.current.shellErrors).toHaveLength(1);

    act(() => result.current.showTabLimitError(20, "open this file"));
    act(() => result.current.showTabLimitError(21, "open another tab"));
    const tabLimitRows = result.current.shellErrors.filter((error) => error.kind === "tab-limit");
    expect(tabLimitRows).toHaveLength(1);
    expect(tabLimitRows[0]!.message).toContain("21 open tabs");

    act(() => result.current.clearTabLimitError());
    expect(result.current.shellErrors.some((error) => error.kind === "tab-limit")).toBe(false);
    expect(result.current.shellErrors).toHaveLength(1);
  });

  it("files one sync failure row at a time, with or without a toast", () => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportSyncFailure(
        { message: "dohc could not sync this workspace.", detail: "Error: refused", toast: false },
        retry,
      ),
    );
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]).toMatchObject({
      kind: "cloud-sync",
      details: [["Detail", "Error: refused"]],
      seen: true,
    });
    act(() =>
      result.current.reportSyncFailure(
        {
          message: "dohc could not reach the server.",
          detail: "RelayUnreachableError",
          toast: true,
        },
        retry,
      ),
    );
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]).toMatchObject({
      message: "dohc could not reach the server.",
      seen: false,
    });
    act(() => result.current.retryShellError(result.current.shellErrors[0]!.id));
    expect(retry).toHaveBeenCalledTimes(1);
    act(() =>
      result.current.reportSyncFailure(
        { message: "dohc could not sync this workspace.", detail: "Error: refused", toast: false },
        retry,
      ),
    );
    act(() => result.current.clearSyncFailure());
    expect(result.current.shellErrors).toEqual([]);
  });

  it("keeps a raw cause for Copy details out of the message", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellFailure({
        message: "Could not import files. The disk is full.",
        details: [["Cause", "ENOSPC: no space left on device, copyfile 'a.md'"]],
      }),
    );
    expect(result.current.shellErrors[0]).toMatchObject({
      message: "Could not import files. The disk is full.",
      details: [["Cause", "ENOSPC: no space left on device, copyfile 'a.md'"]],
      retry: null,
    });
  });

  it("keeps a hidden row until it is dismissed, and clears on a workspace switch", () => {
    const { result, rerender } = renderHook(({ id }) => useShellError(id), {
      initialProps: { id: "ws-a" },
    });
    act(() => result.current.reportShellFailure({ message: "Saved copy is stale." }));
    const id = result.current.shellErrors[0]!.id;

    act(() => result.current.hideShellError(id));
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]!.seen).toBe(true);

    act(() => result.current.dismissShellError(id));
    expect(result.current.shellErrors).toEqual([]);

    act(() => result.current.reportShellFailure({ message: "Saved copy is stale." }));
    rerender({ id: "ws-b" });
    expect(result.current.shellErrors).toEqual([]);
  });

  it("files nothing from the notice owner of a workspace the shell left", () => {
    const { result, rerender } = renderHook(({ id }) => useShellError(id), {
      initialProps: { id: "ws-a" },
    });
    const left = result.current.noticeOwner.open("versions-reads", vi.fn());
    rerender({ id: "ws-b" });
    act(() => {
      left.failed();
      left.show({ read: "counts" }, new Error("count broke"));
    });
    expect(result.current.shellErrors).toEqual([]);
    const here = result.current.noticeOwner.open("versions-reads", vi.fn());
    act(() => {
      here.failed();
      here.show({ read: "counts" }, new Error("count broke"));
    });
    expect(result.current.shellErrors.map((error) => error.message)).toEqual([
      "dohc could not count the files that differ from Main. count broke",
    ]);
  });

  it("changes a part's row where it stands, toast and all, when it reports quietly", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const engineDown = new Error("EngineDaemonUnavailableError: Rust engine daemon exited.");
    act(() =>
      result.current.reportButtonError(
        "dohc could not read when each version last changed.",
        engineDown,
        vi.fn(),
        "versions-reads:a",
      ),
    );
    const [before] = result.current.shellErrors;
    const retry = vi.fn();
    act(() =>
      result.current.reportShellError(
        "dohc could not finish loading Versions.",
        engineDown,
        retry,
        undefined,
        "versions-reads:a",
        true,
      ),
    );
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]).toMatchObject({
      id: before!.id,
      atMs: before!.atMs,
      seen: false,
      retry,
      message: "dohc could not finish loading Versions. Try again in a moment.",
    });
    expect(errorDetails(result.current.shellErrors[0]!.details!)).toBe(
      "Cause: EngineDaemonUnavailableError: Rust engine daemon exited.",
    );
  });

  it("files a quiet failure as a row without a toast, and keeps an open toast open", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellFailure({
        message: "Could not read site.",
        identity: "folder-app:site",
        quiet: true,
      }),
    );
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([true]);
    act(() => result.current.dismissShellError(result.current.shellErrors[0]!.id));
    act(() =>
      result.current.reportShellFailure({
        message: "Could not read site.",
        identity: "folder-app:site",
      }),
    );
    act(() =>
      result.current.reportShellFailure({
        message: "Could not read site.",
        identity: "folder-app:site",
        quiet: true,
      }),
    );
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([false]);
  });

  it("files a failure that only waited for another request's Collection move as a row without a toast, so that request's failure keeps the toast", () => {
    const now = vi.spyOn(Date, "now");
    const stopped = (waited: boolean) =>
      new Error(
        `Error invoking remote method 'dohc:dataset': ${String(
          ipcWireError(
            new CollectionMoveUnfinishedError("sync.example.test", {
              cause: Error("Sharing failed (502)."),
              waited,
            }),
          ),
        )}`,
      );
    const unfinished =
      "This Collection did not finish moving to sync.example.test. Its records are kept on this computer.";
    try {
      const { result } = renderHook(() => useShellError("ws-a"));
      now.mockReturnValue(1_000);
      act(() => result.current.reportShellError("Could not read Collections.", stopped(true)));
      now.mockReturnValue(2_000);
      act(() =>
        result.current.reportShellError(
          "Could not load Collection access.",
          stopped(false),
          vi.fn(),
        ),
      );
      now.mockReturnValue(3_000);
      act(() =>
        result.current.reportShellError(
          "dohc could not read this Collection's automations.",
          stopped(true),
          vi.fn(),
        ),
      );
      expect(result.current.shellErrors.map(({ message, seen }) => ({ message, seen }))).toEqual([
        { message: `Could not read Collections. ${unfinished}`, seen: true },
        { message: `Could not load Collection access. ${unfinished}`, seen: false },
        { message: `dohc could not read this Collection's automations. ${unfinished}`, seen: true },
      ]);
      act(() => result.current.reportShellError("Could not open this Collection.", stopped(false)));
      expect(result.current.shellErrors.at(-1)).toMatchObject({
        message: `Could not open this Collection. ${unfinished}`,
        seen: false,
      });
    } finally {
      now.mockRestore();
    }
  });

  it("updates a quiet repeat in place, so another failure's newer toast stays the one shown", () => {
    const now = vi.spyOn(Date, "now");
    try {
      const { result } = renderHook(() => useShellError("ws-a"));
      now.mockReturnValue(1_000);
      act(() =>
        result.current.reportShellFailure({
          message: "Could not read site.",
          identity: "folder-app:site",
          retry: vi.fn(),
        }),
      );
      now.mockReturnValue(2_000);
      act(() =>
        result.current.reportShellFailure({
          message: "Could not read docs.",
          identity: "folder-app:docs",
        }),
      );
      const [siteBefore] = result.current.shellErrors;

      now.mockReturnValue(3_000);
      const retry = vi.fn();
      act(() =>
        result.current.reportShellFailure({
          message: "Could not read site again.",
          identity: "folder-app:site",
          retry,
          quiet: true,
        }),
      );
      const [site, docs] = result.current.shellErrors;
      expect(result.current.shellErrors).toHaveLength(2);
      expect(site).toMatchObject({
        id: siteBefore!.id,
        atMs: 1_000,
        seen: false,
        message: "Could not read site again.",
        retry,
      });
      expect(docs).toMatchObject({ identity: "folder-app:docs", atMs: 2_000, seen: false });
    } finally {
      now.mockRestore();
    }
  });

  it("replaces a repeated failure's row and keeps that row's toast, open or closed", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellFailure({
        message: "Could not load History.",
        identity: "about-history:a.md",
      }),
    );
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([false]);
    act(() =>
      result.current.reportShellFailure({
        message: "Could not load History.",
        identity: "about-history:a.md",
        repeat: true,
      }),
    );
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([false]);
    act(() => result.current.hideShellError(result.current.shellErrors[0]!.id));
    act(() =>
      result.current.reportShellFailure({
        message: "Could not load History.",
        identity: "about-history:a.md",
        repeat: true,
      }),
    );
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([true]);
    act(() =>
      result.current.reportShellFailure({
        message: "Could not load History.",
        identity: "about-history:b.md",
        repeat: true,
      }),
    );
    expect(result.current.shellErrors.map((error) => [error.identity, error.seen])).toEqual([
      ["about-history:a.md", true],
      ["about-history:b.md", false],
    ]);
  });

  it("toasts a repeat again once Try again or Dismiss has removed its row", () => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    const report = () =>
      result.current.reportShellFailure({
        message: "Could not load History.",
        identity: "about-history:a.md",
        retry,
        repeat: true,
      });
    act(report);
    act(() => result.current.hideShellError(result.current.shellErrors[0]!.id));
    act(() => result.current.retryShellError(result.current.shellErrors[0]!.id));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.current.shellErrors).toEqual([]);
    act(report);
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([false]);
    act(() => result.current.dismissShellError(result.current.shellErrors[0]!.id));
    act(report);
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([false]);
  });

  it("still files a sync failure that asks for no toast quietly when it has no predecessor", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportSyncFailure(
        { message: "Sync stopped.", detail: "relay", toast: false },
        vi.fn(),
      ),
    );
    expect(result.current.shellErrors.map((error) => error.seen)).toEqual([true]);
  });

  it("drops a read that failed on the stopped workspace, and offers no Try again for another call", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const stopped = (kind: string) =>
      new Error(
        `Error invoking remote method 'desktop:get-sync-status': Error [stopped=${kind}]: This workspace is no longer open in this window.`,
      );
    act(() =>
      result.current.reportLaneFailure(
        "dohc could not refresh sync status.",
        stopped("read"),
        () => {},
      ),
    );
    act(() =>
      result.current.reportShellError("Could not read Collections.", stopped("read"), () => {}),
    );
    act(() =>
      result.current.reportShellFailure({
        message: "dohc could not check for typing it kept in History.",
        cause: stopped("read"),
        retry: () => {},
      }),
    );
    expect(result.current.shellErrors).toEqual([]);
    act(() =>
      result.current.reportLaneFailure(
        "dohc could not refresh agent runs.",
        stopped("call"),
        () => {},
      ),
    );
    act(() =>
      result.current.reportShellError("dohc could not save the file.", stopped("call"), () => {}),
    );
    act(() =>
      result.current.reportShellFailure({
        message: "dohc could not keep your typing.",
        cause: stopped("call"),
        retry: () => {},
      }),
    );
    expect(result.current.shellErrors.map(({ retry }) => retry)).toEqual([null, null, null]);
  });

  it("shows words instead of Electron's prefix, a class name or a code, and keeps them for Copy", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const refused = new Error(
      "Error invoking remote method 'desktop:list-collections': DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
    );
    act(() => result.current.reportShellError("Could not read Collections.", refused));
    act(() =>
      result.current.reportLaneFailure("dohc could not refresh sync status.", refused, () => {}),
    );
    act(() =>
      result.current.reportShellFailure({
        message:
          "Error invoking remote method 'desktop:dataset': PersistentRuntimeError [worker_stopped]: The dataset worker stopped. Reopen it from the journal.",
      }),
    );
    act(() =>
      result.current.reportShellFailure({
        message: "Version controls are unavailable right now.",
        cause: refused,
      }),
    );
    expect(
      result.current.shellErrors.map(({ message, details }) => ({
        message,
        cause: details?.find(([label]) => label === "Cause")?.[1],
      })),
    ).toEqual([
      {
        message:
          "Could not read Collections. dohc is still reading this workspace's files. Try again when it finishes.",
        cause: "DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
      },
      {
        message:
          "dohc could not refresh sync status. dohc is still reading this workspace's files. Try again when it finishes.",
        cause: "DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
      },
      {
        message: "It stopped before it finished. Try again.",
        cause:
          "PersistentRuntimeError [worker_stopped]: The dataset worker stopped. Reopen it from the journal.",
      },
      {
        message: "Version controls are unavailable right now.",
        cause: "DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
      },
    ]);
  });

  it("keeps two failures with the same reason apart by what failed", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const stopped = new Error(
      "Error invoking remote method 'desktop:dataset': PersistentRuntimeError [worker_stopped]: The dataset worker stopped.",
    );
    act(() =>
      result.current.reportShellFailure({
        message: ipcErrorMessage(stopped, "Could not send that message."),
        cause: stopped,
      }),
    );
    act(() =>
      result.current.reportShellFailure({
        message: ipcErrorMessage(stopped, "Could not load this chat."),
        cause: stopped,
      }),
    );
    expect(result.current.shellErrors.map(({ message }) => message)).toEqual([
      "Could not send that message. It stopped before it finished. Try again.",
      "Could not load this chat. It stopped before it finished. Try again.",
    ]);
  });

  it("says what failed, then a Collection reply as written", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellError(
        "Could not open this Collection.",
        new Error(
          "Error invoking remote method 'desktop:dataset': Error: The Collection changed after this preview. Preview the change again.",
        ),
      ),
    );
    expect(result.current.shellErrors[0]!.message).toBe(
      "Could not open this Collection. The Collection changed after this preview. Preview the change again.",
    );
  });
});

it("keeps all of the text a person typed in Copy details when its notice's message is cut", () => {
  const { result } = renderHook(() => useShellError("ws-a", vi.fn()));
  const typed = "word ".repeat(300).trim();
  const message = `dohc did not save what you typed in the notes field of Plan. Your access to this share ended. You typed: ${typed}`;
  act(() => result.current.reportShellError(message, new TextNotSavedError(message, typed), null));
  const [row] = result.current.shellErrors;
  expect(row!.message.length).toBeLessThanOrEqual(SHELL_ERROR_MAX_CHARS);
  expect(row!.details).toEqual([["You typed", typed, typed.length]]);
  expect(errorDetails(row!.details!)).toContain(typed);
});

it("reports unavailable recovery without replacing unrelated Notices and clears it when recovery returns", () => {
  const openFolder = vi.fn();
  const { result } = renderHook(() => useShellError("recovery"));
  act(() => {
    result.current.reportShellError("Unrelated failure", undefined);
    result.current.reportRecoveryUnavailable(true, () => undefined, openFolder);
  });
  const notice = result.current.shellErrors.find(
    (row) => row.kind === "file-recovery-unavailable",
  )!;
  expect(notice.seen).toBe(false);
  expect(notice.details).toEqual([["Folder", ".dohc/engine/displaced"]]);
  act(() => result.current.runShellErrorAction(notice.id));
  expect(openFolder).toHaveBeenCalledOnce();
  act(() => result.current.reportRecoveryUnavailable(false, () => undefined, openFolder));
  expect(result.current.shellErrors).toHaveLength(1);
  expect(result.current.shellErrors[0].message).toBe("Unrelated failure");
});

it.each([
  [
    "key-missing",
    "The workspace secret key file is missing. If another computer protected these files with a passphrase, unlock them in Settings › Sync. Otherwise restore .dohc/engine/secret.key from a backup.",
  ],
  [
    "key-corrupt",
    "The workspace secret key file is damaged. Restore .dohc/engine/secret.key from a backup.",
  ],
  ["volume-shares-new-files", VOLUME_SHARES_NEW_FILES_WORDS],
  ["decrypt-failed", "dohc could not read the workspace secret key file."],
] as const)(
  "says why protected files wait on the secret key (%s), keeps the row until the key works, and retries",
  (reason, message) => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("secret-key"));
    act(() => result.current.reportSecretKeyUnavailable(reason, retry));
    const row = result.current.shellErrors[0]!;
    expect(row).toMatchObject({
      kind: "secret-key-unavailable",
      title: "History could not save protected files",
      message: `${message} Until then, History saves no changes to protected files. Once the key works, it saves only the text they have then.`,
      noDismiss: true,
      seen: false,
    });
    expect(row.details).toEqual([
      ["File", ".dohc/engine/secret.key"],
      ["Reason", reason],
    ]);
    act(() => result.current.reportSecretKeyUnavailable(reason, retry));
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]!.id).toBe(row.id);
    act(() => result.current.retryShellError(row.id));
    expect(retry).toHaveBeenCalledOnce();
    act(() => result.current.reportSecretKeyUnavailable(reason, retry));
    act(() => result.current.reportSecretKeyUnavailable(null, retry));
    expect(result.current.shellErrors).toEqual([]);
  },
);

it.each([
  ["locked", "Protected files are locked on this computer"],
  ["need-passphrase", "Your other computers can't open protected files yet"],
] as const)(
  "files one protected-files row (%s) that opens Sync settings and clears when it's resolved",
  (state, title) => {
    const openSyncSettings = vi.fn();
    const { result } = renderHook(() => useShellError("protected-files"));
    act(() => result.current.reportProtectedFiles(state, openSyncSettings));
    act(() => result.current.reportProtectedFiles(state, openSyncSettings));
    expect(result.current.shellErrors).toHaveLength(1);
    const row = result.current.shellErrors[0]!;
    expect(row).toMatchObject({ kind: "protected-files", tone: "warning", title, seen: false });
    act(() => result.current.runShellErrorAction(row.id));
    expect(openSyncSettings).toHaveBeenCalledOnce();
    act(() => result.current.reportProtectedFiles(null, openSyncSettings));
    expect(result.current.shellErrors).toEqual([]);
  },
);

it("retries unavailable recovery through the supplied action", () => {
  const retry = vi.fn();
  const { result } = renderHook(() => useShellError("retry-recovery"));
  act(() => result.current.reportRecoveryUnavailable(true, retry, vi.fn()));
  act(() => result.current.retryShellError(result.current.shellErrors[0].id));
  expect(retry).toHaveBeenCalledOnce();
  expect(result.current.shellErrors).toEqual([]);
});

it.each([
  ["typing-checkpoint", CHECKPOINT_FAILURE_MESSAGE],
  ["typing-import", IMPORT_FAILURE_MESSAGE],
] as const)("files one %s Notice with retry and copy details", (kind, message) => {
  const retry = vi.fn();
  const { result } = renderHook(() => useShellError("workspace"));
  act(() => {
    result.current.reportShellFailure({
      kind,
      message,
      details: [["Reason", "disk or author refusal"]],
      retry,
    });
    result.current.reportShellFailure({
      kind,
      message,
      details: [["Reason", "retry refused"]],
      retry,
    });
  });
  expect(result.current.shellErrors).toHaveLength(1);
  const row = result.current.shellErrors[0]!;
  expect(row).toMatchObject({ kind, message, seen: false, retry });
  expect(row.details).toEqual([["Reason", "retry refused"]]);
  act(() => result.current.retryShellError(row.id));
  expect(retry).toHaveBeenCalledOnce();
});

it("toasts a first repeated report and retains the toast identity and seen state on refresh", () => {
  const { result } = renderHook(() => useShellError("typing-refresh"));
  const report = () =>
    result.current.reportShellFailure({
      identity: "typing-import:one",
      kind: "typing-import",
      message: IMPORT_FAILURE_MESSAGE,
      repeat: true,
    });
  act(report);
  const first = result.current.shellErrors[0]!;
  expect(first.seen).toBe(false);
  act(report);
  expect(result.current.shellErrors[0]).toMatchObject({
    id: first.id,
    atMs: first.atMs,
    seen: false,
  });
  act(() => result.current.hideShellError(first.id));
  act(report);
  expect(result.current.shellErrors).toHaveLength(1);
  expect(result.current.shellErrors[0]).toMatchObject({
    id: first.id,
    atMs: first.atMs,
    seen: true,
  });
});

it("toasts a changed reason even when the prior repeated toast was closed", () => {
  const { result } = renderHook(() => useShellError("typing-new-reason"));
  act(() =>
    result.current.reportShellFailure({
      identity: "typing-import:one",
      kind: "typing-import",
      message: IMPORT_FAILURE_MESSAGE,
      repeat: true,
    }),
  );
  const first = result.current.shellErrors[0]!;
  act(() => result.current.hideShellError(first.id));
  act(() =>
    result.current.reportShellFailure({
      identity: "typing-import:one",
      kind: "typing-import",
      message: "This file is no longer in History.",
      repeat: true,
    }),
  );
  expect(result.current.shellErrors).toHaveLength(1);
  expect(result.current.shellErrors[0]).toMatchObject({
    message: "This file is no longer in History.",
    seen: false,
  });
  expect(result.current.shellErrors[0]!.id).not.toBe(first.id);
});

it("gives a success Notice its Open History action without reporting a failure", () => {
  const open = vi.fn();
  const { result } = renderHook(() => useShellError("typing-recovered"));
  act(() =>
    result.current.showSuccessNotice(
      'dohc recovered your typing in "note.md".',
      undefined,
      undefined,
      { label: "Open History", run: open },
    ),
  );
  const row = result.current.shellErrors[0]!;
  expect(row).toMatchObject({
    tone: "success",
    retry: null,
    seen: false,
    action: { label: "Open History" },
  });
  act(() => result.current.runShellErrorAction(row.id));
  expect(open).toHaveBeenCalledOnce();
});

describe("Try again that settles in place", () => {
  const LIST = "kept-typing-list";
  const report = (
    result: { current: ReturnType<typeof useShellError> },
    retry: () => void | false,
    message = "dohc could not read the list.",
  ) =>
    act(() =>
      result.current.reportShellFailure({
        message,
        retry,
        retryStays: true,
        repeat: true,
        identity: LIST,
      }),
    );

  it("keeps the row busy while the retry runs, and a failure updates it in place", () => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    report(result, retry);
    act(() => result.current.hideShellError(result.current.shellErrors[0]!.id));
    const before = result.current.shellErrors[0]!;

    act(() => result.current.retryShellError(before.id));
    expect(retry).toHaveBeenCalledOnce();
    expect(result.current.shellErrors).toEqual([{ ...before, retryBusy: true, lead: undefined }]);

    report(result, retry, "dohc could not read the list. Access is denied.");
    expect(result.current.shellErrors).toHaveLength(1);
    expect(result.current.shellErrors[0]).toMatchObject({
      id: before.id,
      atMs: before.atMs,
      seen: true,
      message: "dohc could not read the list. Access is denied.",
      lead: TRIED_AGAIN,
    });
    expect(result.current.shellErrors[0]!.retryBusy).toBeUndefined();

    act(() => result.current.retryShellError(before.id));
    expect(result.current.shellErrors[0]).toMatchObject({ retryBusy: true, lead: undefined });
    act(() => result.current.clearIdentity(LIST));
    expect(result.current.shellErrors).toEqual([]);
  });

  it("keeps a read row read when a retry fails again", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const failure = {
      message: "dohc could not read the list.",
      retry: () => undefined,
      retryStays: true as const,
      repeat: true,
      identity: LIST,
      action: { label: "Open History", run: () => undefined, reads: true },
    };
    act(() => result.current.reportShellFailure(failure));
    const id = result.current.shellErrors[0]!.id;
    act(() => result.current.runShellErrorAction(id));
    act(() => result.current.retryShellError(id));
    act(() => result.current.reportShellFailure(failure));
    expect(result.current.shellErrors[0]).toMatchObject({ id, lead: TRIED_AGAIN, read: true });
  });

  it("ends the wait at the stall, and at once for a retry that could not run", () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useShellError("ws-a"));
      report(result, () => undefined);
      act(() => result.current.retryShellError(result.current.shellErrors[0]!.id));
      act(() => vi.advanceTimersByTime(STALL_MS - 1));
      expect(result.current.shellErrors[0]!.retryBusy).toBe(true);
      act(() => vi.advanceTimersByTime(1));
      expect(result.current.shellErrors[0]!.retryBusy).toBe(false);

      act(() => result.current.clearIdentity(LIST));
      report(result, () => false);
      act(() => result.current.retryShellError(result.current.shellErrors[0]!.id));
      expect(result.current.shellErrors[0]!.retryBusy).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("success notices", () => {
  it("files an Undo the person can take as read, and another success unread", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() => result.current.showSuccessNotice('Deleted "Stamp"', () => undefined));
    act(() => result.current.showSuccessNotice("Your level is now Edit."));
    expect(result.current.shellErrors.map((error) => error.read)).toEqual([true, undefined]);
  });

  it("ends an Undo at its deadline and keeps the row, saying so", () => {
    vi.useFakeTimers();
    try {
      const undo = vi.fn();
      const until = Date.now() + 60_000;
      const { result } = renderHook(() => useShellError("ws-a"));
      act(() =>
        result.current.showSuccessNotice("Removed ana@example.com from Trip.", {
          run: undo,
          until,
        }),
      );
      expect(result.current.shellErrors[0]).toMatchObject({
        action: { label: "Undo" },
        lastLine: `You can undo this until ${formatClock(until)}.`,
      });
      act(() => vi.advanceTimersByTime(60_000));
      expect(result.current.shellErrors[0]).toMatchObject({
        message: "Removed ana@example.com from Trip.",
        lastLine: UNDO_ENDED,
      });
      expect(result.current.shellErrors[0]!.action).toBeUndefined();
      expect(undo).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends an Undo when its timer runs, even after the clock stepped back", () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useShellError("ws-a"));
      act(() =>
        result.current.showSuccessNotice("Removed ana@example.com from Trip.", {
          run: vi.fn(),
          until: Date.now() + 60_000,
        }),
      );
      vi.setSystemTime(Date.now() - 5_000);
      act(() => vi.advanceTimersByTime(60_000));
      expect(result.current.shellErrors[0]).toMatchObject({ lastLine: UNDO_ENDED });
      expect(result.current.shellErrors[0]!.action).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an Undo pressed after its deadline before its timer runs", () => {
    const undo = vi.fn();
    const now = vi.spyOn(Date, "now");
    try {
      const { result } = renderHook(() => useShellError("ws-a"));
      act(() =>
        result.current.showSuccessNotice("Removed ana@example.com from Trip.", {
          run: undo,
          until: Date.now() + 1_000,
        }),
      );
      now.mockReturnValue(Date.now() + 2_000);
      act(() => result.current.runShellErrorAction(result.current.shellErrors[0]!.id));
      expect(undo).not.toHaveBeenCalled();
      expect(result.current.shellErrors[0]!.lastLine).toBe(UNDO_ENDED);
    } finally {
      now.mockRestore();
    }
  });
});
