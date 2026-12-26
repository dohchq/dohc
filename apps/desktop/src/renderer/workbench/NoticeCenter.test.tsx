// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { NoticeCenter } from "./NoticeCenter";
import { useStatusNotices } from "../shell/useStatusNotices";

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// What the shell hands useStatusNotices, named as the steps it offers.
type StatusProps = {
  syncStatus?: SyncStatusResult;
  onRetryLiveDelivery?: () => void;
  onResumeLiveEditing?: () => void;
  onRetryRefusedEdits?: () => void;
  onStopRefusedPages?: () => void;
  onWriteKeptEditsAgain?: () => void;
  onSaveKeptEditsCopy?: () => void;
};
type NoticeProps = Partial<Parameters<typeof NoticeCenter>[0]> & StatusProps;

function noticeElement(props: NoticeProps = {}) {
  return <ShellNotices {...props} />;
}

// NoticeCenter as the shell mounts it: its sync status rows come from
// useStatusNotices.
function ShellNotices({
  syncStatus,
  onRetryLiveDelivery,
  onResumeLiveEditing,
  onRetryRefusedEdits,
  onStopRefusedPages,
  onWriteKeptEditsAgain,
  onSaveKeptEditsCopy,
  ...center
}: NoticeProps) {
  const workspaceId = "ws-status-test";
  const statusNotices = useStatusNotices({
    workspaceId,
    status: syncStatus ?? null,
    failedSaves: 0,
    conflictSummaries: [],
    steps: {
      openConflicts: () => {},
      refreshShareView: () => {},
      rebuildEngineStore: () => {},
      retryLiveDelivery: onRetryLiveDelivery,
      resumeLiveEditing: onResumeLiveEditing,
      retryRefusedEdits: onRetryRefusedEdits,
      stopRefusedPages: onStopRefusedPages,
      writeKeptEditsAgain: onWriteKeptEditsAgain,
      saveKeptEditsCopy: onSaveKeptEditsCopy,
    },
  });
  return (
    <NoticeCenter
      workspaceId={workspaceId}
      activeAgentRun={null}
      onOpenHistory={() => {}}
      statusNotices={statusNotices}
      {...center}
    />
  );
}

function renderNotices(props: NoticeProps = {}) {
  return render(noticeElement(props));
}

async function copyDetails(
  user: { click: (element: Element) => Promise<void> },
  message: HTMLElement,
) {
  await user.click(within(message).getByRole("button", { name: "Details" }));
  await user.click(within(message).getByRole("button", { name: "Copy details" }));
}

describe("automation notices", () => {
  it("lets the owner allow local and server outbound HTTP holds directly with destination and secret details", async () => {
    const httpHold = {
      automationId: "collection:Orders#notify",
      automationName: "Notify Slack",
      definitionHash: "0123456789abcdef",
      step: "0",
      seq: 2,
      collection: "Orders",
      collectionPath: "Orders",
      target: "hooks.slack.com",
      action: "send-http" as const,
      stepOrdinal: 0,
      httpDetails: {
        method: "POST" as const,
        secretNames: ["SLACK_HOOK"],
        readsResponse: false,
      },
      stoppedFor: null,
      fileUnread: false,
      onServer: false,
    };
    const onAllowAutomationHold = vi.fn();
    renderNotices({ automationHolds: [httpHold], onAllowAutomationHold });
    await userEvent.click(screen.getByTestId("notice-center-toggle"));
    const notice = await screen.findByTestId("notice-automation-hold-collection:Orders#notify-0");
    expect(notice.textContent).toContain("sends POST to hooks.slack.com using secret SLACK_HOOK");
    await userEvent.click(within(notice).getByRole("button", { name: "Allow" }));
    expect(onAllowAutomationHold).toHaveBeenCalledWith(httpHold);
  });
});

describe("notice center", () => {
  it("leaves the arrow keys to the focused details report", async () => {
    const user = userEvent.setup();
    renderNotices({
      workspaceErrors: [
        {
          id: "report",
          message: "Could not load.",
          copy: { report: "Details\n".repeat(40) },
          atMs: 1,
          canRetry: false,
          canUndo: false,
          seen: true,
        },
      ],
    });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = screen.getByTestId("notice-report");
    await user.click(within(row).getByRole("button", { name: "Details" }));
    const report = row.querySelector("pre")!;
    report.focus();
    for (const key of ["ArrowDown", "ArrowUp"]) {
      expect(fireEvent.keyDown(report, { key })).toBe(true);
      expect(document.activeElement).toBe(report);
    }
  });

  it("shows a workspace error as a toast and a notice with retry and copy", async () => {
    const onRetryWorkspaceError = vi.fn();
    const onDismissWorkspaceError = vi.fn();
    const user = userEvent.setup();
    const error = {
      id: "shell-error-1",
      message: "Could not refresh history. The engine did not answer.",
      copy: {
        report: "Error: Could not refresh history. The engine did not answer.\nWorkspace: personal",
      },
      atMs: 1_000,
      canRetry: true,
      canUndo: false,
      seen: false,
    };
    const barProps = (seen: boolean) => ({
      workspaceErrors: [{ ...error, seen }],
      onRetryWorkspaceError,
      onHideWorkspaceError: vi.fn(),
      onDismissWorkspaceError,
    });
    const { rerender } = renderNotices(barProps(false));

    const toast = screen.getByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("Could not refresh history.");
    await copyDetails(user, toast);
    expect(await navigator.clipboard.readText()).toContain("Workspace: personal");
    expect(screen.getAllByRole("status").some((el) => el.textContent === "Copied")).toBe(true);
    await user.click(within(toast).getByRole("button", { name: "Dismiss workspace error" }));
    rerender(noticeElement(barProps(true)));
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("notice-center-toggle")),
    );

    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = screen.getByTestId("notice-shell-error-1");
    expect(row.textContent).toContain("Could not refresh history.");
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    expect(onRetryWorkspaceError).toHaveBeenCalledWith("shell-error-1");
    await user.click(screen.getByTestId("notice-center-toggle"));
    await user.click(
      within(screen.getByTestId("notice-shell-error-1")).getByRole("button", {
        name: "Dismiss notice",
      }),
    );
    expect(onDismissWorkspaceError).toHaveBeenCalledWith("shell-error-1");
  });
});

describe("live editing Notices", () => {
  // Each reason's way forward, from the Notice itself: Try again runs the
  // connection retry, or the owner's Resume, or nothing can help.
  it.each([
    ["unsent-edits-limit", "retry"],
    ["document-unavailable", "resume"],
    ["session-host-diverged", null],
  ] as const)("%s offers %s from the Notice", async (reason, step) => {
    const user = userEvent.setup();
    const onRetryLiveDelivery = vi.fn();
    const onResumeLiveEditing = vi.fn();
    renderNotices({
      syncStatus: liveDeliveryStatus("retrying", reason),
      onRetryLiveDelivery,
      onResumeLiveEditing,
    });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = screen.getByTestId("notice-owner-live-delivery");
    expect(row.textContent).not.toMatch(/Live documents/);
    const tryAgain = within(row).queryByRole("button", { name: "Try again" });
    if (step === null) {
      expect(tryAgain).toBeNull();
      return;
    }
    await user.click(tryAgain!);
    expect(onRetryLiveDelivery).toHaveBeenCalledTimes(step === "retry" ? 1 : 0);
    expect(onResumeLiveEditing).toHaveBeenCalledTimes(step === "resume" ? 1 : 0);
  });

  it("offers Try again and Stop live editing for a page whose edits the server refused", async () => {
    const user = userEvent.setup();
    const onRetryRefusedEdits = vi.fn();
    const onStopRefusedPages = vi.fn();
    const refused = (recovery: "paused" | "retrying"): SyncStatusResult => ({
      ...liveDeliveryStatus("active"),
      ownerLiveQuarantines: [
        {
          objectId: "object-1",
          path: "Plans/Plan.md",
          reason: "live-edit-unadmitted",
          storedOn: "this-computer",
          incident: `incident-${recovery}`,
          recovery,
        },
      ],
    });
    const { rerender } = renderNotices({
      syncStatus: refused("paused"),
      onRetryRefusedEdits,
      onStopRefusedPages,
    });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = () => screen.getByTestId("notice-owner-live-refused-edits");
    expect(row().textContent).toContain(
      "The server refused live edits to Plan.md. Your edits are kept. Try again, or stop live editing to put them in the file.",
    );
    await user.click(within(row()).getByRole("button", { name: "Try again" }));
    expect(onRetryRefusedEdits).toHaveBeenCalledTimes(1);
    // A step runs where its row is, so Notices stays open on it.
    await user.click(within(row()).getByRole("button", { name: "Stop live editing" }));
    expect(onStopRefusedPages).toHaveBeenCalledTimes(1);

    // While a Try again waits, there is nothing more to do.
    rerender(
      noticeElement({ syncStatus: refused("retrying"), onRetryRefusedEdits, onStopRefusedPages }),
    );
    expect(row().textContent).toContain(
      "The server refused live edits to Plan.md. Your edits are kept.",
    );
    expect(within(row()).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(row()).queryByRole("button", { name: "Stop live editing" })).toBeNull();
  });

  it("offers only Try again for edits the server keeps, since a Stop leaves them there", async () => {
    const user = userEvent.setup();
    renderNotices({
      syncStatus: keptEditsStatus({ storedOn: "server", incident: "server:outbox-1:1" }),
      onRetryRefusedEdits: vi.fn(),
      onStopRefusedPages: vi.fn(),
    });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = screen.getByTestId("notice-owner-live-refused-edits");
    expect(row.textContent).toContain(
      "The server refused live edits to Plan.md. Your edits are kept. Try again to send them again.",
    );
    expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Stop live editing" })).toBeNull();
  });

  it("offers to write again or save a copy of kept edits a Stop could not write", async () => {
    const user = userEvent.setup();
    const onWriteKeptEditsAgain = vi.fn();
    const onSaveKeptEditsCopy = vi.fn();
    const { rerender } = renderNotices({
      syncStatus: keptEditsStatus({ recovery: "not-written", incident: "release:object-1" }),
      onWriteKeptEditsAgain,
      onSaveKeptEditsCopy,
    });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = () => screen.getByTestId("notice-owner-live-unwritten-edits");
    expect(row().textContent).toContain(
      "dohc stopped live editing for Plan.md but could not put your kept edits in the file. Try again to write them, or save a copy to keep them next to the file.",
    );
    expect(within(row()).getByRole("button", { name: "Save a copy" })).toBeTruthy();
    await user.click(within(row()).getByRole("button", { name: "Try again" }));
    expect(onWriteKeptEditsAgain).toHaveBeenCalledTimes(1);

    // Notices stays open on the row its step ran from.
    rerender(
      noticeElement({
        syncStatus: keptEditsStatus({ recovery: "cannot-write", incident: "release:object-1" }),
        onWriteKeptEditsAgain,
        onSaveKeptEditsCopy,
      }),
    );
    expect(row().textContent).toContain(
      "dohc stopped live editing for Plan.md but could not put your kept edits in the file. Save a copy to keep them next to the file.",
    );
    expect(within(row()).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(within(row()).getByRole("button", { name: "Save a copy" }));
    expect(onSaveKeptEditsCopy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("notice-owner-live-refused-edits")).toBeNull();
  });
});

function keptEditsStatus(
  row: Partial<NonNullable<SyncStatusResult["ownerLiveQuarantines"]>[number]>,
): SyncStatusResult {
  return {
    ...liveDeliveryStatus("active"),
    ownerLiveQuarantines: [
      {
        objectId: "object-1",
        path: "Plans/Plan.md",
        reason: "live-edit-unadmitted",
        storedOn: "this-computer",
        incident: "outbox-1:head-1:0",
        recovery: "paused",
        ...row,
      },
    ],
  };
}

function liveDeliveryStatus(
  ownerLiveDelivery: NonNullable<SyncStatusResult["ownerLiveDelivery"]>,
  ownerLiveDeliveryReason?: SyncStatusResult["ownerLiveDeliveryReason"],
): SyncStatusResult {
  return {
    state: "synced",
    pendingChangeCount: 0,
    lastSyncedAtMs: null,
    liveSessionsGeneration: 0,
    historyRecordingUnavailable: false,
    historyShareView: false,
    ownerLiveDelivery,
    ...(ownerLiveDeliveryReason ? { ownerLiveDeliveryReason } : {}),
  };
}
