import { Clock, CloudCheck, CloudOff, TriangleAlert } from "lucide-react";
import { historyHeldWords } from "@dohc/interface-words/notices";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { queueHoldsNote } from "../fileViewHost";
import { unwrittenKeptEdits } from "../shell/liveTryAgain";
import { formatChatTime } from "../time";
import { usePendingPhase } from "../ui/useShownAfter";

// A pass in flight is syncing, never saving: the files are already on disk.
const SYNC_LABEL: Record<SyncStatusResult["state"], string> = {
  synced: "Saved on this computer",
  syncing: "Syncing…",
  "local-changes": "Changes waiting to sync",
  conflict: "Conflict",
  "sync-failed": "Sync failed",
  "not-connected": "Connect server to sync",
  "account-unconfirmed": "Could not confirm account",
  "sign-in-expired": "Sign in again to sync",
  // The update the title bar names replaces it.
  "update-required": "Sync stopped",
};

// The tooltip and accessible name, where the words beside the dot can't say
// enough.
const SYNC_DESCRIPTION: Partial<Record<SyncStatusResult["state"], string>> = {
  "not-connected": "Not syncing. Connect your server to sync this workspace.",
  "account-unconfirmed": "Not syncing. dohc could not confirm this workspace's account.",
  "sign-in-expired": "Not syncing. Your sign-in expired.",
};

type DotKind = "synced" | "saved" | "ring" | "waiting" | "stalled" | "off" | "attention";

const SYNC_DOT: Record<SyncStatusResult["state"], DotKind> = {
  synced: "saved",
  syncing: "ring",
  "local-changes": "ring",
  conflict: "attention",
  "sync-failed": "attention",
  // Disconnecting is a choice, not a fault, and it won't change by itself.
  "not-connected": "off",
  "account-unconfirmed": "attention",
  "sign-in-expired": "attention",
  "update-required": "attention",
};

function Dot(props: { kind: DotKind }) {
  switch (props.kind) {
    // A server status light: a green cloud once a server has the work, a grey
    // dot when only this computer does, an orange ring while a sync is under
    // way. A contrast theme repaints backgrounds as the panel, so the filled
    // dot takes a system color there.
    case "synced":
      return (
        <CloudCheck aria-hidden data-dot="synced" size={12} className="shrink-0 text-success" />
      );
    case "saved":
      return (
        <span
          aria-hidden
          data-dot="saved"
          className="size-1.5 shrink-0 rounded-full bg-subtle forced-colors:bg-[GrayText] forced-colors:forced-color-adjust-none"
        />
      );
    case "ring":
      return (
        <span
          aria-hidden
          data-dot="ring"
          className="size-2 shrink-0 rounded-full border-[1.5px] border-warning"
        />
      );
    case "waiting":
      return (
        <span
          aria-hidden
          data-dot="waiting"
          className="size-2 shrink-0 rounded-full border-[1.5px] border-dashed border-subtle"
        />
      );
    case "stalled":
      return <Clock aria-hidden data-dot="stalled" size={12} className="shrink-0 text-subtle" />;
    case "off":
      return <CloudOff aria-hidden data-dot="off" size={12} className="shrink-0 text-subtle" />;
    case "attention":
      return (
        <TriangleAlert
          aria-hidden
          data-dot="attention"
          size={12}
          className="shrink-0 text-danger"
        />
      );
  }
}

// Sync stopped until one side updates, so the title bar names that side.
export const UPDATE_REQUIRED_LABEL: Record<
  NonNullable<SyncStatusResult["updateRequired"]>,
  string
> = {
  app: "Update dohc to sync",
  server: "Server needs an update",
};

// Owner live delivery is its own fact, beside the local save state and never
// folded into it: a saved file says nothing about whether live editing is
// running, so "active" here never reads as synced or up to date.
function liveDeliveryLabel(
  delivery: NonNullable<SyncStatusResult["ownerLiveDelivery"]>,
  reason: SyncStatusResult["ownerLiveDeliveryReason"],
): string {
  if (delivery === "preparing") return "Starting live editing";
  if (delivery === "active") return "Live editing active";
  if (reason === "live-history-held") return historyHeldWords.row;
  // A named reason is a state that stays until someone acts on it; an
  // unnamed one is a connection dohc is still dialling.
  if (
    reason === "session-host-refused" ||
    reason === "session-host-diverged" ||
    reason === "note-format-old" ||
    reason === "live-edit-unadmitted"
  )
    return "Live editing stopped";
  if (
    reason === "live-document-without-lineage" ||
    reason === "live-seed-fidelity-refused" ||
    reason === "live-history-over-budget" ||
    reason === "live-start-failing"
  )
    return "Live editing cannot start";
  if (reason === "conflict-parent-withheld") return "Live editing cannot resume";
  if (reason === "live-hosting-unavailable") return "Live editing unavailable";
  return reason && reason !== "server-unreachable"
    ? "Live editing paused"
    : "Live editing retrying";
}

// The sync state names the server as the problem. No server connection, an
// account dohc can't confirm, or an expired sign-in is not the server's
// fault, so none of them does.
export function syncNamesServer(syncStatus: SyncStatusResult | null | undefined): boolean {
  return (
    syncStatus?.state === "sync-failed" && syncStatus.syncFailure?.cause === "server-unreachable"
  );
}

// The server said it is busy, and dohc syncs again by itself, so the title
// bar shows a ring rather than a failure that needs the person.
function syncWaitsOnBusyServer(syncStatus: SyncStatusResult | null | undefined): boolean {
  return syncStatus?.state === "sync-failed" && syncStatus.syncFailure?.cause === "server-busy";
}
const SERVER_BUSY_LABEL = "Server busy";
// A joined workspace that another account on this computer can't sync. The
// toast and Notices row name the account and offer Switch account.
const OTHER_ACCOUNT_LABEL = "Another account signed in";
const OTHER_ACCOUNT_DESCRIPTION =
  "Not syncing. This computer is signed in to another account than the one the owner invited.";
const SERVER_BUSY_DESCRIPTION = "Server busy. dohc keeps trying to sync.";
// An ended membership or share no longer syncs. Its band says why and what
// is left, so the mark carries no words beside it.
const ENDED_LABEL = "Not syncing";
const ENDED_DESCRIPTION = "Not syncing. This copy stays on this computer.";
const NOT_RUNNING_LABEL = "Sync not running";
const NOT_RUNNING_DESCRIPTION =
  "Not syncing. Sync needs this workspace's History, which could not start. Restart dohc to try again.";
// The workspace's cover says what happened and how to get the folder back.
const FOLDER_MISSING_LABEL = "Folder missing";
const FOLDER_MISSING_DESCRIPTION = "Not saving. dohc cannot find this workspace's folder.";
const CHECKING_LABEL = "Checking sync status…";
const UNAVAILABLE_LABEL = "Sync status unavailable";
const UNAVAILABLE_DESCRIPTION = "Sync status unavailable. dohc shows it once this workspace opens.";

// The title bar says "Server unreachable". Features that need the server
// then add no indicator, toast or row of their own, since the server's
// report covers them. A failed save or a required update takes the title
// bar's words, and then they show again.
export function titleBarNamesServer(
  syncStatus: SyncStatusResult | null | undefined,
  failedSaves: number,
): boolean {
  return (
    syncNamesServer(syncStatus) &&
    !syncStatus?.updateRequired &&
    saveFailedLabel(syncStatus ?? null, failedSaves) === null
  );
}

// A failed save needs attention even during a server outage.
function saveFailedLabel(syncStatus: SyncStatusResult | null, failedSaves: number): string | null {
  if (failedSaves === 0 || syncStatus?.updateRequired) return null;
  if (syncStatus?.state === "conflict") return null;
  return `Could not save ${failedSaves} ${failedSaves === 1 ? "file" : "files"}`;
}

type ListDelivery = "attention" | "waiting" | "pending" | null;
type Delivery = {
  label: string;
  detail?: string;
  dot: DotKind;
  action?: () => void;
};

// A file sync pass does not settle the list queue or a live page. Use
// coarse states here. Individual edits and paths stay in their editors.
function outstanding(
  status: SyncStatusResult | null,
  list: ListDelivery,
  notices?: () => void,
  reviewList?: () => void,
): Delivery | undefined {
  if (list === "attention")
    return { label: "Check list changes", dot: "attention", action: reviewList };
  if (!status) return;
  if (
    status.heldFiles?.length ||
    status.ownerAdmissionPending?.length ||
    status.sharingDeclined?.length ||
    status.fileObservationFailure ||
    status.historyCaptureFailed
  )
    return { label: "Check file changes", dot: "attention", action: notices };
  if (
    status.ownerLiveQuarantines?.some((row) => queueHoldsNote(row) || unwrittenKeptEdits(row)) ||
    status.ownerLiveStopFailures?.length ||
    status.ownerLivePausedPaths?.length ||
    status.hasOwnerLiveRefusals
  )
    return { label: "Check page changes", dot: "attention", action: notices };
  if (status.collectionsWaitingForSync)
    return {
      label: "List updates waiting",
      dot: status.collectionsWaitingForSync === "reopen" ? "attention" : "waiting",
      action: notices,
    };
  if (list === "waiting")
    return { label: "List changes waiting", dot: "waiting", action: reviewList };
  if (status.notSentWhileOpen?.length || status.pendingShareWhileOpen?.length)
    return { label: "Pages waiting", detail: "Leave the open pages to sync them.", dot: "waiting" };
  if (status.ownerPendingShare?.length)
    return {
      label: "Page changes waiting",
      detail: "Page changes are waiting to reach the server.",
      dot: "waiting",
    };
  if (list === "pending") return { label: "Saving list changes…", dot: "ring" };
  // A server without live hosting still syncs files. Its separate live
  // editing indicator explains that capability even when no edit waits.
  if (
    status.ownerLiveDelivery === "retrying" &&
    status.ownerLiveDeliveryReason !== "live-hosting-unavailable"
  )
    return { label: "Waiting for live editing", dot: "ring" };
}

// The workspace's save and sync state. An editor's own edits in flight show
// on its tab, not here: this is a live region, and typing must not make it
// speak.
export function WorkspaceSyncStatus({
  syncStatus,
  failedSaves,
  otherAccount = false,
  ended = false,
  onOpenConflicts,
  onOpenSyncSettings,
  onConnectServer,
  onSignInAgain,
  onOpenNotices,
  onRetrySync,
  onCheckStatus,
  listDelivery = null,
  onReviewList,
  onOpenPage,
}: {
  syncStatus: SyncStatusResult | null;
  failedSaves: number;
  // A joined workspace whose account is not the one signed in: nothing syncs,
  // whatever the last state main reported.
  otherAccount?: boolean;
  // A membership or share that ended: nothing syncs, whatever the last state
  // main reported.
  ended?: boolean;
  onOpenConflicts?: () => void;
  onOpenSyncSettings?: () => void;
  onConnectServer?: () => void;
  onSignInAgain?: () => void;
  onOpenNotices?: () => void;
  onRetrySync?: () => void;
  onCheckStatus?: () => void;
  listDelivery?: ListDelivery;
  onReviewList?: () => void;
  onOpenPage?: (path: string) => void;
}) {
  const state = syncStatus?.state;
  const saveFailed = saveFailedLabel(syncStatus, failedSaves);
  const checking =
    !syncStatus && !ended && !otherAccount && !saveFailed && !onCheckStatus && !listDelivery;
  const phase = usePendingPhase(checking);
  const notRunning = state === "synced" && syncStatus?.syncNotRunning === true;
  const folderMissing = syncStatus?.workspaceFolderMissing === true;
  const last = syncStatus?.lastSyncedAtMs;
  function delivery(): Delivery {
    if (folderMissing)
      return { label: FOLDER_MISSING_LABEL, detail: FOLDER_MISSING_DESCRIPTION, dot: "attention" };
    if (ended) return { label: ENDED_LABEL, detail: ENDED_DESCRIPTION, dot: "off" };
    if (otherAccount)
      return { label: OTHER_ACCOUNT_LABEL, detail: OTHER_ACCOUNT_DESCRIPTION, dot: "attention" };
    if (saveFailed) return { label: saveFailed, dot: "attention", action: onOpenNotices };
    if (syncStatus?.updateRequired)
      return {
        label: UPDATE_REQUIRED_LABEL[syncStatus.updateRequired],
        dot: "attention",
        action: onOpenSyncSettings,
      };
    if (onCheckStatus)
      return {
        label: "Check sync status",
        detail: "Sync status unavailable. Check again.",
        dot: "stalled",
        action: onCheckStatus,
      };
    if (notRunning)
      return {
        label: NOT_RUNNING_LABEL,
        detail: NOT_RUNNING_DESCRIPTION,
        dot: "attention",
        action: onOpenNotices,
      };
    if (state === "synced" && syncStatus?.syncPause && !syncStatus.collectionsWaitingForSync)
      return { label: "Sync paused", dot: "off", action: onOpenSyncSettings };
    const paused = syncStatus?.ownerLivePauses?.[0];
    if (paused && state === "synced")
      return {
        label: "Page sharing paused",
        dot: "attention",
        action: onOpenPage && (() => onOpenPage(paused.path)),
      };
    if (!state || state === "synced" || state === "local-changes") {
      const pending = outstanding(syncStatus, listDelivery, onOpenNotices, onReviewList);
      if (pending) return pending;
    }
    if (!state)
      return phase === "stalled"
        ? { label: UNAVAILABLE_LABEL, detail: UNAVAILABLE_DESCRIPTION, dot: "stalled" }
        : { label: CHECKING_LABEL, dot: "waiting" };
    if (state === "conflict") {
      const count = syncStatus?.conflictCount ?? 0;
      return {
        label: count ? `Conflict (${count})` : "Conflict",
        dot: "attention",
        action: onOpenConflicts,
      };
    }
    if (state === "sync-failed") {
      if (syncWaitsOnBusyServer(syncStatus))
        return { label: SERVER_BUSY_LABEL, detail: SERVER_BUSY_DESCRIPTION, dot: "ring" };
      const label = syncNamesServer(syncStatus) ? "Server unreachable" : SYNC_LABEL[state];
      return {
        label,
        detail: `${label}. Try sync again.`,
        dot: "attention",
        action: onRetrySync ?? onOpenNotices,
      };
    }
    if (state === "syncing" && syncStatus?.claimingIdentity)
      return { label: "Setting up sync…", dot: "ring" };
    if (state === "synced" && last)
      return {
        label: "Files synced",
        detail: `Files synced as of ${formatChatTime(last).label}.`,
        dot: "synced",
      };
    const action =
      state === "not-connected"
        ? (onConnectServer ?? onOpenSyncSettings)
        : state === "sign-in-expired"
          ? (onSignInAgain ?? onOpenSyncSettings)
          : state === "account-unconfirmed" || state === "update-required"
            ? onOpenSyncSettings
            : undefined;
    return {
      label: SYNC_LABEL[state],
      dot: SYNC_DOT[state],
      detail: SYNC_DESCRIPTION[state],
      action,
    };
  }
  const { label: shownLabel, detail, dot, action } = delivery();
  const summary = detail ?? shownLabel;
  const description =
    last && dot !== "synced" && !ended && !otherAccount && !folderMissing
      ? `${summary.replace(/\.$/, "")}. Last file sync at ${formatChatTime(last).label}.`
      : summary;
  const worded =
    !ended &&
    (dot === "attention" || dot === "off" || dot === "stalled" || (dot === "waiting" && !checking));
  const labelClass = worded ? "max-[1100px]:sr-only" : "sr-only";

  // Absent means this workspace has nothing to say about live delivery, so
  // the title bar says nothing either. Live editing waits on a server the
  // title bar already names.
  const liveDelivery = titleBarNamesServer(syncStatus, failedSaves)
    ? undefined
    : syncStatus?.ownerLiveDelivery;
  const liveLabel = liveDelivery
    ? liveDeliveryLabel(liveDelivery, syncStatus?.ownerLiveDeliveryReason)
    : null;
  // A retry with no reason is dohc still dialling by itself, so it is a ring.
  const liveDialling =
    liveDelivery === "retrying" &&
    (!syncStatus?.ownerLiveDeliveryReason ||
      syncStatus.ownerLiveDeliveryReason === "server-unreachable");
  if (checking && phase === "quiet")
    return <span data-testid="sync-status" data-state="unknown" className="h-6 w-5 shrink-0" />;
  return (
    <>
      <span
        data-testid="sync-status"
        data-state={saveFailed ? "save-failed" : notRunning ? "not-running" : (state ?? "unknown")}
        role="status"
        aria-label={description}
        title={description}
        className={
          action
            ? "flex h-6 shrink-0 items-center"
            : `flex h-6 shrink-0 items-center gap-1.5 text-[12px] text-muted ${worded ? "px-1 max-[1100px]:px-1.5" : "w-5 justify-center"}`
        }
      >
        {action ? (
          <button
            type="button"
            aria-label={action === onRetrySync ? `${shownLabel}. Try sync again` : undefined}
            onClick={action}
            className={`titlebar-no-drag flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink ${worded ? "px-1.5" : "w-5 justify-center"}`}
          >
            <Dot kind={dot} />
            <span className={labelClass}>{shownLabel}</span>
          </button>
        ) : (
          <>
            <Dot kind={dot} />
            <span className={labelClass}>{shownLabel}</span>
          </>
        )}
      </span>
      {liveDelivery && liveLabel ? (
        <span
          data-testid="owner-live-delivery-status"
          data-state={liveDelivery}
          role="status"
          aria-label={liveLabel}
          title={liveLabel}
          // Shorten live delivery before local save status; retain its full tooltip.
          className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted max-[1100px]:px-1.5"
        >
          {liveDialling ? (
            <Dot kind="ring" />
          ) : (
            <span
              aria-hidden
              className={`inline-block size-1.5 shrink-0 rounded-full ${
                liveDelivery === "active" || liveDelivery === "preparing"
                  ? "bg-subtle"
                  : "bg-warning"
              }`}
            />
          )}
          <span className="truncate max-[1100px]:sr-only">{liveLabel}</span>
        </span>
      ) : null}
    </>
  );
}
