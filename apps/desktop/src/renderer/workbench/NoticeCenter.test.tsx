// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import type { NoticeAction } from "./NoticeCenter";
import { NoticeCenter } from "./NoticeCenter";
import { useStatusNotices } from "../shell/useStatusNotices";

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
  onResumeLiveEditing?: () => void;
  onRetryLiveShares?: () => void;
  onRetryRefusedEdits?: () => void;
  onStopRefusedPages?: () => void;
  onWriteKeptEditsAgain?: () => void;
  onSaveKeptEditsCopy?: () => void;
  onOpenSharingDeclined?: (versionId: string, objectId: string) => void;
  onConnectServer?: () => void;
  onSignInAgain?: () => void;
  onConfirmSyncAccount?: () => void;
  onOpenSyncSettings?: () => void;
  updateApp?: NoticeAction;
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
      resumeLiveEditing: props.onResumeLiveEditing,
      retryLiveShares: props.onRetryLiveShares,
      retryRefusedEdits: props.onRetryRefusedEdits,
      stopRefusedPages: props.onStopRefusedPages,
      writeKeptEditsAgain: props.onWriteKeptEditsAgain,
      saveKeptEditsCopy: props.onSaveKeptEditsCopy,
      openSharingDeclined: props.onOpenSharingDeclined,
      connectServer: props.onConnectServer,
      signInAgain: props.onSignInAgain,
      confirmSyncAccount: props.onConfirmSyncAccount,
      openSyncSettings: props.onOpenSyncSettings,
      updateApp: props.updateApp,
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
});

describe("live editing Notices", () => {
  // Each reason's way forward, from the Notice itself: Try again runs the
  // connection retry, or the owner's Resume, or nothing can help.
  it.each([
    ["unsent-edits-limit", "retry"],
    ["document-unavailable", "resume"],
    ["workspace-changed", "none"],
    ["session-host-refused", "resume"],
    ["session-host-diverged", null],
    ["note-format-old", null],
    ["live-document-without-lineage", "resume"],
    ["live-seed-fidelity-refused", "resume"],
    ["live-edit-unadmitted", "resume"],
    ["live-history-over-budget", "resume"],
    ["live-history-held", null],
    ["live-start-failing", "resume"],
    ["conflict-parent-withheld", null],
  ] as const)("%s offers %s from the Notice", async (reason, step) => {
    // dohc fixes these by itself, so their Notice waits for the retry to last.
    const quiet = reason === "live-history-held" || reason === "live-start-failing";
    if (quiet) vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup(quiet ? { advanceTimers: vi.advanceTimersByTime } : {});
    const onRetryLiveDelivery = vi.fn();
    const onResumeLiveEditing = vi.fn();
    renderNotices({
      syncStatus: liveDeliveryStatus("retrying", reason),
      onRetryLiveDelivery,
      onResumeLiveEditing,
    });
    if (quiet) {
      expect(screen.queryByTestId("owner-live-delivery-toast")).toBeNull();
      act(() => vi.advanceTimersByTime(15_000));
    }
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

  it("keeps a dismissal to its own quiet reason", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const workspaceId = "ws-quiet-reasons";
    const { rerender } = renderNotices({
      workspaceId,
      syncStatus: liveDeliveryStatus("retrying", "live-history-held"),
    });
    act(() => vi.advanceTimersByTime(15_000));
    await user.click(screen.getByRole("button", { name: "Dismiss live editing notice" }));
    expect(screen.queryByTestId("owner-live-delivery-toast")).toBeNull();
    rerender(
      noticeElement({
        workspaceId,
        syncStatus: liveDeliveryStatus("retrying", "server-unreachable"),
      }),
    );
    act(() => vi.advanceTimersByTime(15_000));
    expect(screen.getByTestId("owner-live-delivery-toast")).toBeTruthy();
  });

  it("starts each refused share again from the refusals Notice", async () => {
    const user = userEvent.setup();
    const onRetryLiveShares = vi.fn();
    renderNotices({
      syncStatus: { ...liveDeliveryStatus("active"), hasOwnerLiveRefusals: true },
      onRetryLiveShares,
    });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = screen.getByTestId("notice-owner-live-refusals");
    expect(row.textContent).not.toMatch(/Live documents/);
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    expect(onRetryLiveShares).toHaveBeenCalledTimes(1);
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
    // An action closes Notices.
    await user.click(screen.getByTestId("notice-center-toggle"));
    await user.click(within(row()).getByRole("button", { name: "Stop live editing" }));
    expect(onStopRefusedPages).toHaveBeenCalledTimes(1);

    // While a Try again waits, there is nothing more to do.
    rerender(
      noticeElement({ syncStatus: refused("retrying"), onRetryRefusedEdits, onStopRefusedPages }),
    );
    await user.click(screen.getByTestId("notice-center-toggle"));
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

  it("names the pages a Stop puts in the file when the server keeps the edits for others", async () => {
    const user = userEvent.setup();
    const [here] = keptEditsStatus({}).ownerLiveQuarantines!;
    const server = {
      ...here!,
      objectId: "object-2",
      path: "Plans/Budget.md",
      storedOn: "server" as const,
    };
    const third = { ...here!, objectId: "object-3", path: "Plans/Trip.md" };
    const { rerender } = renderNotices({
      syncStatus: { ...keptEditsStatus({}), ownerLiveQuarantines: [here!, server] },
      onRetryRefusedEdits: vi.fn(),
      onStopRefusedPages: vi.fn(),
    });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = () => screen.getByTestId("notice-owner-live-refused-edits");
    expect(row().textContent).toContain(
      "The server refused live edits to 2 pages. Your edits are kept. Try again, or stop live editing for Plan.md to put its edits in the file.",
    );
    expect(within(row()).getByRole("button", { name: "Stop live editing" })).toBeTruthy();

    rerender(
      noticeElement({
        syncStatus: { ...keptEditsStatus({}), ownerLiveQuarantines: [here!, server, third] },
        onRetryRefusedEdits: vi.fn(),
        onStopRefusedPages: vi.fn(),
      }),
    );
    expect(row().textContent).toContain(
      "The server refused live edits to 3 pages. Your edits are kept. Try again, or stop live editing for 2 of them to put their edits in the file.",
    );
  });

  it("announces a page the server refuses again after its Try again", async () => {
    const user = userEvent.setup();
    const steps = { onRetryRefusedEdits: vi.fn(), onStopRefusedPages: vi.fn() };
    const toast = () => screen.queryByTestId("owner-live-refused-edits-toast");
    const { rerender } = renderNotices({
      syncStatus: keptEditsStatus({ incident: "outbox-1:head-1:0" }),
      ...steps,
    });
    await user.click(screen.getByLabelText("Dismiss live editing paused notice"));
    expect(toast()).toBeNull();
    // Try again raised the attempt count; nothing to do while it waits.
    rerender(
      noticeElement({
        syncStatus: keptEditsStatus({ incident: "outbox-1:head-1:1", recovery: "retrying" }),
        ...steps,
      }),
    );
    expect(toast()).toBeNull();
    // Refused again, under the same attempt count.
    rerender(
      noticeElement({ syncStatus: keptEditsStatus({ incident: "outbox-1:head-1:1" }), ...steps }),
    );
    expect(toast()).toBeTruthy();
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

    rerender(
      noticeElement({
        syncStatus: keptEditsStatus({ recovery: "cannot-write", incident: "release:object-1" }),
        onWriteKeptEditsAgain,
        onSaveKeptEditsCopy,
      }),
    );
    await user.click(screen.getByTestId("notice-center-toggle"));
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

describe("the Notice asking for a newer dohc", () => {
  const outdated: SyncStatusResult = { ...liveDeliveryStatus("active"), updateRequired: "app" };

  it("offers the title bar's next update step", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    renderNotices({ syncStatus: outdated, updateApp: { label: "Restart to update", onClick } });
    await user.click(screen.getByTestId("notice-center-toggle"));
    const row = screen.getByTestId("notice-relay-update-required");
    await user.click(within(row).getByRole("button", { name: "Restart to update" }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("offers no step while none can run", async () => {
    const user = userEvent.setup();
    renderNotices({ syncStatus: outdated });
    await user.click(screen.getByTestId("notice-center-toggle"));
    expect(
      within(screen.getByTestId("notice-relay-update-required")).queryAllByRole("button", {
        name: /update/i,
      }),
    ).toEqual([]);
  });
});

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
