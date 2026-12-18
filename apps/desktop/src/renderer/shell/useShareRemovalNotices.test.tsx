// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShellError } from "./useShellError";
import {
  SHARE_UNDO_MS,
  useDisconnectedLinkAgents,
  useShareRemovalNotices,
  type ShareRemoval,
} from "./useShareRemovalNotices";

const bridgeMock = { undoRelayShare: vi.fn() };
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const removal = (overrides: Partial<ShareRemoval> = {}): ShareRemoval => ({
  workspaceId: "ws-a",
  shareId: "share-1",
  undo: { undoId: "undo-1", expiresAtMs: Date.now() + 600_000 },
  message: "Removed ana@example.com from team.",
  restoredMessage: "Restored ana@example.com to team.",
  ...overrides,
});

const sharesChanged = vi.fn();

function renderNotices(workspaceId = "ws-a") {
  return renderHook(
    ({ id }) => {
      const shell = useShellError(id);
      const [disconnected, agentDisconnected] = useDisconnectedLinkAgents();
      const notices = useShareRemovalNotices({
        workspaceId: id,
        showSuccessNotice: shell.showSuccessNotice,
        reportShellFailure: shell.reportShellFailure,
        clearIdentity: shell.clearIdentity,
        onSharesChanged: sharesChanged,
        onAgentDisconnected: agentDisconnected,
      });
      return { shell, notices, disconnected };
    },
    { initialProps: { id: workspaceId } },
  );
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
        untils.push(
          result.current.notices.removed(removal({ undo: { undoId, expiresAtMs } }))?.until,
        );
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

  it("ignores a removal or a change from another workspace and an Undo that lands after a switch", async () => {
    let finish!: (value: { shareId: string }) => void;
    bridgeMock.undoRelayShare.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { result, rerender } = renderNotices();
    act(() => {
      expect(result.current.notices.removed(removal({ workspaceId: "ws-other" }))).toBeNull();
      result.current.notices.changed?.("ws-other");
    });
    expect(result.current.shell.shellErrors).toEqual([]);
    expect(sharesChanged).not.toHaveBeenCalled();
    act(() => result.current.notices.changed?.("ws-a"));
    expect(sharesChanged).toHaveBeenCalledOnce();

    act(() => result.current.notices.removed(removal()));
    act(() => result.current.shell.runShellErrorAction(result.current.shell.shellErrors[0]!.id));
    rerender({ id: "ws-b" });
    await act(async () => finish({ shareId: "share-1" }));
    expect(result.current.shell.shellErrors).toEqual([]);
  });
});
