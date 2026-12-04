// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatClock } from "../time";
import { useShellError } from "./useShellError";
import {
  SHARE_UNDO_MS,
  agentDisconnectIdentity,
  disconnectedAgentKey,
  useDisconnectedLinkAgents,
  useShareRemovalNotices,
  type ShareRemoval,
  type ShareUndo,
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
  it("files an already-ended notice without an Undo action or deadline", () => {
    const { result } = renderNotices();
    act(() =>
      result.current.notices.removed(
        removal({ undo: undefined, message: "This share has already ended." }),
      ),
    );
    expect(result.current.shell.shellErrors).toHaveLength(1);
    expect(result.current.shell.shellErrors[0]).toMatchObject({
      tone: "success",
      message: "This share has already ended.",
      retry: null,
    });
    expect(result.current.shell.shellErrors[0]?.action).toBeUndefined();
  });

  it("files a notice with Undo that states until when and stays as a row after the toast closes", async () => {
    const restored = vi.fn();
    const { result } = renderNotices();
    const expiresAtMs = Date.now() + 300_000;
    act(() =>
      result.current.notices.removed(
        removal({ restored, undo: { undoId: "undo-1", expiresAtMs } }),
      ),
    );

    const [notice] = result.current.shell.shellErrors;
    expect(notice).toMatchObject({
      tone: "success",
      message: "Removed ana@example.com from team.",
      retry: null,
      action: { label: "Undo", ends: true },
      undoUntil: expiresAtMs,
      lastLine: `You can undo this until ${formatClock(expiresAtMs)}.`,
      seen: false,
    });

    act(() => result.current.shell.hideShellError(notice!.id));
    expect(result.current.shell.shellErrors[0]).toMatchObject({ id: notice!.id, seen: true });

    expect(sharesChanged).toHaveBeenCalledTimes(1);
    await act(async () => result.current.shell.runShellErrorAction(notice!.id));
    expect(bridgeMock.undoRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      shareId: "share-1",
      undoId: "undo-1",
    });
    expect(restored).toHaveBeenCalledTimes(1);
    expect(sharesChanged).toHaveBeenCalledTimes(2);
    expect(result.current.shell.shellErrors.map((error) => [error.tone, error.message])).toEqual([
      ["success", "Restored ana@example.com to team."],
    ]);
  });

  it("reports a failed Undo with Try again and the cause, and Try again asks the relay again", async () => {
    const restored = vi.fn();
    bridgeMock.undoRelayShare
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:undo-relay-share': DaemonRefusalError [SHARE_UNAVAILABLE]: grant row missing",
        ),
      )
      .mockResolvedValueOnce({ shareId: "share-1" });
    const { result } = renderNotices();
    act(() => result.current.notices.removed(removal({ restored })));

    await act(async () =>
      result.current.shell.runShellErrorAction(result.current.shell.shellErrors[0]!.id),
    );
    const failure = result.current.shell.shellErrors[0]!;
    expect(failure.tone).toBeUndefined();
    expect(failure.message).toBe(
      "dohc could not undo this removal. This share is no longer available.",
    );
    expect(failure.retry).not.toBeNull();
    expect(failure.details).toEqual([
      ["Cause", "DaemonRefusalError [SHARE_UNAVAILABLE]: grant row missing"],
    ]);
    expect(restored).not.toHaveBeenCalled();

    await act(async () => result.current.shell.retryShellError(failure.id));
    expect(bridgeMock.undoRelayShare).toHaveBeenCalledTimes(2);
    expect(restored).toHaveBeenCalledTimes(1);
    expect(result.current.shell.shellErrors.map((error) => error.message)).toEqual([
      "Restored ana@example.com to team.",
    ]);
  });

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

  it("files a receipt reported twice as one row, and two receipts as two", () => {
    const { result } = renderNotices();
    act(() => {
      result.current.notices.removed(removal());
      result.current.notices.removed(removal());
    });
    expect(result.current.shell.shellErrors).toHaveLength(1);

    act(() =>
      result.current.notices.removed(
        removal({ undo: { undoId: "undo-2", expiresAtMs: Date.now() + 600_000 } }),
      ),
    );
    expect(result.current.shell.shellErrors).toHaveLength(2);
  });

  it("asks the relay once when Undo runs again after it worked", async () => {
    const { result } = renderNotices();
    let undo = null as ShareUndo | null;
    act(() => {
      undo = result.current.notices.removed(removal());
    });

    await act(async () => undo!.run());
    expect(result.current.shell.shellErrors.map((error) => error.message)).toEqual([
      "Restored ana@example.com to team.",
    ]);
    await act(async () => undo!.run());
    expect(bridgeMock.undoRelayShare).toHaveBeenCalledOnce();
    expect(result.current.shell.shellErrors.map((error) => error.message)).toEqual([
      "Restored ana@example.com to team.",
    ]);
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

  it("files a refused removal with Try again and the cause", () => {
    const retry = vi.fn();
    const cause = new Error(
      "Error invoking remote method 'desktop:revoke-relay-share': DaemonRefusalError [OVERLOADED]: busy",
    );
    const { result } = renderNotices();
    act(() =>
      result.current.notices.failed({
        workspaceId: "ws-other",
        message: "dohc could not end this share.",
        cause,
      }),
    );
    expect(result.current.shell.shellErrors).toEqual([]);

    act(() =>
      result.current.notices.failed({
        workspaceId: "ws-a",
        message: "dohc could not end this share.",
        cause,
        retry,
      }),
    );
    expect(result.current.shell.shellErrors[0]).toMatchObject({
      message: "dohc could not end this share. dohc is busy. Try again in a moment.",
      details: [["Cause", "DaemonRefusalError [OVERLOADED]: busy"]],
    });
    act(() => result.current.shell.retryShellError(result.current.shell.shellErrors[0]!.id));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.current.shell.shellErrors).toEqual([]);
  });

  it("keeps one row per agent's failed Disconnect, and its success takes the row back", () => {
    const cause = new Error("busy");
    const c1 = agentDisconnectIdentity("grant-1", "c1");
    const c2 = agentDisconnectIdentity("grant-1", "c2");
    const { result } = renderNotices();
    act(() => {
      result.current.notices.failed({
        workspaceId: "ws-a",
        message: "dohc could not disconnect Codex.",
        cause,
        identity: c1,
      });
      result.current.notices.failed({
        workspaceId: "ws-a",
        message: "dohc could not disconnect Codex.",
        cause,
        identity: c1,
      });
      result.current.notices.failed({
        workspaceId: "ws-a",
        message: "dohc could not disconnect Agent.",
        cause,
        identity: c2,
      });
    });
    expect(result.current.shell.shellErrors.map((error) => error.identity)).toEqual([c1, c2]);
    const set = result.current.disconnected;

    const other = { workspaceId: "ws-other", grantId: "grant-1", connectionId: "c1" };
    act(() => result.current.notices.agentDisconnected(other));
    expect(result.current.shell.shellErrors).toHaveLength(2);
    expect(result.current.disconnected.has(disconnectedAgentKey(other))).toBe(true);

    const mine = { workspaceId: "ws-a", grantId: "grant-1", connectionId: "c1" };
    act(() => result.current.notices.agentDisconnected(mine));
    expect(result.current.shell.shellErrors.map((error) => error.identity)).toEqual([c2]);
    expect(result.current.disconnected.has(disconnectedAgentKey(mine))).toBe(true);
    expect(
      result.current.disconnected.has(disconnectedAgentKey({ ...mine, connectionId: "c2" })),
    ).toBe(false);
    expect(set.size).toBe(0);
    // The notices keep one identity while the set changes, so a Disconnect
    // re-renders no other surface.
    const notices = result.current.notices;
    const before = result.current.disconnected;
    const third = { ...mine, connectionId: "c3" };
    act(() => result.current.notices.agentDisconnected(third));
    expect(result.current.disconnected).not.toBe(before);
    expect(result.current.disconnected.has(disconnectedAgentKey(third))).toBe(true);
    expect(result.current.notices).toBe(notices);
  });
});
