import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { shareCaptureNoticeState } from "../../workspaces/shareCaptureNotice";
import type { ShareUnconfirmedChanges } from "../../workspaces/shareViewInfo";
import { CreationPartialError, creationPartialNotice } from "@dohc/cli/creation";
import { cutText } from "@dohc/workspace-contracts/names";
import type { ReportKinds } from "../../ipc/bridgeContract";
import {
  isLiveEditingRefusal,
  isPrivacyDenied,
  isStoppedWorkspaceCall,
  isStoppedWorkspaceRead,
  KEEPABLE_COLLECTIONS_REFUSALS,
  LASTING_COLLECTIONS_REFUSALS,
  readCollectionsRefusal,
  readError,
  refusalCode,
  UNKNOWN_ERROR_WORDS,
  USE_THIS_COMPUTER,
  waitedForCollectionMove,
  VOLUME_SHARES_NEW_FILES_WORDS,
  withErrorWords,
} from "../../ipc/errorWords";
import { NoticeOwner, type NoticeSink } from "../../notices/noticeOwner";
import type { NoticeTarget } from "../../notices/noticeTarget";
import { bridge } from "../bridge";
import { isJoinedByAnotherAccount } from "../../ipc/joinedAccountWords";
import {
  SETTLEMENT_ATTRIBUTION_REFUSED,
  SETTLEMENT_BINDING_CHANGED,
  SHARE_CHAT_REFUSED,
} from "../../notices/settlementRefusal";
import { MAX_OPEN_TABS } from "../workbench/workbenchState";
import { TextNotSavedError, type ErrorDetailField } from "./copyDetails";
import { reportsNoticeText } from "./useReportsNotice";
import type { DirectWriteNotice, DirectWriteNoticeKind } from "./useShareDirectWrites";
import { SAVED_TABS_TITLE, type SavedTabsNotice } from "./useSavedTabsReread";
import { STALL_MS } from "../ui/useShownAfter";
import { formatClock } from "../time";

// A file dohc kept while it saved, as its Notices row reads, and the step
// that moves it to a visible copy.
export interface KeptCopyNotice {
  id: number;
  message: string;
  save: () => void;
}

// Typing capture kept in History when its file changed outside dohc, as its
// Notices row reads. `raise` puts the row back, with its toast, in answer to
// something the person just did.
export interface CaptureRecoveryNotice {
  momentId: string;
  path: string;
  title: string;
  message: string;
  raise: boolean;
  open: () => void;
  dismiss: () => void;
}

// Text a change from elsewhere removed unseen, which the engine kept, as its
// Notices row reads. `raise` puts the row back, with its toast, after a
// dismissal the engine refused.
export interface MergeRemovalNotice {
  momentId: string;
  path: string;
  title: string;
  message: string;
  lastLine?: string;
  raise: boolean;
  copy: () => void;
  dismiss: () => void;
}

export type SettingsFileKind = "user-settings-file" | "workspace-settings-file";
export type ShellErrorKind =
  | "typing-checkpoint"
  | "typing-import"
  | "capture-recovery"
  | "merge-removal"
  | "capture-held"
  | "outside-copy-read"
  | "protected-copy-read"
  | "live-edit-refused"
  | "chat-no-runner"
  | "chat-budget-paused"
  | "chat-restricted"
  | "chat-wake-unreadable"
  | "chat-wake-dropped"
  | "chat-wake-parked"
  | "chat-wake-unconfirmed"
  | "chat-wake-runners-refused"
  | "chat-wake-runners-unreadable"
  | "chat-forward-stuck"
  | "tab-limit"
  | "workspace-search"
  | "cloud-sync"
  | "collections-waiting"
  | "collection-copies-left"
  | "sync-refusal"
  | "import-files"
  | "share-refresh"
  | "share-capture"
  | "share-collision-record"
  | "share-editing-not-ready"
  | "kept-copies-summary"
  | "kept-copies-more"
  | "drive-no-atomic-placement"
  | "network-share"
  | "cloud-sync-folder"
  | "file-recovery-unavailable"
  | "secret-key-unavailable"
  | "protected-files"
  | "kept-files"
  | "retained-copies"
  | "saved-tabs"
  | "record-history"
  | "record-history-run"
  | "reports"
  | "schedule-host"
  | "note-conversion"
  | "note-conversion-offered"
  | "update"
  | DirectWriteNoticeKind
  | SettingsFileKind;

// A message the toast and the Notices row can hold. A protocol response or a
// validation reason can run long; the report Copy makes keeps the rest.
export const SHELL_ERROR_MAX_CHARS = 500;
export const TRIED_AGAIN = "Tried again and failed.";
export const UNDO_ENDED = "This can no longer be undone.";
const undoEnded = (error: ShellError, now = Date.now()) =>
  error.undoUntil !== undefined && error.undoUntil <= now;
const endUndos = (current: readonly ShellError[], now = Date.now()): readonly ShellError[] =>
  current.some((error) => undoEnded(error, now))
    ? current.map((error) => {
        if (!undoEnded(error, now)) return error;
        const { action: _action, undoUntil: _undoUntil, ...rest } = error;
        return { ...rest, lastLine: UNDO_ENDED };
      })
    : current;

const shareCaptureNotices = new Map<string, { key: string; dismissed: boolean }>();

// One workspace error the notice center shows: a toast when it arrives, a
// row in Notices until it is retried or dismissed. An error that names a
// value the user can see owes them a way to ask again (AGENTS.md), so a
// retry rides with it; errors that are already over carry none.
export interface ShellError {
  // Omitted for a failure. A warning needs the person, though nothing failed.
  tone?: "success" | "warning";
  // A success toast that stays until it is closed, rather than fading.
  stays?: boolean;
  id: string;
  title?: string;
  message: string;
  // A line after the message that no clamp hides, such as how many more
  // files a list leaves out.
  lastLine?: string;
  // Paths the message lists, one per line under it.
  paths?: readonly string[];
  // Short facts the message lists, one per line under it, such as who
  // reaches a folder at which level. Copy details names each a row.
  rows?: readonly string[];
  // What just happened to the row, such as a choice that didn't run, on its
  // own line under the title. Notices reads it out when it appears.
  lead?: string;
  // A terminal command the message asks the person to run, shown with its copy.
  command?: string;
  // Facts for a report, one "label: value" line each, such as the error as
  // it arrived. They go into Copy details, not the text a person reads.
  details?: ReadonlyArray<ErrorDetailField>;
  // A change of state, such as a new level, not a failure: nothing to
  // report, so it has no Details.
  change?: true;
  // Answers false when it could not run, so the row stays.
  retry: (() => void | false) | null;
  retryBusy?: boolean;
  // Try again runs where the row is, as an action that `stays` does, so Notices stays open on its outcome.
  // With an identity, the row stays busy until its caller clears that identity (the retry worked), reports
  // it again (it failed, said in the row's lead), or STALL_MS passes.
  retryStays?: true;
  // A step offered beside Try again: one that fixes the cause, such as
  // opening the file it names, or a success notice's Undo. A step that
  // `ends` the notice removes its row when it runs; one that `reads` it
  // closes its toast and keeps the row.
  // afterRetry puts the action after Try again, so F6 lands on Try again.
  // `busy` names the step that is running, 0 for the action and 1 on for
  // each additional one: it reads as working and every step waits.
  // `stays`: its steps run where the row is, so Notices stays open on it.
  action?: {
    label: string;
    run: () => void;
    ends?: boolean;
    reads?: boolean;
    afterRetry?: true;
    additional?: { label: string; run: () => void }[];
    busy?: number;
    stays?: true;
  };
  // Where a press on the row goes: what it is about. Opening never runs
  // the row's action, so it never retries or ends the row.
  target?: NoticeTarget;
  onDismiss?: () => void;
  // The row has no Dismiss: it stays until its action runs or the workspace
  // closes.
  noDismiss?: boolean;
  kind?: ShellErrorKind;
  // A kept copy's row: it stays while the engine lists that copy.
  keptCopyId?: number;
  reports?: ReportKinds;
  // What the row is about, such as one record a creation left part way or
  // one person's Stop and restore. A row replaces only a row of the same
  // identity, whatever its message.
  identity?: string;
  atMs: number;
  // The toast was closed; the row in Notices stays until dismissed there.
  seen: boolean;
  // The row was read: its stored notice was, or a step that `reads` it ran.
  // Closing a toast alone leaves the row unread.
  read?: boolean;
  // When the row's Undo stops working: it goes, and the last line says so.
  undoUntil?: number;
}

// The error hook a notice owner hands to a shared part that reports its own
// failure, such as a copy the clipboard refused: `reportShellFailure`, for a
// failure the part has already worded. Outside an owner, the part says it in
// place only.
export type ReportShellFailure = (failure: {
  title?: string;
  message: string;
  cause?: unknown;
  // Files the row with no toast, for a failure its own surface already shows.
  quiet?: boolean;
  retry?: (() => void) | null;
  action?: ShellError["action"];
  target?: NoticeTarget;
  identity?: string;
}) => void;
export const ShellErrorReporter = createContext<ReportShellFailure | null>(null);
// Takes back the row of one identity, once what it named has worked.
export const ShellNoticeClear = createContext<((identity: string) => void) | null>(null);

const SECRET_KEY_FILE = ".dohc/engine/secret.key";

function secretKeyWords(reason: string): string {
  switch (reason) {
    case "volume-shares-new-files":
      return VOLUME_SHARES_NEW_FILES_WORDS;
    case "key-missing":
      return `The workspace secret key file is missing. If another computer protected these files with a passphrase, unlock them in Settings › Sync. Otherwise restore ${SECRET_KEY_FILE} from a backup.`;
    case "key-corrupt":
      return `The workspace secret key file is damaged. Restore ${SECRET_KEY_FILE} from a backup.`;
    default:
      return "dohc could not read the workspace secret key file.";
  }
}

// One notice owner for each workspace, filing into `sink`. Once the caller
// moves to another workspace, the owner of the one it left files nothing.
export function useNoticeOwner(workspaceId: string, sink: NoticeSink): NoticeOwner {
  const latest = useRef({ workspaceId, sink });
  latest.current = { workspaceId, sink };
  return useMemo(() => {
    const here = () => latest.current.workspaceId === workspaceId;
    return new NoticeOwner({
      report: (...notice) => {
        if (here()) latest.current.sink.report(...notice);
      },
      clear: (identity) => {
        if (here()) latest.current.sink.clear(identity);
      },
    });
  }, [workspaceId]);
}

// The words of a joined workspace's one notice that an account other than the
// one that joined is signed in, while that is so.
export interface OtherAccountNotice {
  title: string;
  message: string;
  switchAccount: () => void;
}
export const OTHER_ACCOUNT_NOTICE = "joined-other-account";

// `otherAccount` names that notice while it applies. A failure with that
// cause then files the notice and adds no toast of its own.
export function useShellError(
  workspaceId: string,
  retrySharedView?: () => void,
  otherAccount?: () => OtherAccountNotice | null,
) {
  const currentWorkspace = useRef(workspaceId);
  currentWorkspace.current = workspaceId;
  const [shellErrors, setShellErrors] = useState<readonly ShellError[]>([]);
  const shellErrorsRef = useRef(shellErrors);
  shellErrorsRef.current = shellErrors;
  const nextId = useRef(0);
  // Kept copies already shown in this workspace. A row the person dismissed
  // stays dismissed until the workspace opens again.
  const shownKeptCopies = useRef(new Set<number>());
  const shownKeptCopiesMore = useRef(false);
  // Sibling notices restored from local storage have a row without a toast.
  const shownOutsideCopies = useRef(new Map<string, string>());
  const shownCaptureRecoveries = useRef(new Set<string>());
  const shownMergeRemovals = useRef(new Set<string>());
  const shownCaptureHolds = useRef(new Set<string>());

  // A new error replaces an older one that says the same thing, or one of
  // the same kind, so a read that keeps failing is one row, not a pile.
  // `seen` files the row without a toast; "keep" gives it the seen state of
  // the row of its kind it replaces, so an open toast stays open, and files
  // it quietly when there is none.
  // "repeat" keeps an unchanged message's toast, and toasts a new message.
  // "reader" works like "repeat" and also keeps an unchanged message's
  // details, for a reader that can't see the refusal's cause.
  // "quiet" updates the row it replaces where it stands, with its id, time
  // and toast, so it never takes the toast from a newer row; with no row to
  // replace it files one without a toast.
  // A row that tests and other surfaces name passes a fixed `id`.
  const push = useCallback(
    (
      error: Omit<ShellError, "id" | "atMs" | "seen"> & { id?: string },
      seen: boolean | "keep" | "repeat" | "reader" | "quiet" = false,
    ): string | null => {
      if (currentWorkspace.current !== workspaceId) return null;
      nextId.current += 1;
      const id = error.id ?? `shell-error-${nextId.current}`;
      const atMs = Date.now();
      const message = cutText(error.message, SHELL_ERROR_MAX_CHARS);
      setShellErrors((current) => {
        const matches = (existing: ShellError) =>
          error.identity !== undefined || existing.identity !== undefined
            ? error.identity === existing.identity
            : existing.message === message ||
              (error.kind !== undefined && existing.kind === error.kind);
        const replaced = current.find(matches);
        const retried = replaced?.retryBusy && replaced.retryStays;
        if (replaced && (seen === "quiet" || retried)) {
          const updated: ShellError = {
            ...error,
            ...(retried ? { lead: error.lead ?? TRIED_AGAIN } : {}),
            ...(retried && replaced.read ? { read: true } : {}),
            message,
            id: replaced.id,
            atMs: replaced.atMs,
            seen: replaced.seen,
          };
          return current.flatMap((existing) =>
            existing === replaced ? [updated] : matches(existing) ? [] : [existing],
          );
        }
        const repeat = seen === "repeat" || seen === "reader";
        const repeated = repeat && replaced?.message === message ? replaced : undefined;
        const next: ShellError = {
          ...error,
          ...(seen === "reader" && repeated ? { details: repeated.details } : {}),
          message,
          id: repeated?.id ?? id,
          atMs: repeated?.atMs ?? atMs,
          seen: repeat
            ? (repeated?.seen ?? false)
            : seen === "keep" || seen === "quiet"
              ? (replaced?.seen ?? true)
              : seen,
        };
        return [...current.filter((existing) => !matches(existing)), next];
      });
      return id;
    },
    [workspaceId],
  );
  // The step a macOS privacy refusal offers: the pane where a person allows
  // dohc the folder. A pane macOS would not open files its own notice, in the
  // workspace that asked.
  const privacySettingsAction = useMemo<NonNullable<ShellError["action"]>>(() => {
    const run = (): void => {
      const owner = currentWorkspace.current;
      bridge()
        .openSystemPrivacySettings({})
        .catch((error: unknown) => {
          if (currentWorkspace.current !== owner) return;
          const { cause } = readError(error);
          push({
            message: withErrorWords("dohc could not open System Settings.", error),
            ...(cause ? { details: [["Cause", cause]] } : {}),
            retry: run,
            identity: "open-system-settings",
          });
        });
    };
    return { label: "Open System Settings", run };
  }, [push]);
  // Keeps the workspace's Collections on this computer, then runs `then`,
  // such as the step that was refused. Main asks first when another
  // computer may have them, and nothing runs when the person cancels. A
  // failure files its own row.
  const keepCollectionsHere = useCallback(
    (then: (() => void) | null) => {
      const owner = currentWorkspace.current;
      const run = (): void => {
        bridge()
          .keepCollectionsHere({ workspaceId: owner })
          .then(
            ({ kept }) => {
              if (kept && currentWorkspace.current === owner) then?.();
            },
            (error: unknown) => {
              if (currentWorkspace.current !== owner) return;
              const { cause } = readError(error);
              push({
                message: withErrorWords(
                  "dohc could not keep the Collections on this computer.",
                  error,
                ),
                ...(cause ? { details: [["Cause", cause]] } : {}),
                retry: run,
                identity: "keep-collections",
              });
            },
          );
      };
      run();
    },
    [push],
  );
  // Files the other-account notice when it applies, and answers whether it did.
  const reportOtherAccount = useCallback((): boolean => {
    const notice = otherAccount?.();
    if (!notice) return false;
    push(
      {
        title: notice.title,
        message: notice.message,
        retry: null,
        action: { label: "Switch account", run: notice.switchAccount },
        identity: OTHER_ACCOUNT_NOTICE,
      },
      "repeat",
    );
    return true;
  }, [otherAccount, push]);
  const clearIdentity = useCallback((identity: string) => {
    setShellErrors((current) =>
      current.some((error) => error.identity === identity)
        ? current.filter((error) => error.identity !== identity)
        : current,
    );
  }, []);
  const clearKind = useCallback((...kinds: ShellErrorKind[]) => {
    setShellErrors((current) =>
      current.some((error) => error.kind !== undefined && kinds.includes(error.kind))
        ? current.filter((error) => error.kind === undefined || !kinds.includes(error.kind))
        : current,
    );
  }, []);

  const filedShareCapture = useRef<string | null>(null);
  const reportShareCapture = useCallback(
    (
      shareId: string,
      paths: readonly string[] | null | undefined,
      snapshot?: ShareUnconfirmedChanges,
      ended = true,
    ) => {
      const identity = `share-capture:${workspaceId}:${shareId}`;
      const {
        filePaths: sortedPaths,
        unchecked,
        checked,
        key,
      } = shareCaptureNoticeState(paths, snapshot, ended);
      if (snapshot?.dismissedKey === key || (!unchecked && sortedPaths.length === 0)) {
        shareCaptureNotices.delete(identity);
        filedShareCapture.current = null;
        clearKind("share-capture");
        return;
      }
      const previous = shareCaptureNotices.get(identity);
      if (
        previous?.key === key &&
        (previous.dismissed || filedShareCapture.current === `${identity}:${key}`)
      )
        return;
      const notice = { key, dismissed: false };
      shareCaptureNotices.set(identity, notice);
      filedShareCapture.current = `${identity}:${key}`;
      push(
        {
          identity,
          kind: "share-capture",
          title: sortedPaths.length
            ? ended
              ? "Changes kept on this computer"
              : "Changes to copy now"
            : "Share check incomplete",
          message: [
            ...(unchecked
              ? [
                  checked > 0 || sortedPaths.length > 0
                    ? "dohc checked only some of this share's files."
                    : "dohc could not check this share's files.",
                ]
              : []),
            ...(sortedPaths.length
              ? [
                  "dohc could not confirm these changes reached the share.",
                  ...(ended
                    ? ["They are kept on this computer."]
                    : [
                        "A later change from the owner can replace these files.",
                        "Your saved changes stay in History.",
                      ]),
                ]
              : []),
            unchecked
              ? sortedPaths.length
                ? "Copy these files and any others you changed to another workspace now."
                : "Copy any files you changed to another workspace now."
              : ended
                ? "Copy these files to another workspace."
                : "Copy these files to another workspace now.",
          ].join(" "),
          details: sortedPaths.length
            ? sortedPaths.map((path) => ["File", path, path.length] as const)
            : undefined,
          retry: null,
          onDismiss: () => {
            notice.dismissed = true;
          },
        },
        previous?.key === key ? true : false,
      );
    },
    [workspaceId, clearKind, push],
  );

  const showTabLimitError = useCallback(
    (
      openTabCount: number,
      nextAction: "open this file" | "open another tab" | "create an editor group",
    ) => {
      push({
        message: `This workspace has ${openTabCount} open tabs; the limit is ${MAX_OPEN_TABS}. Close a tab to ${nextAction}.`,
        retry: null,
        kind: "tab-limit",
      });
    },
    [push],
  );
  const clearTabLimitError = useCallback(() => clearKind("tab-limit"), [clearKind]);

  // Only a switch clears: a part that files a notice as it mounts runs its
  // effect before this one, and a first mount has nothing to clear.
  const clearedFor = useRef(workspaceId);
  useEffect(() => {
    if (clearedFor.current === workspaceId) return;
    clearedFor.current = workspaceId;
    setShellErrors([]);
    shownOutsideCopies.current = new Map();
    shownKeptCopies.current = new Set();
    shownKeptCopiesMore.current = false;
    shownCaptureRecoveries.current = new Set();
    shownMergeRemovals.current = new Set();
    shownCaptureHolds.current = new Set();
    filedShareCapture.current = null;
  }, [workspaceId]);

  const reportSharedViewRefusal = useCallback(
    (error: unknown) => {
      if (!retrySharedView || refusalCode(error) !== "share-collision-record") return false;
      const { words } = readError(error);
      push(
        {
          message: words ?? UNKNOWN_ERROR_WORDS,
          retry: retrySharedView,
          noDismiss: true,
          kind: "share-collision-record",
          identity: "share-collision-record",
        },
        "reader",
      );
      return true;
    },
    [push, retrySharedView],
  );

  const reportShellError = useCallback(
    (
      fallback: string,
      error: unknown,
      retry: (() => void) | null = null,
      kind?: ShellErrorKind,
      identity?: string,
      quiet = false,
      onDismiss?: () => void,
    ) => {
      // The window's stop message already says why. Main marks the failed
      // read before the window learns of the stop.
      if (isStoppedWorkspaceRead(error) || reportSharedViewRefusal(error)) return;
      if (isJoinedByAnotherAccount(error) && reportOtherAccount()) return;
      const { cause, title, words, canRetry, details: explanation } = readError(error);
      const sharedFileRefusal = refusalCode(error) === "share-collision-record";
      const partial = error instanceof CreationPartialError ? error.partial : undefined;
      const details: ReadonlyArray<ErrorDetailField> = partial
        ? [
            ...partial.created.map((path): ErrorDetailField => ["Created", path, path.length]),
            ["Stage", partial.failedStage],
            ["Record ID", partial.retry.recordId],
            ["Reason", partial.reason, partial.reason.length],
            ["Next", partial.retry.instruction, partial.retry.instruction.length],
          ]
        : error instanceof TextNotSavedError
          ? [["You typed", error.typed, error.typed.length]]
          : [
              ...(explanation ? [["Reason", explanation] as const] : []),
              ...(cause && !sharedFileRefusal ? [["Cause", cause] as const] : []),
            ];
      // The request that ran a Collection's move reports its stop with the toast. One that only waited for it files a row.
      push(
        {
          ...(title ? { title } : {}),
          message:
            (sharedFileRefusal || title) && words
              ? words
              : partial
                ? creationPartialNotice(partial)
                : withErrorWords(fallback, error),
          ...(partial
            ? {
                identity: partial.retry.recordId
                  ? `record:${partial.retry.recordId}`
                  : `form:${partial.created[0]!.split("/").slice(0, -1).join("/")}`,
              }
            : identity !== undefined
              ? { identity }
              : {}),
          ...(details.length ? { details } : {}),
          retry:
            canRetry === false ||
            isStoppedWorkspaceCall(error) ||
            LASTING_COLLECTIONS_REFUSALS.includes(readCollectionsRefusal(error)?.kind ?? "changed")
              ? null
              : retry,
          ...(isPrivacyDenied(error)
            ? { action: privacySettingsAction }
            : KEEPABLE_COLLECTIONS_REFUSALS.includes(
                  readCollectionsRefusal(error)?.kind ?? "changed",
                )
              ? {
                  action: {
                    label: USE_THIS_COMPUTER,
                    run: () => keepCollectionsHere(retry),
                    ends: true,
                  },
                }
              : {}),
          ...(kind ? { kind } : {}),
          ...(onDismiss ? { onDismiss } : {}),
        },
        quiet || waitedForCollectionMove(error) ? "quiet" : false,
      );
    },
    [push, privacySettingsAction, keepCollectionsHere, reportSharedViewRefusal, reportOtherAccount],
  );
  // The error hook the shell hands its parts (ReportButtonError): no kind, and
  // an identity when the part names what failed.
  const reportButtonError = useCallback(
    (fallback: string, error: unknown, retry: (() => void) | null, identity?: string) =>
      reportShellError(fallback, error, retry, undefined, identity),
    [reportShellError],
  );
  // A failure already worded for the person. Report facts, such as a raw
  // cause, go into Copy details only; so does `cause`, the error that caused
  // the words. Text that arrives raw is read into words the same way. A kind
  // makes a newer message replace the row of an older one, such as one
  // import's result replacing the last; an identity does the same for one
  // thing, such as one folder. `repeat` keeps an unchanged message's row
  // and toast state. A changed message, or a missing row, toasts again.
  // `quiet` files the row without a new toast, for a failure the person was
  // already told about; a toast still open stays open.
  const reportShellFailure = useCallback(
    (failure: {
      title?: string;
      tone?: ShellError["tone"];
      repeat?: boolean;
      quiet?: boolean;
      message: string;
      cause?: unknown;
      command?: string;
      details?: ReadonlyArray<ErrorDetailField>;
      paths?: readonly string[];
      rows?: readonly string[];
      lead?: string;
      retry?: ShellError["retry"];
      retryStays?: true;
      onDismiss?: () => void;
      action?: ShellError["action"];
      target?: NoticeTarget;
      noDismiss?: boolean;
      kind?: ShellErrorKind;
      identity?: string;
    }) => {
      if (isStoppedWorkspaceRead(failure.cause) || isStoppedWorkspaceRead(failure.message)) return;
      if (reportSharedViewRefusal(failure.cause) || reportSharedViewRefusal(failure.message))
        return;
      if (
        (isJoinedByAnotherAccount(failure.cause) || isJoinedByAnotherAccount(failure.message)) &&
        reportOtherAccount()
      )
        return;
      const refusal = [failure.cause, failure.message].find(
        (error) => refusalCode(error) === "share-collision-record",
      );
      const shown = readError(refusal ?? failure.message);
      const cause =
        refusal !== undefined
          ? null
          : failure.cause === undefined
            ? shown.cause
            : readError(failure.cause).cause;
      const title =
        failure.title ??
        (isLiveEditingRefusal(failure.cause) ? readError(failure.cause).title : undefined);
      const action =
        failure.action ??
        (isPrivacyDenied(failure.message) || isPrivacyDenied(failure.cause)
          ? privacySettingsAction
          : undefined);
      const details: ReadonlyArray<ErrorDetailField> = [
        ...(failure.details ?? []),
        ...(cause ? [["Cause", cause] as const] : []),
      ];
      push(
        {
          ...(title ? { title } : {}),
          ...(failure.tone ? { tone: failure.tone } : {}),
          message: shown.words ?? UNKNOWN_ERROR_WORDS,
          retry:
            isStoppedWorkspaceCall(failure.cause) || isStoppedWorkspaceCall(failure.message)
              ? null
              : (failure.retry ?? null),
          ...(failure.retryStays ? { retryStays: true } : {}),
          ...(failure.command ? { command: failure.command } : {}),
          ...(failure.paths?.length ? { paths: failure.paths } : {}),
          ...(failure.rows?.length ? { rows: failure.rows } : {}),
          ...(failure.lead ? { lead: failure.lead } : {}),
          ...(details.length ? { details } : {}),
          ...(failure.onDismiss ? { onDismiss: failure.onDismiss } : {}),
          ...(action ? { action } : {}),
          ...(failure.target ? { target: failure.target } : {}),
          ...(failure.noDismiss ? { noDismiss: true } : {}),
          ...(failure.kind ? { kind: failure.kind } : {}),
          ...(failure.identity !== undefined ? { identity: failure.identity } : {}),
        },
        failure.quiet ? "quiet" : failure.repeat ? "repeat" : false,
      );
    },
    [push, privacySettingsAction, reportSharedViewRefusal, reportOtherAccount],
  );
  // A folder Open folder could not open. The reason leads, with no title
  // before it, and the folder goes in the report. Choose another folder
  // opens the picker again for every reason, so there is no Try again. A
  // macOS privacy refusal leads with its settings.
  const reportOpenFolderFailure = useCallback(
    (error: unknown, folder: string | null, chooseAgain: () => void) => {
      const { words, cause } = readError(error);
      const choose = { label: "Choose another folder", run: chooseAgain, ends: true };
      const details: ErrorDetailField[] = [
        ...(folder ? [["Chosen folder", folder, folder.length] as const] : []),
        ...(cause ? [["Cause", cause] as const] : []),
      ];
      push({
        message: words ?? "dohc could not open that folder.",
        ...(details.length ? { details } : {}),
        retry: null,
        action: isPrivacyDenied(error)
          ? { ...privacySettingsAction, additional: [choose] }
          : choose,
        identity: "open-folder",
      });
    },
    [push, privacySettingsAction],
  );
  // Content search lives in the shell so its results survive panel switches.
  // Invocation failures use the shell's persistent error and retry contract;
  // they must not look like a successful search with no matches.
  const reportSearchError = useCallback(
    (error: unknown, retry: () => void) =>
      reportShellError("dohc could not search this workspace.", error, retry, "workspace-search"),
    [reportShellError],
  );
  const clearSearchError = useCallback(() => clearKind("workspace-search"), [clearKind]);
  // One sync failure at a time: a new report replaces the last one. A toast
  // interrupts; otherwise the row keeps whatever toast its predecessor had.
  const reportSyncFailure = useCallback(
    (
      notice: { title?: string; message: string; detail: string; toast: boolean },
      retry: () => void,
    ) =>
      push(
        {
          ...(notice.title ? { title: notice.title } : {}),
          message: notice.message,
          details: [["Detail", notice.detail]],
          retry,
          kind: "cloud-sync",
        },
        notice.toast ? false : "quiet",
      ),
    [push],
  );
  const clearSyncFailure = useCallback(() => clearKind("cloud-sync"), [clearKind]);
  const reportAppNotice = useCallback(
    (notice: {
      identity: string;
      title: string;
      message: string;
      detail?: string;
      retry: () => void;
    }) =>
      push(
        {
          title: notice.title,
          message: notice.message,
          ...(notice.detail ? { details: [["Detail", notice.detail]] as const } : {}),
          retry: notice.retry,
          identity: notice.identity,
        },
        "keep",
      ),
    [push],
  );
  // One row while Collection updates wait for an unfinished pull. A newer
  // report replaces it, keeping its toast unless the report toasts. The wait
  // itself is a warning; a reopen that failed is a failure.
  const reportCollectionsWaiting = useCallback(
    (
      notice: { title: string; message: string; toast: boolean; failed: boolean },
      retry: () => void | false,
      action: NonNullable<ShellError["action"]>,
    ) => {
      if (notice.failed) {
        clearIdentity("collections-waiting-retry");
        clearIdentity("collections-waiting-pause");
      }
      push(
        {
          ...(notice.failed ? {} : { tone: "warning" as const }),
          title: notice.title,
          message: notice.message,
          retry,
          ...(action.busy === undefined ? {} : { retryBusy: true }),
          action,
          target: { to: "sync-settings" },
          kind: "collections-waiting",
        },
        notice.toast ? false : "quiet",
      );
    },
    [clearIdentity, push],
  );
  const clearCollectionsWaiting = useCallback(
    (paused: boolean) => {
      clearKind("collections-waiting");
      clearIdentity("collections-waiting-retry");
      if (paused) clearIdentity("collections-waiting-pause");
    },
    [clearKind, clearIdentity],
  );
  const showSyncRefusals = useCallback(
    (
      notices: readonly import("../../ipc/bridgeContract").NoticeRow[],
      retry: () => void,
      openFile?: (path: string) => void,
      openHistory?: () => void,
      read?: (id: string) => void,
    ) => {
      setShellErrors((current) => [
        ...current.filter((error) => error.kind !== "sync-refusal"),
        ...notices.map((notice) => {
          const prior = current.find((error) => error.id === notice.noticeId);
          const markdownHeld = notice.kind === "markdown-write-held";
          const reason = notice.detail?.split("\n")[0];
          const bindingChanged = reason === SETTLEMENT_BINDING_CHANGED;
          // Sync has moved past these refusals, so there is nothing to try again.
          const attributionRefused = reason === SETTLEMENT_ATTRIBUTION_REFUSED;
          // A set-aside chat message is not a save to review: it toasts once, in the window open when it happened.
          const chatRefused = reason === SHARE_CHAT_REFUSED;
          const path = notice.target?.path;
          // Taking a step reads the row, so its toast closes and doesn't come back at the next start.
          const step = (label: string, run: () => void) => ({
            action: {
              label,
              reads: true,
              run: () => {
                run();
                read?.(notice.noticeId);
              },
            },
          });
          return {
            id: notice.noticeId,
            kind: "sync-refusal" as const,
            message: notice.body.slice(0, SHELL_ERROR_MAX_CHARS),
            title: notice.title,
            // The whole path: a title names only the file, and two folders can hold one name.
            details: [
              ...(path ? [["File", path, path.length] as const] : []),
              ["Detail", notice.detail ?? notice.body],
            ] as const,
            atMs: notice.createdAtMs,
            seen:
              prior?.seen === true ||
              notice.readAtMs !== null ||
              (chatRefused && notice.createdAtMs < performance.timeOrigin),
            // The list holds a read until main answers and lets go of one main refused.
            read: notice.readAtMs !== null,
            retry:
              bindingChanged || attributionRefused || markdownHeld || chatRefused ? null : retry,
            // A hold is on purpose: nothing failed.
            ...(attributionRefused || markdownHeld ? { tone: "warning" as const } : {}),
            ...(bindingChanged && path && openFile ? step("Open", () => openFile(path)) : {}),
            ...(markdownHeld && path && openFile ? step("Open note", () => openFile(path)) : {}),
            ...(attributionRefused && openHistory ? step("Open History", openHistory) : {}),
            ...(attributionRefused
              ? { target: { to: "history" } as const }
              : path
                ? { target: { to: "file", path } as const }
                : {}),
          };
        }),
      ]);
    },
    [],
  );
  // A drive limit: one row that a remount files again without a toast.
  const reportDriveLimit = useCallback(
    (notice: { message: string; toast: boolean }) =>
      push(
        {
          message: notice.message,
          details: [["Detail", "no-atomic-placement"]],
          retry: null,
          kind: "drive-no-atomic-placement",
        },
        !notice.toast,
      ),
    [push],
  );
  // A workspace on a network share: one warning row. Nothing failed, so it
  // offers no Try again.
  const reportNetworkShare = useCallback(
    (notice: { title: string; message: string; toast: boolean }) =>
      push(
        {
          tone: "warning",
          title: notice.title,
          message: notice.message,
          details: [["Detail", "network-share"]],
          retry: null,
          kind: "network-share",
        },
        !notice.toast,
      ),
    [push],
  );
  const reportCloudSyncFolder = useCallback(
    (notice: { title: string; message: string; service: string | null; toast: boolean }) =>
      push(
        {
          tone: "warning",
          title: notice.title,
          message: notice.message,
          details: [
            ["Detail", "cloud-sync-folder"],
            ...(notice.service ? ([["Service", notice.service]] as const) : []),
          ],
          retry: null,
          kind: "cloud-sync-folder",
        },
        !notice.toast,
      ),
    [push],
  );
  const reportRecoveryUnavailable = useCallback(
    (unavailable: boolean, retry: () => void, openFolder: () => void) => {
      if (!unavailable) {
        clearKind("file-recovery-unavailable");
        return;
      }
      push({
        message:
          "dohc could not read the recovery folder, so file recovery is waiting. Check folder permissions.",
        details: [["Folder", ".dohc/engine/displaced"]],
        retry,
        action: { label: "Show recovery folder", run: openFolder },
        kind: "file-recovery-unavailable",
      });
    },
    [clearKind, push],
  );
  // Protected files such as `.env` wait on the workspace secret key. `reason`
  // is the engine's code for why; null clears the row once the key works.
  const reportSecretKeyUnavailable = useCallback(
    (reason: string | null, retry: () => void) => {
      if (reason === null) {
        clearKind("secret-key-unavailable");
        return;
      }
      push(
        {
          title: "History could not save protected files",
          message: `${secretKeyWords(reason)} Until then, History saves no changes to protected files. Once the key works, it saves only the text they have then.`,
          details: [
            ["File", SECRET_KEY_FILE],
            ["Reason", reason],
          ],
          retry,
          noDismiss: true,
          kind: "secret-key-unavailable",
        },
        "repeat",
      );
    },
    [clearKind, push],
  );
  const reportProtectedFiles = useCallback(
    (state: "locked" | "need-passphrase" | null, openSyncSettings: () => void) => {
      if (state === null) {
        clearKind("protected-files");
        return;
      }
      push(
        {
          tone: "warning",
          ...(state === "locked"
            ? {
                title: "Protected files are locked on this computer",
                message:
                  "Files such as .env from your other computers wait until you unlock them with the workspace passphrase. Everything else keeps syncing.",
              }
            : {
                title: "Your other computers can't open protected files yet",
                message:
                  "Files such as .env sync encrypted with a key only this computer has. Protect them with a passphrase so your other computers can unlock them.",
              }),
          retry: null,
          action: { label: "Sync settings", run: openSyncSettings },
          target: { to: "sync-settings" },
          kind: "protected-files",
        },
        "repeat",
      );
    },
    [clearKind, push],
  );
  // History stopped recording for this workspace. Its identity names the
  // workspace, so a later report replaces the row and a healthy status
  // clears it; null clears it. `reasons` are extra Copy details lines,
  // such as the path a failure names. A report repeated unchanged keeps its
  // toast closed unless `toast` asks for it again. `stillPaused` reports a
  // Try again that failed: "catching-up" while History still takes in
  // files, or `paths`, the pages whose live editing stopped, empty when
  // something else keeps History paused.
  const showHistoryPaused = useCallback(
    (
      notice: {
        retry: () => void | false;
        openHistory: () => void;
        toast?: boolean;
        stillPaused?: "catching-up" | { paths: readonly string[] };
        cause?: string;
        reasons?: ReadonlyArray<ErrorDetailField>;
      } | null,
    ) => {
      const identity = `history-capture:${workspaceId}`;
      if (notice === null) {
        clearIdentity(identity);
        return;
      }
      const details: ErrorDetailField[] = [
        ...(notice.reasons ?? []),
        ...(notice.cause ? [["Cause", notice.cause] as const] : []),
      ];
      const paused = notice.stillPaused;
      const stopped = paused === undefined || paused === "catching-up" ? [] : paused.paths;
      push(
        {
          id: "history-capture-failed",
          identity,
          title: "History paused",
          message:
            paused === undefined
              ? "Your files still save normally. Open files may not show changes made outside dohc until History records again."
              : paused === "catching-up"
                ? "History is still catching up. Try again in a few minutes."
                : stopped.length === 0
                  ? "History is still paused. Restart dohc to try again."
                  : stopped.length === 1
                    ? `Live editing stopped on "${stopped[0]}". Close every tab showing it, then reopen it.`
                    : `History is still paused because live editing stopped on ${stopped.length} pages. Restart dohc to try again.`,
          ...(details.length ? { details } : {}),
          retry: notice.retry,
          action: { label: "Open History", run: notice.openHistory, reads: true },
          target: { to: "history" },
        },
        notice.toast ? false : "repeat",
      );
    },
    [clearIdentity, push, workspaceId],
  );
  // An import that skipped sources: a title, then a line for each one. dohc
  // wrote every line, so the lines are shown as they are.
  const reportImportSkips = useCallback(
    (notice: {
      title: string;
      lines: readonly string[];
      lastLine?: string;
      details: ReadonlyArray<ErrorDetailField>;
    }) => {
      push({
        title: notice.title,
        message: notice.lines.join("\n"),
        ...(notice.lastLine ? { lastLine: notice.lastLine } : {}),
        details: notice.details,
        retry: null,
        kind: "import-files",
      });
    },
    [push],
  );
  const reportKeptFiles = useCallback(
    (
      notice: { paths: readonly (readonly [string, string])[]; toast: boolean },
      openFolder: () => void,
    ) => {
      if (!notice.paths.length) {
        clearKind("kept-files");
        return;
      }
      push(
        {
          message:
            "dohc kept recovery copies of files. Review the copies in .dohc/engine/displaced inside your workspace folder.",
          details: notice.paths.map(([original, copy]) => [original || "Copy", copy] as const),
          retry: null,
          action: { label: "Show recovery folder", run: openFolder },
          kind: "kept-files",
        },
        !notice.toast,
      );
    },
    [clearKind, push],
  );
  // Old file copies on a drive that cannot tell dohc whether a program
  // still uses them: one warning per workspace, updated where it stands.
  // `toast` files it with a toast, once each time the copies pass the size;
  // otherwise it updates the row, or files it quietly. Null clears it.
  const showRetainedCopies = useCallback(
    (
      notice: {
        title: string;
        message: string;
        action: { label: string; run: () => void };
        onDismiss: () => void;
      } | null,
      toast: boolean,
    ) => {
      if (notice === null) {
        clearKind("retained-copies");
        return;
      }
      push(
        {
          tone: "warning",
          title: notice.title,
          message: notice.message,
          retry: null,
          action: notice.action,
          onDismiss: notice.onDismiss,
          kind: "retained-copies",
        },
        toast ? false : "quiet",
      );
    },
    [clearKind, push],
  );
  // The saved tabs an open left out: one warning row, updated where it
  // stands. `toast` files it with a toast; otherwise it updates the row, or
  // files it quietly. Only Restore tabs ends the row that offers it. Null
  // takes back the row and its toast.
  const showSavedTabsNotice = useCallback(
    (notice: SavedTabsNotice | null) => {
      if (notice === null) {
        clearKind("saved-tabs");
        return;
      }
      push(
        {
          tone: "warning",
          title: SAVED_TABS_TITLE,
          message: notice.message,
          retry: null,
          ...(notice.restore
            ? {
                action: { label: "Restore tabs", run: notice.restore, ends: true },
                noDismiss: true,
              }
            : {}),
          kind: "saved-tabs",
        },
        notice.toast ? false : "quiet",
      );
    },
    [clearKind, push],
  );
  // Snapshot lanes share one surface. Keep the lane in the message so the
  // user can tell which value went stale, then show the cause and a retry.
  //
  // The retry matters most on the first load. A sibling that fails while the
  // page succeeds renders the timeline, which hides History's own Try again —
  // so without this the lane had no way back at all, and its value could sit
  // stale until unrelated workspace activity happened to refresh it.
  const reportLaneFailure = useCallback(
    (lane: string, error: unknown, retry: () => void) => {
      if (isStoppedWorkspaceRead(error)) return;
      const { cause } = readError(error);
      push({
        message: withErrorWords(lane, error),
        ...(cause ? { details: [["Cause", cause]] } : {}),
        retry: isStoppedWorkspaceCall(error) ? null : retry,
      });
    },
    [push],
  );

  // One row per settings file: a newer read replaces it, and a read with
  // nothing to report clears it. Try again reads the file again; the action
  // opens it.
  const showSettingsFileNotice = useCallback(
    (
      kind: SettingsFileKind,
      message: string | null,
      steps: { retry: () => void; open: () => void },
    ) => {
      if (message === null) clearKind(kind);
      else {
        push({
          message,
          retry: steps.retry,
          action: { label: "Open settings file", run: steps.open },
          kind,
        });
      }
    },
    [clearKind, push],
  );
  // One row per kind of direct-write answer. Sending the waiting changes
  // answers every row that offered it, so it clears them.
  const showDirectWriteNotice = useCallback(
    (notice: DirectWriteNotice) => {
      const { send } = notice;
      push({
        ...(notice.tone ? { tone: notice.tone } : {}),
        ...(notice.title ? { title: notice.title } : {}),
        message: notice.message,
        retry: notice.retry,
        ...(send
          ? {
              action: {
                label: send.label,
                run: () => {
                  clearKind(
                    "direct-write-stale",
                    "direct-write-refused",
                    "direct-write-unavailable",
                  );
                  send.run();
                },
              },
            }
          : {}),
        kind: notice.kind,
      });
    },
    [clearKind, push],
  );
  const undoEnds = Math.min(...shellErrors.map((error) => error.undoUntil ?? Infinity));
  useEffect(() => {
    if (undoEnds === Infinity) return;
    const timer = setTimeout(
      () => setShellErrors((current) => endUndos(current, undoEnds)),
      undoEnds - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [undoEnds]);
  // A settings file's row stays: the file is still wrong until the person
  // saves it. An Undo's row goes, so it runs once.
  const runShellErrorAction = useCallback((id: string, index = 0) => {
    const target = shellErrorsRef.current.find((error) => error.id === id);
    if (target?.action?.busy !== undefined) return;
    if (target && undoEnded(target)) {
      setShellErrors(endUndos);
      return;
    }
    if (index > 0) {
      target?.action?.additional?.[index - 1]?.run();
      return;
    }
    if (target?.action?.ends)
      setShellErrors((current) => current.filter((error) => error.id !== id));
    else if (target?.action?.reads) {
      setShellErrors((current) =>
        current.map((error) => (error.id === id ? { ...error, seen: true, read: true } : error)),
      );
    }
    target?.action?.run();
  }, []);
  const showSuccessNotice = useCallback(
    (
      message: string,
      undo?: (() => void) | { run: () => void; until: number },
      kind?: ShellErrorKind,
      action?: ShellError["action"],
      target?: NoticeTarget,
      identity?: string,
    ): (() => void) => {
      const timed = typeof undo === "object" ? undo : undefined;
      const runUndo = timed?.run ?? undo;
      const id = push({
        message,
        retry: null,
        tone: "success",
        ...(kind ? { kind } : {}),
        ...(identity ? { identity } : {}),
        ...(target ? { target } : {}),
        ...(action
          ? { action }
          : typeof runUndo === "function"
            ? {
                action: { label: "Undo", run: runUndo, ends: true },
                read: true,
                ...(timed
                  ? {
                      undoUntil: timed.until,
                      lastLine: `You can undo this until ${formatClock(timed.until)}.`,
                    }
                  : {}),
              }
            : {}),
      });
      return () => {
        if (!id) return;
        setShellErrors((current) =>
          current.some((error) => error.id === id)
            ? current.filter((error) => error.id !== id)
            : current,
        );
      };
    },
    [push],
  );
  // One row for where this workspace's schedules run, while that needs the
  // person: a warning while another computer runs them, and an error, with
  // Try again, while none does. A read that says the same keeps its toast's
  // state; null clears the row.
  const showScheduleHostNotice = useCallback(
    (
      notice: {
        message: string;
        failed: boolean;
        cause?: string;
        retry: () => void;
        takeOver: () => void;
      } | null,
    ) => {
      if (notice === null) {
        clearKind("schedule-host");
        return;
      }
      push(
        {
          message: notice.message,
          ...(notice.failed ? {} : { tone: "warning" as const }),
          ...(notice.cause ? { details: [["Cause", notice.cause]] } : {}),
          retry: notice.failed ? notice.retry : null,
          action: { label: "Take over now", run: notice.takeOver, ends: true },
          kind: "schedule-host",
        },
        "repeat",
      );
    },
    [clearKind, push],
  );
  const showWarningNotice = useCallback(
    (
      message: string,
      options?: { change?: true; paths?: readonly string[]; identity?: string },
    ) => {
      push({
        message,
        retry: null,
        tone: "warning",
        ...(options?.paths ? { paths: options.paths } : {}),
        ...(options?.change ? { change: true } : {}),
        ...(options?.identity ? { identity: options.identity } : {}),
      });
    },
    [push],
  );
  const showReportsNotice = useCallback(
    (reports: ReportKinds, openPrivacy: () => void) => {
      push({
        message: reportsNoticeText(reports),
        retry: null,
        tone: "success",
        stays: true,
        kind: "reports",
        reports,
        action: { label: "Privacy settings", run: openPrivacy },
        target: { to: "privacy-settings" },
      });
    },
    [push],
  );
  // One row per kept copy the engine lists. A copy listed for the first time
  // arrives as a toast; several at once arrive as one summary toast instead.
  // A copy no longer listed, because it was saved, loses its row. `more`
  // says the engine kept copies past its list, and holds one row of its own.
  const showKeptCopies = useCallback((copies: readonly KeptCopyNotice[], more: boolean) => {
    const listed = new Set(copies.map((copy) => copy.id));
    const atMs = Date.now();
    const row = (fields: Omit<ShellError, "id" | "atMs">): ShellError => {
      nextId.current += 1;
      return { ...fields, id: `shell-error-${nextId.current}`, atMs };
    };
    for (const id of shownKeptCopies.current) {
      if (!listed.has(id)) shownKeptCopies.current.delete(id);
    }
    const arrived = copies.filter((copy) => !shownKeptCopies.current.has(copy.id));
    for (const copy of arrived) shownKeptCopies.current.add(copy.id);
    const summarized = arrived.length > 1;
    const fresh: ShellError[] = arrived.map((copy) =>
      row({
        message: copy.message,
        retry: null,
        action: { label: "Save copy", run: copy.save },
        keptCopyId: copy.id,
        seen: summarized,
      }),
    );
    if (summarized) {
      fresh.push(
        row({
          message: `dohc kept ${arrived.length} copies of files changed outside dohc.`,
          retry: null,
          kind: "kept-copies-summary",
          seen: false,
        }),
      );
    }
    const addMore = more && !shownKeptCopiesMore.current;
    shownKeptCopiesMore.current = more;
    const moreRow = row({
      message: "dohc kept more copies than Notices can list. Save these copies to see the rest.",
      retry: null,
      kind: "kept-copies-more",
      seen: true,
    });
    setShellErrors((current) => {
      const added = addMore ? [...fresh, moreRow] : fresh;
      const stays = current.filter(
        (error) =>
          (error.keptCopyId === undefined || listed.has(error.keptCopyId)) &&
          (error.kind !== "kept-copies-more" || more) &&
          (error.kind !== "kept-copies-summary" || (copies.length > 0 && !summarized)),
      );
      return added.length === 0 && stays.length === current.length ? current : [...stays, ...added];
    });
  }, []);
  // One row per kept typing the engine lists. One listed for the first time,
  // or raised, arrives as a toast and replaces its row. Otherwise its row
  // stays as it is, or stays dismissed, and one no longer listed goes.
  const showCaptureRecoveries = useCallback((recoveries: readonly CaptureRecoveryNotice[]) => {
    const identityOf = (momentId: string) => `capture-recovery:${momentId}`;
    const listed = new Set(recoveries.map((recovery) => identityOf(recovery.momentId)));
    for (const momentId of shownCaptureRecoveries.current) {
      if (!listed.has(identityOf(momentId))) shownCaptureRecoveries.current.delete(momentId);
    }
    const atMs = Date.now();
    const fresh = recoveries.flatMap((recovery): ShellError[] => {
      if (shownCaptureRecoveries.current.has(recovery.momentId) && !recovery.raise) return [];
      shownCaptureRecoveries.current.add(recovery.momentId);
      nextId.current += 1;
      return [
        {
          id: `shell-error-${nextId.current}`,
          identity: identityOf(recovery.momentId),
          kind: "capture-recovery",
          tone: "warning",
          title: recovery.title,
          message: recovery.message,
          details: [
            ["File", recovery.path, recovery.path.length],
            ["Change id", recovery.momentId],
          ],
          retry: null,
          action: { label: "Open History", run: recovery.open },
          target: { to: "history-change", moment: recovery.momentId, path: recovery.path },
          onDismiss: recovery.dismiss,
          atMs,
          seen: false,
        },
      ];
    });
    const replaced = new Set(fresh.map((error) => error.identity));
    setShellErrors((current) => {
      const stays = current.filter(
        (error) =>
          error.kind !== "capture-recovery" ||
          (listed.has(error.identity ?? "") && !replaced.has(error.identity)),
      );
      return fresh.length === 0 && stays.length === current.length ? current : [...stays, ...fresh];
    });
  }, []);
  // One row per removed text the engine lists. One listed for the first time
  // arrives as a toast; afterwards its row stays as it is, or stays
  // dismissed, and one no longer listed goes. A row opens its History change.
  const showMergeRemovals = useCallback((removals: readonly MergeRemovalNotice[]) => {
    const identityOf = (momentId: string) => `merge-removal:${momentId}`;
    const listed = new Set(removals.map((removal) => identityOf(removal.momentId)));
    for (const momentId of shownMergeRemovals.current) {
      if (!listed.has(identityOf(momentId))) shownMergeRemovals.current.delete(momentId);
    }
    const atMs = Date.now();
    const fresh = removals.flatMap((removal): ShellError[] => {
      if (shownMergeRemovals.current.has(removal.momentId) && !removal.raise) return [];
      shownMergeRemovals.current.add(removal.momentId);
      nextId.current += 1;
      return [
        {
          id: `shell-error-${nextId.current}`,
          identity: identityOf(removal.momentId),
          kind: "merge-removal",
          tone: "warning",
          title: removal.title,
          message: removal.message,
          ...(removal.lastLine ? { lastLine: removal.lastLine } : {}),
          retry: null,
          action: { label: "Copy text", run: removal.copy, reads: true },
          target: { to: "history-change", moment: removal.momentId, path: removal.path },
          onDismiss: removal.dismiss,
          atMs,
          seen: false,
        },
      ];
    });
    const replaced = new Set(fresh.map((error) => error.identity));
    setShellErrors((current) => {
      const stays = current.filter(
        (error) =>
          error.kind !== "merge-removal" ||
          (listed.has(error.identity ?? "") && !replaced.has(error.identity)),
      );
      return fresh.length === 0 && stays.length === current.length ? current : [...stays, ...fresh];
    });
  }, []);
  // Visible sibling copies open directly; native displacements use Save copy.
  const showOutsideCopies = useCallback(
    (copies: readonly (readonly [string, string, string])[], open: (path: string) => void) => {
      const key = `dohc:outside-write-copies:${workspaceId}`;
      let saved: Record<string, { copy: string; dismissed: boolean }> = {};
      let stored = "{}";
      try {
        stored = localStorage.getItem(key) ?? stored;
        const parsed: unknown = JSON.parse(stored);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [path, value] of Object.entries(parsed)) {
            if (
              value &&
              typeof value === "object" &&
              "copy" in value &&
              typeof value.copy === "string" &&
              "dismissed" in value &&
              typeof value.dismissed === "boolean"
            )
              saved[path] = { copy: value.copy, dismissed: value.dismissed };
          }
        }
      } catch {
        /* A denied browser store leaves notices usable in this run. */
      }
      const persist = () => {
        try {
          localStorage.setItem(key, JSON.stringify(saved));
        } catch {
          /* Keep the in-session notice. */
        }
      };
      const latest = new Map(copies.map(([path, copy, id]) => [path, { copy, id }]));
      const present = new Set(copies.map(([, , id]) => id));
      for (const entry of Object.keys(saved)) if (!present.has(entry)) delete saved[entry];
      for (const path of shownOutsideCopies.current.keys())
        if (!latest.has(path)) shownOutsideCopies.current.delete(path);
      const listed = new Set(
        [...latest]
          .filter(([, { id }]) => !saved[id]?.dismissed)
          .map(([path]) => `outside-copy:${path}`),
      );
      // Each status answer repeats the list, so an unchanged one renders and writes nothing.
      const stays = (row: ShellError) =>
        !row.identity?.startsWith("outside-copy:") || listed.has(row.identity);
      if (!shellErrorsRef.current.every(stays)) setShellErrors((current) => current.filter(stays));
      for (const [path, { copy, id }] of latest) {
        const identity = `outside-copy:${path}`;
        const shownKey = id;
        if (shownOutsideCopies.current.get(path) === id) continue;
        shownOutsideCopies.current.set(path, id);
        const previous = saved[shownKey];
        if (previous?.copy === copy && previous.dismissed) continue;
        const seen = previous?.copy === copy;
        saved[shownKey] = { copy, dismissed: false };
        const dismiss = () => {
          // Read current state so an old row cannot dismiss a newer copy.
          try {
            saved = JSON.parse(localStorage.getItem(key) ?? "{}");
          } catch {
            /* Use the current run's state. */
          }
          if (saved[shownKey]?.copy === copy) {
            saved[shownKey]!.dismissed = true;
            persist();
          }
        };
        push(
          {
            identity,
            title: `Kept a copy of ${path}`,
            message: `It changed outside dohc. That change is now in ${copy}.`,
            retry: null,
            tone: "warning",
            onDismiss: dismiss,
            action: {
              label: "Open copy",
              run: () => {
                open(copy);
                dismiss();
              },
              ends: true,
            },
            target: { to: "file", path: copy },
          },
          seen,
        );
      }
      if (JSON.stringify(saved) !== stored) persist();
    },
    [push, workspaceId],
  );
  // A native copy that was saved opens from its new path.
  const showKeptCopySaved = useCallback(
    (message: string, saved: { path: string; open: () => void } | null) => {
      push({
        message,
        retry: null,
        tone: "success",
        ...(saved
          ? {
              action: { label: "Open", run: saved.open, ends: true },
              target: { to: "file", path: saved.path } as const,
            }
          : {}),
      });
    },
    [push],
  );
  // The toast closes; the row in Notices stays.
  const hideShellError = useCallback((id: string) => {
    setShellErrors((current) =>
      current.map((error) => (error.id === id ? { ...error, seen: true } : error)),
    );
  }, []);
  const dismissShellError = useCallback((id: string) => {
    shellErrorsRef.current.find((error) => error.id === id)?.onDismiss?.();
    setShellErrors((current) => current.filter((error) => error.id !== id));
  }, []);
  const showCaptureHolds = useCallback(
    (files: readonly { path: string; message: string; retry: () => void }[]) => {
      const listed = new Set(files.map((file) => file.path));
      for (const path of shownCaptureHolds.current) {
        if (!listed.has(path)) shownCaptureHolds.current.delete(path);
      }
      const arrived = files.filter((file) => !shownCaptureHolds.current.has(file.path));
      for (const file of arrived) shownCaptureHolds.current.add(file.path);
      const fresh = arrived.map((file): ShellError => ({
        id: `shell-error-${++nextId.current}`,
        identity: `capture-held:${file.path}`,
        kind: "capture-held",
        tone: "warning",
        title: "Outside edit not recorded",
        message: file.message,
        details: [["File", file.path, file.path.length]],
        retry: file.retry,
        target: { to: "file", path: file.path },
        atMs: Date.now(),
        seen: false,
      }));
      setShellErrors((current) => {
        const stays = current.filter(
          (row) =>
            row.kind !== "capture-held" || listed.has(row.identity!.slice("capture-held:".length)),
        );
        return fresh.length === 0 && stays.length === current.length
          ? current
          : [...stays, ...fresh];
      });
    },
    [],
  );

  const setShellRetryBusy = useCallback(
    (identity: string, busy: boolean): boolean => {
      if (currentWorkspace.current !== workspaceId) return false;
      const target = shellErrorsRef.current.find((error) => error.identity === identity);
      if (!target || (busy && target.retryBusy)) return false;
      if (!!target.retryBusy === busy) return true;
      const marked = (error: ShellError): ShellError =>
        busy ? { ...error, retryBusy: true, lead: undefined } : { ...error, retryBusy: false };
      shellErrorsRef.current = shellErrorsRef.current.map((error) =>
        error === target ? marked(error) : error,
      );
      setShellErrors((current) =>
        current.map((error) => (error.id === target.id ? marked(error) : error)),
      );
      return true;
    },
    [workspaceId],
  );
  const stalls = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = stalls.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, []);
  const retryShellError = useCallback(
    (id: string) => {
      const target = shellErrorsRef.current.find((error) => error.id === id);
      const identity = target?.retryStays ? target.identity : undefined;
      if (identity !== undefined) {
        if (!setShellRetryBusy(identity, true)) return;
        if (target?.retry?.() === false) {
          setShellRetryBusy(identity, false);
          return;
        }
        clearTimeout(stalls.current.get(identity));
        stalls.current.set(
          identity,
          setTimeout(() => setShellRetryBusy(identity, false), STALL_MS),
        );
        return;
      }
      // A retry that could not run leaves every row where it stands.
      if (target?.retryBusy || target?.retry?.() === false) return;
      // Clearing is what shows the control took: the read is on its way, and
      // a failure that is being retried is no longer the newest thing this
      // surface knows. The retry runs once, outside the updater. Only the row
      // retried goes, so a failure the retry has already reported again stays.
      // A share's collision-record row stays until a refresh completes, and
      // its editing row until editing is on.
      setShellErrors((current) =>
        target?.kind === "sync-refusal" ||
        target?.kind === "capture-held" ||
        target?.kind === "outside-copy-read" ||
        target?.kind === "protected-copy-read" ||
        target?.kind === "share-collision-record" ||
        target?.kind === "share-editing-not-ready"
          ? current
          : current.filter((error) => error !== target),
      );
    },
    [setShellRetryBusy],
  );

  const noticeOwner = useNoticeOwner(workspaceId, {
    report: (words, cause, retry, identity, quiet, onDismiss) =>
      reportShellError(words, cause, retry, undefined, identity, quiet, onDismiss),
    clear: clearIdentity,
  });

  return {
    shellErrors,
    clearKind,
    clearIdentity,
    noticeOwner,
    reportOtherAccount,
    reportShellError,
    reportButtonError,
    reportShellFailure,
    reportOpenFolderFailure,
    reportShareCapture,
    reportLaneFailure,
    reportSearchError,
    clearSearchError,
    reportSyncFailure,
    showSyncRefusals,
    clearSyncFailure,
    reportAppNotice,
    reportCollectionsWaiting,
    clearCollectionsWaiting,
    reportDriveLimit,
    reportNetworkShare,
    reportCloudSyncFolder,
    reportKeptFiles,
    reportImportSkips,
    showRetainedCopies,
    showSavedTabsNotice,
    reportRecoveryUnavailable,
    reportSecretKeyUnavailable,
    reportProtectedFiles,
    showHistoryPaused,
    showTabLimitError,
    clearTabLimitError,
    showSettingsFileNotice,
    showDirectWriteNotice,
    showSuccessNotice,
    showWarningNotice,
    showScheduleHostNotice,
    showReportsNotice,
    showKeptCopies,
    showKeptCopySaved,
    showOutsideCopies,
    showCaptureRecoveries,
    showMergeRemovals,
    showCaptureHolds,
    hideShellError,
    dismissShellError,
    retryShellError,
    setShellRetryBusy,
    runShellErrorAction,
    privacySettingsAction,
    keepCollectionsHere,
  };
}
