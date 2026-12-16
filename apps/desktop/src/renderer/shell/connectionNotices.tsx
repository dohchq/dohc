import { useCallback, useMemo, type ReactNode } from "react";
import type { KeptTyping, ReportKinds } from "../../ipc/bridgeContract";
import type { NoticeTarget } from "../../notices/noticeTarget";
import { bridge } from "../bridge";
import {
  NoticeCenter,
  type CrashReportNotice,
  type RowOpen,
  type WorkspaceErrorNotice,
} from "../workbench/NoticeCenter";
import { errorDetails } from "./copyDetails";
import {
  ShellErrorReporter,
  ShellNoticeClear,
  useShellError,
  type ReportShellFailure,
} from "./useShellError";

// What a connection attempt hands the surface that owns its notices. The
// owner raises the toast and the Notices row; the panel shows nothing inline.
export interface ConnectionErrorReport {
  // The words a person reads, from `ipcErrorMessage`.
  message: string;
  // The error that caused them, for Copy details.
  cause?: unknown;
  // The address the failed attempt used, so an owner that reopens a closed
  // panel can put it back in the field. Null for a status check or a
  // disconnect, which carry no address of their own.
  serverUrl: string | null;
  // Runs the same attempt again, and answers false when the panel that made
  // it is gone or has moved on to a newer attempt. The owner opens the
  // panel again rather than retrying nothing.
  retry: (() => boolean) | null;
}

// What a surface accepts so it can pass connection failures up to whatever
// owns notices above it, and take an address back down when that owner
// reopens the surface to retry.
export interface ConnectionNoticeHost {
  onConnectionError?: (error: ConnectionErrorReport) => void;
  initialServerUrl?: string;
}

// useShellError scopes its errors to a workspace and clears them when that
// workspace changes. These surfaces sit outside any workspace, so the scope
// never changes and a route change cannot erase a notice.
const NO_WORKSPACE = "";

/**
 * A notice owner for surfaces outside the workspace shell: the workspace
 * manager, and a CloudLogin with nothing above it that owns errors. Same
 * toast, same Notices row, same Try again and Copy as the shell's own.
 */
export function useConnectionNotices() {
  const {
    shellErrors,
    reportShellFailure,
    reportShellError,
    reportOpenFolderFailure,
    showSuccessNotice,
    showWarningNotice,
    privacySettingsAction,
    showReportsNotice,
    retryShellError,
    runShellErrorAction,
    hideShellError,
    dismissShellError,
    clearKind,
    clearIdentity,
  } = useShellError(NO_WORKSPACE);

  // One reporter per surface: `reopen` is what that surface does when the
  // retry can no longer reach the panel that failed.
  const reporter = useCallback(
    (reopen?: (serverUrl: string | null) => void) => (error: ConnectionErrorReport) => {
      reportShellFailure({
        message: error.message,
        cause: error.cause,
        retry: () => {
          if (error.retry?.()) return;
          reopen?.(error.serverUrl);
        },
      });
    },
    [reportShellFailure],
  );

  const notices = useMemo<WorkspaceErrorNotice[]>(
    () =>
      shellErrors.map((error) => ({
        ...(error.tone ? { tone: error.tone } : {}),
        ...(error.stays ? { stays: true } : {}),
        id: error.id,
        message: error.message,
        ...(error.title ? { title: error.title } : {}),
        ...(error.command ? { command: error.command } : {}),
        copy: {
          report: errorDetails([
            ["Error", error.message],
            ...(error.title ? [["Title", error.title] as const] : []),
            ...(error.details ?? []),
            ["Platform", bridge().platform],
            ["Time", new Date(error.atMs).toISOString()],
          ]),
        },
        atMs: error.atMs,
        canRetry: error.retry !== null,
        ...(error.retryBusy ? { retryBusy: true } : {}),
        ...(error.retryStays ? { retryStays: true } : {}),
        ...(error.lead ? { lead: error.lead } : {}),
        ...(error.action ? { actionLabel: error.action.label } : {}),
        ...(error.action?.additional
          ? { additionalActionLabels: error.action.additional.map((action) => action.label) }
          : {}),
        seen: error.seen,
        ...(error.target ? { target: error.target } : {}),
      })),
    [shellErrors],
  );
  const reportsRow = shellErrors.find((error) => error.kind === "reports");
  const reportsNotice: { id: string; reports: ReportKinds } | null = reportsRow?.reports
    ? { id: reportsRow.id, reports: reportsRow.reports }
    : null;

  return {
    reporter,
    reportError: reportShellError,
    reportFailure: reportShellFailure,
    reportOpenFolderFailure,
    showSuccess: showSuccessNotice,
    showWarning: showWarningNotice,
    privacySettingsAction,
    showReportsNotice,
    reportsNotice,
    notices,
    retryNotice: retryShellError,
    runNoticeAction: runShellErrorAction,
    hideNotice: hideShellError,
    dismissNotice: dismissShellError,
    clearKind,
    clearIdentity,
  };
}

const NOOP = () => undefined;

/**
 * A notice owner for a screen with none above it, such as the one dohc shows
 * when it cannot read its workspace list. A copy that fails there still
 * reaches a toast and a Notices row, with Try again.
 */
export function StandaloneNotices(props: { children: ReactNode }) {
  return <NoticeSurface owner={useConnectionNotices()}>{props.children}</NoticeSurface>;
}

export function NoticeSurface(props: {
  owner: ReturnType<typeof useConnectionNotices>;
  children: ReactNode;
}) {
  const own = props.owner;
  return (
    <ShellErrorReporter.Provider value={own.reportFailure}>
      <ShellNoticeClear.Provider value={own.clearIdentity}>
        {props.children}
        <ConnectionNotices
          notices={own.notices}
          reportFailure={own.reportFailure}
          onRetry={own.retryNotice}
          onAction={own.runNoticeAction}
          onHide={own.hideNotice}
          onDismiss={own.dismissNotice}
        />
      </ShellNoticeClear.Provider>
    </ShellErrorReporter.Provider>
  );
}

/**
 * The shell's notice center, docked bottom-right of a surface that has no
 * status bar to hold it. Nothing renders until a notice exists, so the
 * first-run screen keeps its own chrome.
 */
export function ConnectionNotices(props: {
  notices: readonly WorkspaceErrorNotice[];
  // Where a copy from one of these notices reports its own failure.
  reportFailure: ReportShellFailure;
  onRetry: (id: string) => void;
  // Runs a notice's own step, such as Choose another folder.
  onAction?: (id: string, index?: number) => void;
  onHide: (id: string) => void;
  onDismiss: (id: string) => void;
  onShown?: (id: string) => void;
  onOpenTarget?: (target: NoticeTarget, signal: AbortSignal) => RowOpen;
  crashReport?: CrashReportNotice | null;
  onSendCrashReport?: () => void;
  onDismissCrashReport?: () => void;
  onReadCrashReport?: () => void;
  // Typing a failed join kept. With no workspace listed, only this host shows it.
  keptTyping?: readonly KeptTyping[];
  onDismissKeptTyping?: (kept: KeptTyping) => Promise<void>;
}) {
  if (props.notices.length === 0 && !props.crashReport && !props.keptTyping?.length) return null;
  return (
    <div data-testid="connection-notices" className="fixed bottom-2 right-3 z-30">
      <ShellErrorReporter.Provider value={props.reportFailure}>
        <NoticeCenter
          workspaceId={NO_WORKSPACE}
          host="corner"
          activeAgentRun={null}
          onOpenHistory={NOOP}
          workspaceErrors={props.notices}
          onRetryWorkspaceError={props.onRetry}
          {...(props.onAction ? { onWorkspaceErrorAction: props.onAction } : {})}
          onHideWorkspaceError={props.onHide}
          onDismissWorkspaceError={props.onDismiss}
          {...(props.onShown ? { onWorkspaceErrorShown: props.onShown } : {})}
          {...(props.onOpenTarget ? { onOpenTarget: props.onOpenTarget } : {})}
          crashReport={props.crashReport ?? null}
          {...(props.onSendCrashReport ? { onSendCrashReport: props.onSendCrashReport } : {})}
          {...(props.onDismissCrashReport
            ? { onDismissCrashReport: props.onDismissCrashReport }
            : {})}
          {...(props.onReadCrashReport ? { onReadCrashReport: props.onReadCrashReport } : {})}
          {...(props.keptTyping ? { keptTyping: props.keptTyping } : {})}
          {...(props.onDismissKeptTyping ? { onDismissKeptTyping: props.onDismissKeptTyping } : {})}
        />
      </ShellErrorReporter.Provider>
    </div>
  );
}
