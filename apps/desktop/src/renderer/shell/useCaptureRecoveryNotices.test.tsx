// @vitest-environment jsdom
import { act, cleanup, configure, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureRecoveryStatusResult, ReadEngineMomentResult } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { captureRecoveryMessage, useCaptureRecoveryNotices } from "./useCaptureRecoveryNotices";
import { useShellError } from "./useShellError";

// These wait on async bridge answers; every wait runs until its condition
// holds, within the test's own budget.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Recovery = CaptureRecoveryStatusResult["captureRecoveries"][number];
const RECOVERY: Recovery = {
  momentId: "moment-capture-recovery-a",
  versionId: "main",
  objectId: "object-a",
  path: "notes/rich.md",
  captureMomentId: "capture-a",
  deleted: false,
};
// What main sends when History Restore refuses a file whose live binding is
// active: the engine's refusal, as the capture layer words it.
const SHARED_REFUSAL = new Error(
  "Error invoking remote method 'desktop:restore-engine-moment-file': LiveDocumentMutationError: dohc could not restore notes/rich.md. This action is unavailable for shared live files. Continue editing at the current location.",
);

function harness(initial: Recovery[]) {
  let listed = initial;
  const bridge = {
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
          path: RECOVERY.path,
          recordedAtMs: 1,
          operation: "write",
          origin: "capture-recovery",
          correlationId: RECOVERY.captureMomentId,
          beforeText: "kept typing",
          afterText: "disk text",
        },
      }),
    ),
    getCaptureRecoveryStatus: vi.fn(
      async (_input: { workspaceId: string }): Promise<CaptureRecoveryStatusResult> => ({
        captureRecoveries: listed,
        mergeRemovals: [],
      }),
    ),
    clearCaptureRecovery: vi.fn(
      async ({ momentId }: { workspaceId: string; momentId: string }): Promise<void> => {
        listed = listed.filter((recovery) => recovery.momentId !== momentId);
      },
    ),
  };
  vi.stubGlobal("dohcDesktop", bridge);
  const openRecovery = vi.fn<(momentId: string, path: string) => void>();
  const rendered = renderHook(
    ({ workspaceId }) => {
      const errors = useShellError(workspaceId);
      const notices = useCaptureRecoveryNotices({
        workspaceId,
        workspaceIsReady: true,
        show: errors.showCaptureRecoveries,
        reportShellError: errors.reportShellError,
        openRecovery,
      });
      return { ...errors, notices };
    },
    { initialProps: { workspaceId: "ws-a" } },
  );
  return {
    bridge,
    openRecovery,
    rendered,
    result: rendered.result,
    list: (recoveries: Recovery[]) => {
      listed = recoveries;
    },
  };
}

const recoveryRows = (h: ReturnType<typeof harness>) =>
  h.result.current.shellErrors.filter((error) => error.kind === "capture-recovery");

describe("useCaptureRecoveryNotices", () => {
  it("does not publish fallback metadata after a workspace switch", async () => {
    const h = harness([]);
    await waitFor(() => expect(h.bridge.getCaptureRecoveryStatus).toHaveBeenCalledOnce());
    const answer = deferred<ReadEngineMomentResult>();
    h.bridge.readEngineMoment.mockImplementationOnce(() => answer.promise);
    const importing = h.result.current.notices.imported(RECOVERY.momentId, RECOVERY.path);
    await waitFor(() => expect(h.bridge.readEngineMoment).toHaveBeenCalledOnce());
    h.rendered.rerender({ workspaceId: "ws-b" });
    await act(async () => {
      answer.resolve({ moment: null });
      await importing;
    });
    expect(recoveryRows(h)).toHaveLength(0);
    expect(h.openRecovery).not.toHaveBeenCalled();
  });

  it("reports a dismissal the engine did not save, with Try again", async () => {
    const h = harness([RECOVERY]);
    await waitFor(() => expect(recoveryRows(h)).toHaveLength(1));
    h.bridge.clearCaptureRecovery.mockRejectedValueOnce(
      new Error("The workspace engine is not running."),
    );
    act(() => h.result.current.dismissShellError(recoveryRows(h)[0]!.id));
    await waitFor(() => expect(h.result.current.shellErrors).toHaveLength(1));
    const failure = h.result.current.shellErrors[0]!;
    expect(failure.message).toBe(
      'dohc could not dismiss the Notice for "notes/rich.md". The workspace engine is not running.',
    );
    await act(() => h.result.current.notices.refresh());
    expect(recoveryRows(h)).toEqual([]);
    act(() => {
      h.result.current.notices.restoreRefused("notes/rich.md", SHARED_REFUSAL);
    });
    expect(recoveryRows(h).map((row) => row.message)).toEqual([
      captureRecoveryMessage("notes/rich.md", true),
    ]);

    act(() => h.result.current.retryShellError(failure.id));
    await waitFor(() => expect(h.bridge.clearCaptureRecovery).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(h.result.current.shellErrors).toEqual([]));
  });
});
