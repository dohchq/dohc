// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UNDO_ENDED, useShellError } from "./useShellError";
import { SHARE_CHAT_WITHHELD } from "../../notices/settlementRefusal";
import type { NoticeRow } from "../../ipc/bridgeContract";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

describe("useShellError", () => {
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
});

describe("sync refusals", () => {
  it("offers no Try again for a Room message set aside once the Room was read-only", () => {
    const { result } = renderHook(() => useShellError("ws-a"));
    const notice = {
      noticeId: "withheld",
      title: "Your Room message was not sent",
      body: "The Room wasn't taking your posts when dohc tried to send it.",
      detail: SHARE_CHAT_WITHHELD,
      createdAtMs: Date.now(),
      readAtMs: null,
    } as unknown as NoticeRow;
    act(() => result.current.showSyncRefusals([notice], vi.fn()));
    expect(result.current.shellErrors[0]).toMatchObject({ id: "withheld", retry: null });
  });
});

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

describe("live-editing refusals", () => {
  afterEach(() => {
    delete window.dohcDesktop;
  });

  it("stops live editing for the page a refusal names, and keeps the row to try again", async () => {
    const stopOwnerLiveDocument = vi.fn(async () => ({ keptEdits: "none" }));
    window.dohcDesktop = { stopOwnerLiveDocument } as unknown as typeof window.dohcDesktop;
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellError(
        "Could not rename the page.",
        new Error(
          'LivePageOwnedError: dohc cannot rename "Plans/a.md" while it has live editing on\nStop live editing for this page, then rename it again.',
        ),
        retry,
      ),
    );
    const row = result.current.shellErrors[0]!;
    expect(row.title).toBe('dohc cannot rename "Plans/a.md" while it has live editing on');
    expect(row.action?.label).toBe("Stop live editing");

    await act(async () => result.current.runShellErrorAction(row.id));

    expect(stopOwnerLiveDocument).toHaveBeenCalledWith({ workspaceId: "ws-a", path: "Plans/a.md" });
    // Stop may set live edits aside, so the person tries again, not Stop.
    expect(retry).not.toHaveBeenCalled();
    expect(result.current.shellErrors.map((shown) => shown.message)).toEqual([
      "Stop live editing for this page, then rename it again.",
      'Live editing stopped for "Plans/a.md".',
    ]);
  });

  it("stops each page in a refused folder that still has live editing on, and says which", async () => {
    const stopOwnerLiveDocument = vi.fn(async () => ({ keptEdits: "none" }));
    const doc = (path: string, extra: Record<string, unknown> = {}) => ({
      path,
      objectId: `object-${path}`,
      status: "ready",
      canResume: false,
      ...extra,
    });
    window.dohcDesktop = {
      stopOwnerLiveDocument,
      listOwnerLiveDocuments: vi.fn(async () => ({
        documents: [
          doc("Trip/a.md"),
          doc("Trip/b.md", { stopping: true }),
          doc("Trip/old.md", { status: "retired", stopped: true }),
          doc("Tripping.md"),
        ],
        nextCursor: null,
      })),
    } as unknown as typeof window.dohcDesktop;
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellError(
        "Could not delete the folder.",
        new Error(
          'LiveFolderError: dohc cannot delete "Trip" while a page in it has live editing on\nStop live editing for every page in this folder, then delete the folder again.',
        ),
      ),
    );

    await act(async () => result.current.runShellErrorAction(result.current.shellErrors[0]!.id));

    expect(stopOwnerLiveDocument.mock.calls).toEqual([
      [{ workspaceId: "ws-a", path: "Trip/a.md", objectId: "object-Trip/a.md" }],
    ]);
    expect(result.current.shellErrors.at(-1)!.message).toBe(
      'Live editing stopped for "Trip/a.md".',
    );
  });
});
