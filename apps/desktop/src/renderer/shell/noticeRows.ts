import type { WorkspaceErrorNotice } from "../workbench/NoticeCenter";
import { errorDetails, shellNoticeFields, type ErrorDetailField } from "./copyDetails";
import type { ShellError } from "./useShellError";

// The window a Notices row shows in, for the facts its Copy details adds
// about where it happened. Which rows a window files, and what a press on a
// row may open, stay with the window.
export type NoticeWindow =
  // An owned home: a local workspace or a connected one.
  | { kind: "home"; workspace: string; folder: string; dohc: string | null; stopped?: boolean }
  // A received share, in the isolated shared view.
  | { kind: "shared"; shareId: string | null }
  // No workspace open: the workspace manager, first run, or a window that
  // could not read its workspace list.
  | { kind: "none" };

function windowFacts(window: NoticeWindow): ErrorDetailField[] {
  switch (window.kind) {
    case "home":
      return [
        ["Workspace", window.workspace],
        ["Folder", window.folder],
        ["dohc", window.dohc],
      ];
    case "shared":
      return [["Share id", window.shareId]];
    case "none":
      return [];
  }
}

// A share capture lists the files it kept out. Their paths are for the
// person to use elsewhere, so they copy as a named list, not a report.
function shareCaptureCopy(error: ShellError): Pick<WorkspaceErrorNotice, "filePaths" | "copy"> {
  const paths = (error.details ?? []).map((detail) => String(detail[1]));
  return {
    filePaths: paths,
    ...(paths.length ? { copy: { label: "Copy file paths", text: paths.join("\n") } } : {}),
  };
}

function copyOf(
  error: ShellError,
  facts: readonly ErrorDetailField[],
  platform: string,
): Pick<WorkspaceErrorNotice, "filePaths" | "copy"> {
  // A change of state, not a failure: there is nothing to report.
  if (error.change) return {};
  if (error.kind === "share-capture") return shareCaptureCopy(error);
  return {
    copy: {
      report: errorDetails([
        ...shellNoticeFields(error),
        ...facts,
        ["Platform", platform],
        ["Time", new Date(error.atMs).toISOString()],
      ]),
    },
  };
}

/** The rows Notices draws for a window's shell notices, in the same order. */
export function noticeRows(
  errors: readonly ShellError[],
  window: NoticeWindow,
  platform: string,
): WorkspaceErrorNotice[] {
  const facts = windowFacts(window);
  return errors.map((error) => ({
    id: error.id,
    ...(error.tone ? { tone: error.tone } : {}),
    ...(error.stays ? { stays: true } : {}),
    message: error.message,
    ...(error.title ? { title: error.title } : {}),
    ...(error.lastLine ? { lastLine: error.lastLine } : {}),
    ...(error.paths ? { paths: error.paths } : {}),
    ...(error.rows ? { rows: error.rows } : {}),
    ...(error.lead ? { lead: error.lead } : {}),
    ...(error.command ? { command: error.command } : {}),
    ...copyOf(error, facts, platform),
    atMs: error.atMs,
    canRetry: error.retry !== null,
    ...(error.kind === "document-save" && window.kind === "home" && window.stopped
      ? { retryBlocked: "Reopen the workspace before trying to save again." }
      : {}),
    ...(error.retryBusy ? { retryBusy: true } : {}),
    ...(error.retryStays ? { retryStays: true } : {}),
    ...(error.action ? { actionLabel: error.action.label } : {}),
    ...(error.action?.afterRetry ? { actionAfterRetry: true } : {}),
    ...(error.action?.additional
      ? { additionalActionLabels: error.action.additional.map((action) => action.label) }
      : {}),
    ...(error.action?.busy !== undefined ? { actionBusy: error.action.busy } : {}),
    ...(error.action?.stays ? { actionStays: true } : {}),
    seen: error.seen,
    ...(error.read ? { read: true } : {}),
    ...(error.noDismiss ? { noDismiss: true } : {}),
    // A press opens it only where the window passes Notices a way to open.
    ...(error.target ? { target: error.target } : {}),
  }));
}
