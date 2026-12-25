import { Clock, CloudCheck, CloudOff, TriangleAlert } from "lucide-react";
import { historyHeldWords } from "@dohc/interface-words/notices";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { queueHoldsNote } from "../fileViewHost";
import { unwrittenKeptEdits } from "../shell/liveTryAgain";
import { changesSent, SERVER_UNREACHABLE_KEEPS } from "../cloudSyncWords";
import { formatChatTime } from "../time";
import type { TableDelivery } from "../transactionalWriteQueue";
import { usePendingPhase } from "../ui/useShownAfter";

// A pass in flight is syncing, never saving: the files are already on disk.
const SYNC_LABEL: Record<SyncStatusResult["state"], string> = {
  synced: "Saved on this computer",
  syncing: "Syncing…",
  "local-changes": "Changes waiting to sync",
  conflict: "Conflict",
  "sync-failed": "Sync failed",
  "not-connected": "Sign in to sync",
  "account-unconfirmed": "Could not confirm account",
  "sign-in-expired": "Sign in again to sync",
  // The update the title bar names replaces it.
  "update-required": "Sync stopped",
};

// The tooltip and accessible name, where the words beside the dot can't say
// enough.
const SYNC_DESCRIPTION: Partial<Record<SyncStatusResult["state"], string>> = {
  "not-connected": "Not syncing. Sign in to sync this workspace.",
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
// Trying again can't make room, so the mark opens the Notice with the figures.
const LIMIT_REACHED_LABEL = "Server limit reached";
const LIMIT_REACHED_DESCRIPTION = "Server limit reached. New changes aren't being sent.";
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

function mark(dot: DotKind, label: string, action?: () => void, detail = label) {
  return { dot, label, action, detail };
}

// A file sync pass does not settle the list queue or a live page. Use
// coarse states here. Individual edits and paths stay in their editors.
function outstanding(
  status: SyncStatusResult | null,
  list: TableDelivery,
  notices?: () => void,
  reviewList?: () => void,
) {
  if (list === "attention") return mark("attention", "Check list changes", reviewList);
  // A home with no server can still have a list on one.
  if (!status) return listWaits(list, reviewList);
  if (
    status.heldFiles?.length ||
    status.ownerAdmissionPending?.length ||
    status.sharingDeclined?.length ||
    status.fileObservationFailure ||
    status.historyCaptureFailed
  )
    return mark("attention", "Check file changes", notices);
  if (
    status.ownerLiveQuarantines?.some((row) => queueHoldsNote(row) || unwrittenKeptEdits(row)) ||
    status.ownerLiveStopFailures?.length ||
    status.ownerLivePausedPaths?.length ||
    status.hasOwnerLiveRefusals
  )
    return mark("attention", "Check page changes", notices);
  if (status.collectionsWaitingForSync) {
    const reopen = status.collectionsWaitingForSync === "reopen";
    return mark(reopen ? "attention" : "waiting", "List updates waiting", notices);
  }
  if (list === "waiting") return listWaits(list, reviewList);
  if (status.notSentWhileOpen?.length || status.pendingShareWhileOpen?.length)
    return mark("waiting", "Pages waiting", undefined, "Leave the open pages to sync them.");
  if (status.ownerPendingShare?.length) return mark("waiting", "Page changes waiting");
  return listWaits(list, reviewList);
}
function listWaits(list: TableDelivery, reviewList?: () => void) {
  if (list === "waiting") return mark("waiting", "List changes waiting", reviewList);
  if (list === "pending") return mark("ring", "Saving list changes…");
}

// How many changes a backlog has sent while it is still going up. A conflict, a
// failure or a needed update leaves the last count behind, so those have none.
export function changesUploading(status: SyncStatusResult): number | undefined {
  const uploading =
    ["syncing", "local-changes", "synced"].includes(status.state) && !status.workspaceFolderMissing;
  return uploading ? status.uploadedChangeCount : undefined;
}

// Every file change is on the server as of the last sync, with none held back.
export function filesSyncedAtMs(status: SyncStatusResult): number | null {
  const held =
    status.state !== "synced" ||
    status.syncNotRunning ||
    status.workspaceFolderMissing ||
    status.updateRequired ||
    outstanding(status, null);
  return held ? null : status.lastSyncedAtMs;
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
  listCheck,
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
  listCheck?: "checking" | (() => void);
  listDelivery?: TableDelivery;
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
  // A backlog on its way to the server, such as a home's first upload.
  const uploaded = syncStatus ? changesUploading(syncStatus) : undefined;
  const last = syncStatus?.lastSyncedAtMs && formatChatTime(syncStatus.lastSyncedAtMs).label;
  function delivery() {
    if (folderMissing)
      return mark("attention", FOLDER_MISSING_LABEL, undefined, FOLDER_MISSING_DESCRIPTION);
    if (ended) return mark("off", ENDED_LABEL, undefined, ENDED_DESCRIPTION);
    if (otherAccount)
      return mark("attention", OTHER_ACCOUNT_LABEL, undefined, OTHER_ACCOUNT_DESCRIPTION);
    if (saveFailed) return mark("attention", saveFailed, onOpenNotices);
    const update = syncStatus?.updateRequired;
    if (update) return mark("attention", UPDATE_REQUIRED_LABEL[update], onOpenSyncSettings);
    if (onCheckStatus) return mark("stalled", "Check sync status", onCheckStatus);
    if (notRunning)
      return mark("attention", NOT_RUNNING_LABEL, onOpenNotices, NOT_RUNNING_DESCRIPTION);
    if (!state || state === "synced" || state === "local-changes") {
      const pending = outstanding(syncStatus, listDelivery, onOpenNotices, onReviewList);
      if (pending) return pending;
      if (syncStatus?.syncPause) return mark("off", "Sync paused", onOpenSyncSettings);
      const pause = syncStatus?.ownerLivePauses?.[0];
      if (pause) return mark("attention", "Page sharing paused", () => onOpenPage?.(pause.path));
    }
    if (!state)
      return phase === "stalled"
        ? mark("stalled", UNAVAILABLE_LABEL, undefined, UNAVAILABLE_DESCRIPTION)
        : mark("waiting", CHECKING_LABEL);
    if (state === "conflict") {
      const count = syncStatus?.conflictCount;
      return mark("attention", count ? `Conflict (${count})` : "Conflict", onOpenConflicts);
    }
    if (state === "sync-failed") {
      if (syncWaitsOnBusyServer(syncStatus))
        return mark("ring", SERVER_BUSY_LABEL, undefined, SERVER_BUSY_DESCRIPTION);
      if (syncStatus?.syncFailure?.cause === "limit-reached")
        return mark("attention", LIMIT_REACHED_LABEL, onOpenNotices, LIMIT_REACHED_DESCRIPTION);
      // Being offline is nobody's fault, and dohc keeps trying by itself.
      if (syncNamesServer(syncStatus))
        return mark(
          "stalled",
          "Server unreachable",
          onRetrySync,
          `${SERVER_UNREACHABLE_KEEPS} Try sync again.`,
        );
      const label = SYNC_LABEL[state];
      return mark("attention", label, onRetrySync, `${label}. Try sync again.`);
    }
    if (uploaded) return mark("ring", "Uploading…");
    if (state === "syncing" && syncStatus?.claimingIdentity)
      return mark("ring", "Setting up sync…");
    if (state === "synced" && listCheck)
      return listCheck === "checking"
        ? mark("ring", CHECKING_LABEL)
        : mark("stalled", "Check list status", listCheck);
    if (state === "synced" && last)
      return mark("synced", "Files synced", undefined, `Files synced as of ${last}.`);
    const action =
      state === "not-connected"
        ? (onConnectServer ?? onOpenSyncSettings)
        : state === "sign-in-expired"
          ? (onSignInAgain ?? onOpenSyncSettings)
          : state === "account-unconfirmed" || state === "update-required"
            ? onOpenSyncSettings
            : undefined;
    return mark(SYNC_DOT[state], SYNC_LABEL[state], action, SYNC_DESCRIPTION[state]);
  }
  const { label: shownLabel, detail: summary, dot, action } = delivery();
  const description =
    last && dot !== "synced" && state !== "conflict" && !ended && !otherAccount && !folderMissing
      ? `${summary.replace(/[.…]$/, "")}. Last file sync at ${last}.`
      : summary;
  const worded =
    !ended &&
    (shownLabel === "Uploading…" ||
      dot === "attention" ||
      dot === "off" ||
      dot === "stalled" ||
      (dot === "waiting" && !checking));
  // The count moves with every batch, so it shows without being announced.
  const progress =
    uploaded && shownLabel === "Uploading…" ? (
      <span
        aria-hidden
        data-testid="sync-upload-count"
        className="tabular-nums max-[1100px]:hidden"
      >
        {changesSent(uploaded)}
      </span>
    ) : null;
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
            {progress}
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
