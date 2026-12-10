// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UNDO_ENDED, useShellError } from "./useShellError";
import { SyncedDeletionRevivalError } from "../../workspaces/syncedDeletionRefusal";
import { VOLUME_SHARES_NEW_FILES_WORDS } from "../../ipc/errorWords";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

describe("useShellError", () => {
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

describe("success notices", () => {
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
