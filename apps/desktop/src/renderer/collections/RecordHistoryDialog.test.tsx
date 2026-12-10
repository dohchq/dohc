// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GetCollectionRecordHistoryPayload,
  GetCollectionRecordHistoryResult,
  LocateRecordHistoryRunPayload,
  LocateRecordHistoryRunResult,
  RecordHistoryEntry,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { RecordHistoryDialog } from "./RecordHistoryDialog";

const STAMP = "collection:tasks-id#stamp";

function entry(
  historyId: number,
  author: RecordHistoryEntry["author"],
  field = "Status",
): RecordHistoryEntry {
  return {
    historyId,
    field,
    recordedAtMs: Date.now() - historyId * 1_000,
    author,
    previous: { present: true, value: "Open" },
    next: { present: true, value: "Done" },
  };
}

function automation(
  name: string,
  run: { claimId: string; location: "available" | "unchecked" } | null,
  automationId = STAMP,
): RecordHistoryEntry["author"] {
  return { kind: "automation", automationId, name, run };
}

function stub(
  read: (payload: GetCollectionRecordHistoryPayload) => Promise<GetCollectionRecordHistoryResult>,
  locate: (
    payload: LocateRecordHistoryRunPayload,
  ) => Promise<LocateRecordHistoryRunResult> = async () => ({ location: "unavailable" }),
) {
  const bridge = { getCollectionRecordHistory: vi.fn(read), locateRecordHistoryRun: vi.fn(locate) };
  vi.stubGlobal("dohcDesktop", bridge);
  return bridge;
}

function dialog(props: Partial<Parameters<typeof RecordHistoryDialog>[0]> = {}) {
  return (
    <RecordHistoryDialog
      workspaceId="ws-1"
      collectionPath="Tasks"
      recordId="rec_a"
      recordName="Plan the trip"
      onClose={() => undefined}
      onOpenRun={() => undefined}
      onFailed={() => undefined}
      onRead={() => undefined}
      onRunsUnchecked={() => undefined}
      onRunsChecked={() => undefined}
      {...props}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RecordHistoryDialog", () => {
  it("shows the agent and the confirmed person it acted for", async () => {
    stub(async () => ({
      entries: [entry(1, { kind: "agent", name: "Agent", person: "Ana" })],
      nextBeforeHistoryId: null,
    }));
    render(dialog());
    expect((await screen.findByTestId("record-history-entry")).textContent).toContain(
      "Agent for Ana",
    );
    expect(screen.getByText("Agent").classList.contains("text-agent")).toBe(true);
    expect(screen.getByText("for Ana").classList.contains("text-muted")).toBe(true);
  });

  it("claims nothing about a run dohc could not check, and reports it again only for a newly unplaced run", async () => {
    const offline = new Error("dohc could not reach your server.");
    stub(
      async (payload) => {
        if (payload.beforeHistoryId === undefined)
          return {
            entries: [entry(9, automation("Stamp", { claimId: "claim-1", location: "unchecked" }))],
            nextBeforeHistoryId: 9,
          };
        if (payload.beforeHistoryId === 9)
          return {
            entries: [entry(5, automation("Stamp", { claimId: "claim-2", location: "unchecked" }))],
            nextBeforeHistoryId: 5,
          };
        return { entries: [entry(2, null, "Owner")], nextBeforeHistoryId: null };
      },
      async () => {
        throw offline;
      },
    );
    const onRunsUnchecked = vi.fn();
    const onRunsChecked = vi.fn();
    render(dialog({ onRunsUnchecked, onRunsChecked }));
    await waitFor(() =>
      expect(onRunsUnchecked.mock.calls).toEqual([[null, offline, [`${STAMP}\nclaim-1`]]]),
    );
    const [row] = screen.getAllByTestId("record-history-entry");
    expect(within(row!).queryByRole("button", { name: "View run" })).toBeNull();
    expect(screen.queryByTestId("record-history-run-not-here")).toBeNull();
    expect(screen.queryByTestId("record-history-run-not-here-why")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Older changes" }));
    await waitFor(() =>
      expect(onRunsUnchecked.mock.calls).toEqual([
        [null, offline, [`${STAMP}\nclaim-1`]],
        [9, offline, [`${STAMP}\nclaim-1`, `${STAMP}\nclaim-2`]],
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Older changes" }));
    await screen.findByText(/Owner:/);
    expect(onRunsUnchecked).toHaveBeenCalledTimes(2);
    expect(onRunsChecked).not.toHaveBeenCalled();
  });

  it("drops an answer for the workspace it showed before", async () => {
    const slow = deferred<GetCollectionRecordHistoryResult>();
    stub(async (payload) =>
      payload.workspaceId === "ws-1" ? slow.promise : { entries: [], nextBeforeHistoryId: null },
    );
    const { rerender } = render(dialog());
    rerender(dialog({ workspaceId: "ws-2" }));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("No field changes recorded yet."),
    );
    slow.resolve({ entries: [entry(1, null, "Stale")], nextBeforeHistoryId: null });
    await slow.promise;
    await Promise.resolve();
    expect(screen.queryByText(/Stale:/)).toBeNull();
  });
});
