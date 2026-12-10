// @vitest-environment jsdom
import { act, cleanup, configure, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureRecoveryStatusResult, ReadEngineMomentResult } from "../../ipc/bridgeContract";
import { mergeRemovalWords, useMergeRemovalNotices } from "./useMergeRemovalNotices";
import { useShellError } from "./useShellError";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Removal = CaptureRecoveryStatusResult["mergeRemovals"][number];
const REMOVAL: Removal = {
  momentId: "moment-merge-removal-a",
  versionId: "main",
  objectId: "object-a",
  path: "notes/trip.md",
  quote: " world",
  length: 6,
  authorKnown: true,
};

// The engine's list outlives every hook: a restart reads the same records.
function engine(initial: Removal[], kept: Record<string, string> = {}) {
  let listed = initial;
  const bridge = {
    getCaptureRecoveryStatus: vi.fn(
      async (_input: { workspaceId: string }): Promise<CaptureRecoveryStatusResult> => ({
        captureRecoveries: [],
        mergeRemovals: listed,
      }),
    ),
    readEngineMoment: vi.fn(
      async ({
        momentId,
      }: {
        workspaceId: string;
        momentId: string;
      }): Promise<ReadEngineMomentResult> => ({
        moment: {
          id: momentId,
          versionId: "main",
          path: REMOVAL.path,
          recordedAtMs: 1,
          operation: "write",
          origin: "merge-removal",
          liveAuthorName: "Ben",
          beforeText: kept[momentId] ?? REMOVAL.quote,
          afterText: "Hello",
        },
      }),
    ),
    clearCaptureRecovery: vi.fn(
      async ({ momentId }: { workspaceId: string; momentId: string }): Promise<void> => {
        listed = listed.filter((removal) => removal.momentId !== momentId);
      },
    ),
  };
  vi.stubGlobal("dohcDesktop", bridge);
  return bridge;
}

function open() {
  return renderHook(() => {
    const errors = useShellError("ws-a");
    const notices = useMergeRemovalNotices({
      workspaceId: "ws-a",
      workspaceIsReady: true,
      show: errors.showMergeRemovals,
      reportShellError: errors.reportShellError,
    });
    return { ...errors, notices };
  });
}

const rows = (result: ReturnType<typeof open>["result"]) =>
  result.current.shellErrors.filter((error) => error.kind === "merge-removal");

describe("useMergeRemovalNotices", () => {
  it("copies all of the text from History when the engine sent only its start", async () => {
    const text = `First line\n${"word ".repeat(400)}end`;
    const removal = {
      ...REMOVAL,
      authorKnown: false,
      quote: text.slice(0, 1024),
      length: text.length,
    };
    const bridge = engine([removal], { [REMOVAL.momentId]: text });
    const copied = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("navigator", { clipboard: { writeText: copied } });
    const shown = open();
    await waitFor(() => expect(rows(shown.result)).toHaveLength(1));
    const row = rows(shown.result)[0]!;
    // The same words as for the whole text.
    expect(row.message).toBe(
      mergeRemovalWords({ quote: text, length: text.length }, undefined).message,
    );
    expect(row.message).toMatch(
      /^"First line\nword word .*…"\nAnd 1,734 more characters\. Copy text copies all of it\.$/s,
    );
    act(() => shown.result.current.runShellErrorAction(row.id));
    await waitFor(() => expect(copied).toHaveBeenCalledExactlyOnceWith(text));
    expect(bridge.readEngineMoment).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-a",
      momentId: REMOVAL.momentId,
    });
  });

  it("clears a dismissed removal in the engine, so a restart shows nothing", async () => {
    const bridge = engine([REMOVAL]);
    const first = open();
    await waitFor(() => expect(rows(first.result)).toHaveLength(1));
    act(() => first.result.current.dismissShellError(rows(first.result)[0]!.id));
    await waitFor(() =>
      expect(bridge.clearCaptureRecovery).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "ws-a",
        momentId: REMOVAL.momentId,
      }),
    );
    await act(() => first.result.current.notices.refresh());
    expect(rows(first.result)).toEqual([]);

    first.unmount();
    const second = open();
    await waitFor(() => expect(bridge.getCaptureRecoveryStatus).toHaveBeenCalledTimes(4));
    expect(rows(second.result)).toEqual([]);
  });

  it("brings the row back when the engine refuses a dismissal, and keeps it on refresh", async () => {
    const bridge = engine([REMOVAL]);
    bridge.clearCaptureRecovery.mockRejectedValueOnce(new Error("engine busy"));
    const shown = open();
    await waitFor(() => expect(rows(shown.result)).toHaveLength(1));
    act(() => shown.result.current.dismissShellError(rows(shown.result)[0]!.id));
    await waitFor(() => expect(rows(shown.result)).toHaveLength(1));
    expect(rows(shown.result)[0]!.identity).toBe("merge-removal:moment-merge-removal-a");
    await act(() => shown.result.current.notices.refresh());
    expect(rows(shown.result)).toHaveLength(1);
  });
});
