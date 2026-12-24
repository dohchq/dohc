// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShellError } from "./useShellError";
import { SHARE_UNDO_MS, useShareRemovalNotices, type ShareRemoval } from "./useShareRemovalNotices";

const bridgeMock = { undoRelayShare: vi.fn() };
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const removal = (undo: ShareRemoval["undo"]): ShareRemoval => ({
  workspaceId: "ws-a",
  shareId: "share-1",
  undo,
  message: "Removed ana@example.com from team.",
  restoredMessage: "Restored ana@example.com to team.",
});

function renderNotices() {
  return renderHook(() => {
    const shell = useShellError("ws-a");
    const notices = useShareRemovalNotices({
      workspaceId: "ws-a",
      showSuccessNotice: shell.showSuccessNotice,
      reportShellFailure: shell.reportShellFailure,
      clearIdentity: shell.clearIdentity,
      onSharesChanged: vi.fn(),
      onAgentDisconnected: vi.fn(),
    });
    return { shell, notices };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.undoRelayShare.mockResolvedValue({ shareId: "share-1" });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useShareRemovalNotices", () => {
  it("keeps Undo until the receipt ends, at most 10 minutes, and lets the relay judge a receipt that looks expired", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { result } = renderNotices();
    const untils: (number | undefined)[] = [];
    act(() => {
      for (const [undoId, expiresAtMs] of [
        ["soon", now + 60_000],
        ["later", now + 3 * SHARE_UNDO_MS],
        ["past", now - 1],
      ] as const)
        untils.push(result.current.notices.removed(removal({ undoId, expiresAtMs }))?.until);
    });

    expect(untils).toEqual([now + 60_000, now + SHARE_UNDO_MS, now + SHARE_UNDO_MS]);
    expect(result.current.shell.shellErrors.map((error) => error.undoUntil)).toEqual([
      now + 60_000,
      now + SHARE_UNDO_MS,
      now + SHARE_UNDO_MS,
    ]);

    await act(async () =>
      result.current.shell.runShellErrorAction(result.current.shell.shellErrors[2]!.id),
    );
    expect(bridgeMock.undoRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      shareId: "share-1",
      undoId: "past",
    });
  });
});
