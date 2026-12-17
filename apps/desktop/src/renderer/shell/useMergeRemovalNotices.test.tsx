// @vitest-environment jsdom
import { act, cleanup, configure, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureRecoveryStatusResult, ReadEngineMomentResult } from "../../ipc/bridgeContract";
import { useMergeRemovalNotices } from "./useMergeRemovalNotices";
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
