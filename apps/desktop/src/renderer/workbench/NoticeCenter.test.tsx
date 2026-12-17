// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NoticeRow, SyncStatusResult } from "../../ipc/bridgeContract";
import {
  NoticeCenter,
  WorkspaceErrorToast,
  type SentNotice,
  type WorkspaceErrorNotice,
} from "./NoticeCenter";
import { useStatusNotices } from "../shell/useStatusNotices";

describe("a failure that tries again in place", () => {
  const failed: WorkspaceErrorNotice = {
    id: "sent-list",
    message: "dohc could not read Notices sent to you.",
    atMs: 1,
    canRetry: true,
    retryStays: true,
    seen: true,
  };

  it("says Trying again… on the toast and the row while it runs, and not while a step runs", async () => {
    const busy = { ...failed, seen: false, retryBusy: true };
    const toast = render(<WorkspaceErrorToast error={busy} onRetry={vi.fn()} />);
    const toastRetry = () => {
      const button = screen.getByTestId("workspace-shell-error-retry");
      return [
        button.textContent,
        button.getAttribute("aria-busy"),
        button.hasAttribute("disabled"),
      ];
    };
    expect(toastRetry()).toEqual(["Trying again…", "true", true]);
    toast.rerender(
      <WorkspaceErrorToast
        error={{ ...busy, actionLabel: "Stop", actionBusy: 0 }}
        onRetry={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(toastRetry()).toEqual(["Try again", null, true]);
    cleanup();

    const props = { onRetryWorkspaceError: vi.fn(), onWorkspaceErrorAction: vi.fn() };
    const rows = renderNotices({ ...props, workspaceErrors: [{ ...failed, retryBusy: true }] });
    await userEvent.click(screen.getByTestId("notice-center-toggle"));
    const rowRetry = (name: string) =>
      within(screen.getByTestId("notice-sent-list")).getByRole("button", { name });
    expect(rowRetry("Trying again…").getAttribute("aria-busy")).toBe("true");
    rows.rerender(
      noticeElement({
        ...props,
        workspaceErrors: [{ ...failed, retryBusy: true, actionLabel: "Stop", actionBusy: 0 }],
      }),
    );
    expect(rowRetry("Try again").getAttribute("aria-busy")).toBeNull();
    rows.rerender(noticeElement({ ...props, workspaceErrors: [failed] }));
    expect(rowRetry("Try again").hasAttribute("disabled")).toBe(false);
  });
});

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// What the shell hands useStatusNotices, named as the steps it offers.
type StatusProps = {
  syncStatus?: SyncStatusResult | null;
  failedSaves?: number;
  conflictSummaries?: string[];
  onOpenConflicts?: () => void;
  onRefreshShareView?: () => void;
  onRebuildEngineStore?: () => void;
  onRetryLiveDelivery?: () => void;
  onOpenLiveDocuments?: () => void;
  onOpenSharingDeclined?: (versionId: string, objectId: string) => void;
  onConnectServer?: () => void;
  onSignInAgain?: () => void;
  onConfirmSyncAccount?: () => void;
  onOpenSyncSettings?: () => void;
};
type NoticeProps = Partial<Parameters<typeof NoticeCenter>[0]> & StatusProps;

function noticeElement(props: NoticeProps = {}) {
  return <ShellNotices {...props} />;
}

// NoticeCenter as the shell mounts it: its sync status rows come from
// useStatusNotices.
function ShellNotices(props: NoticeProps) {
  const workspaceId = props.workspaceId ?? "ws-status-test";
  const statusNotices = useStatusNotices({
    workspaceId,
    status: props.syncStatus ?? null,
    failedSaves: props.failedSaves ?? 0,
    conflictSummaries: props.conflictSummaries ?? [],
    steps: {
      openConflicts: props.onOpenConflicts ?? (() => {}),
      refreshShareView: props.onRefreshShareView ?? (() => {}),
      rebuildEngineStore: props.onRebuildEngineStore ?? (() => {}),
      retryLiveDelivery: props.onRetryLiveDelivery,
      openLiveDocuments: props.onOpenLiveDocuments,
      openSharingDeclined: props.onOpenSharingDeclined,
      connectServer: props.onConnectServer,
      signInAgain: props.onSignInAgain,
      confirmSyncAccount: props.onConfirmSyncAccount,
      openSyncSettings: props.onOpenSyncSettings,
    },
  });
  return (
    <NoticeCenter
      workspaceId={workspaceId}
      {...(props.host ? { host: props.host } : {})}
      {...(props.agentRunning ? { agentRunning: props.agentRunning } : {})}
      activeAgentRun={props.activeAgentRun ?? null}
      onOpenHistory={props.onOpenHistory ?? (() => {})}
      statusNotices={statusNotices}
      {...(props.workspaceErrors ? { workspaceErrors: props.workspaceErrors } : {})}
      {...(props.onRetryWorkspaceError
        ? { onRetryWorkspaceError: props.onRetryWorkspaceError }
        : {})}
      {...(props.onWorkspaceErrorAction
        ? { onWorkspaceErrorAction: props.onWorkspaceErrorAction }
        : {})}
      {...(props.onHideWorkspaceError ? { onHideWorkspaceError: props.onHideWorkspaceError } : {})}
      {...(props.onDismissWorkspaceError
        ? { onDismissWorkspaceError: props.onDismissWorkspaceError }
        : {})}
      {...(props.automationHolds ? { automationHolds: props.automationHolds } : {})}
      {...(props.onAllowAutomationHold
        ? { onAllowAutomationHold: props.onAllowAutomationHold }
        : {})}
      {...(props.automationHoldsUnreadable
        ? { automationHoldsUnreadable: props.automationHoldsUnreadable }
        : {})}
      {...(props.onResetAutomationHolds
        ? { onResetAutomationHolds: props.onResetAutomationHolds }
        : {})}
      {...(props.onRevealAutomationHolds
        ? { onRevealAutomationHolds: props.onRevealAutomationHolds }
        : {})}
      {...(props.sentNotices ? { sentNotices: props.sentNotices } : {})}
      {...(props.sentNoticeToast ? { sentNoticeToast: props.sentNoticeToast } : {})}
      {...(props.onHideSentNoticeToast
        ? { onHideSentNoticeToast: props.onHideSentNoticeToast }
        : {})}
      {...(props.onOpenSentNotice ? { onOpenSentNotice: props.onOpenSentNotice } : {})}
      {...(props.listsLoading ? { listsLoading: props.listsLoading } : {})}
      {...(props.onRetryLists ? { onRetryLists: props.onRetryLists } : {})}
      {...(props.sentNoticesAccount !== undefined
        ? { sentNoticesAccount: props.sentNoticesAccount }
        : {})}
      {...(props.onDismissSentNotices ? { onDismissSentNotices: props.onDismissSentNotices } : {})}
      {...(props.onReadAllSentNotices ? { onReadAllSentNotices: props.onReadAllSentNotices } : {})}
      {...(props.onReadSentNotice ? { onReadSentNotice: props.onReadSentNotice } : {})}
      {...(props.automationStops ? { automationStops: props.automationStops } : {})}
      {...(props.onDismissAutomationStops
        ? { onDismissAutomationStops: props.onDismissAutomationStops }
        : {})}
      {...(props.onRunSentNoticeNow ? { onRunSentNoticeNow: props.onRunSentNoticeNow } : {})}
      {...(props.onRetrySentNotice ? { onRetrySentNotice: props.onRetrySentNotice } : {})}
      {...(props.onOpenTarget ? { onOpenTarget: props.onOpenTarget } : {})}
      {...(props.onReviewShareChanges ? { onReviewShareChanges: props.onReviewShareChanges } : {})}
      {...(props.crashReport ? { crashReport: props.crashReport } : {})}
      {...(props.onSendCrashReport ? { onSendCrashReport: props.onSendCrashReport } : {})}
      {...(props.keptTyping ? { keptTyping: props.keptTyping } : {})}
      {...(props.onDismissKeptTyping ? { onDismissKeptTyping: props.onDismissKeptTyping } : {})}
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
  it("asks once to allow a step that reaches more only because an editor left", async () => {
    const hold = {
      automationId: "collection:Trip#spend",
      automationName: "Spend",
      definitionHash: "0123456789abcdef",
      step: "0",
      seq: 4,
      collection: "Trip",
      collectionPath: "Projects/Trip",
      target: "Budget",
      action: "change" as const,
      stoppedFor: "bob@dohc.test",
      fileUnread: false,
      onServer: false,
    };
    const onAllowAutomationHold = vi.fn();
    renderNotices({ automationHolds: [hold, { ...hold, onServer: true }], onAllowAutomationHold });
    await userEvent.click(screen.getByTestId("notice-center-toggle"));
    const notice = await screen.findByTestId("notice-automation-hold-collection:Trip#spend-0");
    expect(notice.textContent).toContain('Automation "Spend" is waiting');
    expect(notice.textContent).toContain(
      "A step in Trip can now change Budget. It stopped before because bob@dohc.test could not. Allow it to run?",
    );
    await userEvent.click(within(notice).getByRole("button", { name: "Allow" }));
    expect(onAllowAutomationHold).toHaveBeenCalledWith(hold);
    await userEvent.click(screen.getByTestId("notice-center-toggle"));
    const onServer = await screen.findByTestId(
      "notice-automation-hold-server-collection:Trip#spend-0",
    );
    expect(onServer.textContent).toContain('Automation "Spend" is waiting on your server');
    await userEvent.click(within(onServer).getByRole("button", { name: "Allow" }));
    expect(onAllowAutomationHold).toHaveBeenLastCalledWith({ ...hold, onServer: true });
  });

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
  it("clears every row with its own × after one confirm, and keeps what cannot be dismissed", async () => {
    const user = userEvent.setup();
    const error = (id: string, noDismiss: boolean): WorkspaceErrorNotice => ({
      id,
      tone: "warning",
      title: `Failure ${id}`,
      message: "",
      atMs: 0,
      canRetry: false,
      seen: true,
      noDismiss,
    });
    const onDismissWorkspaceError = vi.fn();
    const onDismissSentNotices = vi.fn();
    const onDismissKeptTyping = vi.fn(async () => undefined);
    renderNotices({
      workspaceErrors: [error("gone", false), error("stays", true)],
      onDismissWorkspaceError,
      sentNotices: [sentRow("a"), sentRow("wake", { kind: "automation-wake" })],
      onDismissSentNotices,
      keptTyping: [
        { workspaceId: "left", recordId: "a".repeat(64), path: "plan.md", text: "typed" },
      ],
      onDismissKeptTyping,
    });
    await user.click(screen.getByTestId("notice-center-toggle"));

    await user.click(screen.getByTestId("notice-center-clear-all"));
    expect(screen.getByTestId("notice-center-clear-confirm").textContent).toBe("Clear 2 Notices");
    expect(document.activeElement).toBe(screen.getByTestId("notice-center-clear-cancel"));
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("notice-center-clear-confirm")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("notice-center-clear-all"));
    expect(screen.getByTestId("notice-center")).toBeTruthy();
    await user.click(screen.getByTestId("notice-center-clear-all"));
    await user.keyboard("{ArrowDown}{Escape}");
    expect(screen.queryByTestId("notice-center-clear-confirm")).toBeNull();
    expect(screen.getByTestId("notice-center")).toBeTruthy();

    await user.click(screen.getByTestId("notice-center-clear-all"));
    await user.click(screen.getByTestId("notice-center-clear-confirm"));
    expect(onDismissWorkspaceError).toHaveBeenCalledExactlyOnceWith("gone");
    expect(onDismissSentNotices).toHaveBeenCalledExactlyOnceWith([sentRow("a").notice]);
    expect(onDismissKeptTyping).not.toHaveBeenCalled();
    expect(screen.getByTestId("notice-center")).toBeTruthy();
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

  // A workspace switch remounts Notices before its first status read answers.
  // Live editing, refusals and a declined file each warn at once.
  const warnedStatus = (headBlobSha256 = "a".repeat(64)): SyncStatusResult => ({
    ...liveDeliveryStatus("retrying", "session-host-refused"),
    hasOwnerLiveRefusals: true,
    sharingDeclined: [declined({ headBlobSha256 })],
  });
  async function closeEveryWarning(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Dismiss live editing notice" }));
    await user.click(screen.getByRole("button", { name: "Dismiss live editing refusals notice" }));
    await user.click(screen.getByTestId("notice-center-toggle"));
    await user.click(screen.getByTestId("notice-sharing-declined-main:object-1-dismiss"));
    await user.click(screen.getByTestId("notice-center-toggle"));
  }
  const statusToasts = () =>
    ["owner-live-delivery-toast", "owner-live-refusals-toast", "sharing-declined-toast"].filter(
      (id) => screen.queryByTestId(id),
    );

  it("keeps closed status toasts and a dismissed row away when a workspace switch remounts Notices", async () => {
    const user = userEvent.setup();
    const first = renderNotices({ syncStatus: warnedStatus() });
    await closeEveryWarning(user);
    first.unmount();

    const { rerender } = renderNotices({ syncStatus: null });
    rerender(noticeElement({ syncStatus: warnedStatus() }));
    expect(statusToasts()).toEqual([]);
    await user.click(screen.getByTestId("notice-center-toggle"));
    expect(screen.getByTestId("notice-owner-live-delivery")).toBeTruthy();
    expect(screen.getByTestId("notice-owner-live-refusals")).toBeTruthy();
    expect(screen.queryByTestId("notice-sharing-declined-main:object-1")).toBeNull();
  });

  it("announces again after a remount once the warnings end or the file is saved again", async () => {
    const user = userEvent.setup();
    const first = renderNotices({ syncStatus: warnedStatus() });
    await closeEveryWarning(user);
    first.unmount();

    const { rerender } = renderNotices({ syncStatus: liveDeliveryStatus("active") });
    rerender(noticeElement({ syncStatus: warnedStatus("b".repeat(64)) }));
    expect(statusToasts()).toEqual([
      "owner-live-delivery-toast",
      "owner-live-refusals-toast",
      "sharing-declined-toast",
    ]);
  });

  // The shell's question returns focus to whatever had it when Rebuild ran.
  it("runs Rebuild with focus back on the Notices toggle", async () => {
    let focused: Element | null = null;
    renderNotices({
      syncStatus: {
        state: "synced",
        pendingChangeCount: 0,
        lastSyncedAtMs: null,
        liveSessionsGeneration: 0,
        historyCaptureFailed: true,
        engineStoreRefused: "state-corrupt",
        historyRecordingUnavailable: false,
        historyShareView: false,
      },
      onRebuildEngineStore: () => {
        focused = document.activeElement;
      },
    });

    await userEvent.click(screen.getByTestId("notice-center-toggle"));
    await userEvent.click(
      within(screen.getByTestId("notice-engine-store-refused")).getByRole("button", {
        name: "Rebuild",
      }),
    );
    expect(focused).toBe(screen.getByTestId("notice-center-toggle"));
  });
});

function sentRow(
  noticeId: string,
  overrides: Partial<NoticeRow> = {},
  folder: string | null = null,
): SentNotice {
  return {
    notice: {
      store: "account",
      noticeId,
      kind: "mention",
      workspaceId: "ws-status-test",
      recipientShareId: null,
      senderKind: "person",
      senderLabel: "Ana",
      title: `Ana mentioned you in Trip ${noticeId}`,
      body: "Can you check day 2?",
      target: { path: "Trip/day-2.md" },
      createdAtMs: 1_700_000_000_000,
      readAtMs: null,
      postedHere: false,
      ...overrides,
    },
    folder,
    openable: true,
    retryable: false,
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

type SharingDeclined = NonNullable<SyncStatusResult["sharingDeclined"]>[number];

function declined(overrides: Partial<SharingDeclined> = {}): SharingDeclined {
  return {
    path: "notes/large.md",
    objectId: "object-1",
    versionId: "main",
    lineagePruned: false,
    headBlobSha256: "a".repeat(64),
    constraint: "MAX_YDOC_UPDATE_BYTES",
    limitBytes: 262_144,
    observedBytes: 280_001,
    ...overrides,
  };
}
