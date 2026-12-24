import { useCallback } from "react";
import { useDesktopUpdate, useUpdateFailureNotices, type DesktopUpdate } from "../UpdateButton";
import { useCrashReport, type CrashReportNotify } from "./useCrashReport";
import { useKeptTyping } from "./useKeptTyping";
import type { ShellErrorKind, useShellError } from "./useShellError";
import { useSignInNotEndedNotice } from "./useSignInNotEndedNotice";
import { useWorkspacePathOpenFailures } from "./workspacePathOpenFailures";

// The notice owner of one window, as these sources file into it.
export interface WindowNoticeOwner {
  reportFailure: ReturnType<typeof useShellError>["reportShellFailure"];
  reportError: CrashReportNotify["reportError"];
  showSuccess: (message: string) => void;
  clearKind: (...kinds: ShellErrorKind[]) => void;
  clearIdentity: (identity: string) => void;
}

/**
 * dohc's update, as a title bar button and a Notices row for each failure.
 * `workspaceId` is the workspace the window shows, or null for none.
 */
export function useUpdateNotices(
  workspaceId: string | null,
  owner: Pick<WindowNoticeOwner, "reportFailure" | "showSuccess" | "clearKind">,
): DesktopUpdate {
  const { reportFailure, showSuccess, clearKind } = owner;
  const update = useDesktopUpdate(reportFailure);
  const clear = useCallback(() => clearKind("update"), [clearKind]);
  useUpdateFailureNotices(update, workspaceId ?? "", reportFailure, clear, showSuccess);
  return update;
}

/**
 * The notices every window files, whatever it shows: dohc's update, the
 * crash report this computer keeps, typing kept from workspaces no longer
 * listed, folders the OS asked dohc to open that did not open, and a sign-in
 * Disconnect could not end on its server. What else a window files stays with
 * that window.
 */
export function useWindowNotices(workspaceId: string | null, owner: WindowNoticeOwner) {
  useWorkspacePathOpenFailures(workspaceId, owner.reportFailure);
  useSignInNotEndedNotice(owner.reportFailure);
  const update = useUpdateNotices(workspaceId, owner);
  const crash = useCrashReport({ reportError: owner.reportError, showSuccess: owner.showSuccess });
  const keptTyping = useKeptTyping(owner);
  return { update, crash, keptTyping };
}
