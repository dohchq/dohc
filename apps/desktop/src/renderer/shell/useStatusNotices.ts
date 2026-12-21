import {
  ENGINE_STORE_BACKUP_DIR,
  ENGINE_STORE_UPDATE_NEXT_STEP,
  engineStoreRefusalRecovery,
  engineStoreRefusalSentence,
} from "../../ipc/bridgeConstants";
import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { AlertTriangle, CloudOff, RefreshCw } from "lucide-react";
import { type SyncStatusResult } from "../../ipc/bridgeContract";
import { RELAY_API_VERSION_CAUSE } from "@dohc/workspace-contracts/relay";
import { historyHeldWords } from "@dohc/interface-words/notices";
import type { NoticeTarget } from "../../notices/noticeTarget";
import { toldConditions } from "../../notices/conditions";
import { unjournalablePathMessages } from "../../workspaces/shareViewRecords";
import {
  SYNC_NOT_CONNECTED,
  SYNC_SIGN_IN_EXPIRED,
  SYNC_UNCONFIRMED_ACCOUNT,
} from "../cloudSyncWords";
import type { Notice, NoticeAction, StatusNotice } from "../workbench/NoticeCenter";
import { UPDATE_REQUIRED_LABEL, titleBarNamesServer } from "../workbench/WorkspaceSyncStatus";
import { queueHoldsNote } from "../fileViewHost";
import { errorDetails } from "./copyDetails";
import {
  canRetryRefused,
  canStopRefused,
  canWriteKeptEditsAgain,
  unwrittenKeptEdits,
} from "./liveTryAgain";

// What the person can do about a status row. An absent step offers nothing.
export interface StatusSteps {
  openConflicts: () => void;
  refreshShareView: () => void;
  // Asks before it moves the data store. Focus is on the control to return
  // to when the question closes.
  rebuildEngineStore: () => void;
  retryLiveDelivery?: (() => void) | undefined;
  // The owner's Resume for each document that offers one. Absent in a shared view.
  resumeLiveEditing?: (() => void) | undefined;
  // Starts live editing again for each share the server refused it for.
  retryLiveShares?: (() => void) | undefined;
  // For the pages whose edits the server refused: try them again, or stop
  // live editing, which puts the kept edits in the file.
  retryRefusedEdits?: (() => void) | undefined;
  stopRefusedPages?: (() => void) | undefined;
  // For kept edits a Stop could not write: write them again, or save a copy.
  writeKeptEditsAgain?: (() => void) | undefined;
  saveKeptEditsCopy?: (() => void) | undefined;
  // The live-editing steps running, by name, and the pages they act on. A
  // running step reads as working, and the other steps for its pages wait.
  runningLive?: { steps: ReadonlySet<string>; pages: ReadonlySet<string> } | undefined;
  openSharingDeclined?: ((versionId: string, objectId: string) => void) | undefined;
  connectServer?: (() => void) | undefined;
  signInAgain?: (() => void) | undefined;
  confirmSyncAccount?: (() => void) | undefined;
  openSyncSettings?: (() => void) | undefined;
  // The title bar's next update step, absent while none can run.
  updateApp?: NoticeAction | undefined;
}

// Owner live delivery, and only while it is retrying: what stopped, and the
// way forward. A stable reason is not a connection the engine can dial
// again, so its Try again is the owner's Resume of each document that offers
// one, never the connection retry. "none" when no Resume can help.
type LiveDeliveryRecovery = "retry" | "resume" | "restart" | "none";
function liveDeliveryCopy(
  reason: SyncStatusResult["ownerLiveDeliveryReason"],
  pausedPaths: readonly string[] = [],
): {
  title: string;
  body: string;
  recovery: LiveDeliveryRecovery;
  Icon: NonNullable<Notice["Icon"]>;
} {
  // Delivering the waiting edits lifts it, so Try again is the way forward.
  if (reason === "unsent-edits-limit") {
    const subject =
      pausedPaths.length === 1
        ? `"${pausedPaths[0]}" has`
        : pausedPaths.length > 1
          ? `${pausedPaths.length} files have`
          : "A file has";
    return {
      title: "Live editing paused",
      body: `${subject} too many edits waiting to reach the server. They are saved on this computer, and live editing is paused until they arrive.`,
      recovery: "retry",
      Icon: RefreshCw,
    };
  }
  if (reason === "document-unavailable") {
    return {
      title: "Live editing paused",
      body: "A live document in this workspace is no longer available. Your edits are saved on this computer. Try again to resume live editing.",
      recovery: "resume",
      Icon: RefreshCw,
    };
  }
  // The server offers no Resume once the workspace changed under a document.
  if (reason === "workspace-changed") {
    return {
      title: "Live editing paused",
      body: "This workspace changed while live editing was running. Open the document again to start live editing.",
      recovery: "none",
      Icon: RefreshCw,
    };
  }
  // Try again resumes it. Nothing retries until then, so it shows the
  // warning, not the retry mark.
  if (reason === "session-host-refused") {
    return {
      title: "Live editing stopped",
      body: "The server stopped live editing for a document in this workspace. Your copy and its History are unchanged. Others cannot edit it live until you try again.",
      recovery: "resume",
      Icon: AlertTriangle,
    };
  }
  // Nothing the owner does in dohc continues a server copy that diverged, so
  // nothing offers a Resume.
  if (reason === "session-host-diverged") {
    return {
      title: "Live editing stopped",
      body: "The server stopped live editing because its copy of this workspace no longer matches the synced one. Live edits may not have reached your files, and others cannot edit them live. Contact the server's operator.",
      recovery: "none",
      Icon: AlertTriangle,
    };
  }
  if (reason === "note-format-old") {
    return {
      title: "Live editing stopped",
      body: "A document in this workspace uses an old note format, so live editing stopped. dohc rebuilds it the next time you open it. Your copy and its History are unchanged.",
      recovery: "none",
      Icon: AlertTriangle,
    };
  }
  // A Resume alone fails again: the server can start only a document that
  // dohc has opened once, so the owner's first step is to open it. A Try
  // again that fails names the document.
  if (reason === "live-document-without-lineage") {
    return {
      title: "Live editing cannot start",
      body: "The server cannot start live editing for a document until you open it once in dohc. Notes larger than 256 KB do not open as live documents. Open the document in dohc, making it smaller or splitting it first if needed, then try again.",
      recovery: "resume",
      Icon: AlertTriangle,
    };
  }
  if (reason === "live-seed-fidelity-refused") {
    return {
      title: "Live editing cannot start",
      body: "Live editing would change a file's Markdown. The file is unchanged. Edit the Markdown, then try again.",
      recovery: "resume",
      Icon: AlertTriangle,
    };
  }
  // The server's copy is missing an owner edit. Try again resumes it, as it
  // does for a refused document.
  if (reason === "live-edit-unadmitted") {
    return {
      title: "Live editing stopped",
      body: "The server has not applied an edit to a document in this workspace. You can keep editing it in dohc, but others cannot edit it live until you try again.",
      recovery: "resume",
      Icon: AlertTriangle,
    };
  }
  // Try again resumes it now. An older server doesn't try again by itself, so it keeps the warning mark.
  if (reason === "live-history-over-budget") {
    return {
      title: "Live editing cannot start",
      body: "A document in this workspace has too much edit history for the server to check, so live editing cannot start. Your edits are saved and keep syncing. Try again to check it now.",
      recovery: "resume",
      Icon: AlertTriangle,
    };
  }
  if (reason === "live-history-held") {
    return {
      title: historyHeldWords.title,
      body: historyHeldWords.body,
      recovery: "none",
      Icon: RefreshCw,
    };
  }
  // The server keeps trying it, so it shows the retry mark. Try again tries now.
  if (reason === "live-start-failing") {
    return {
      title: "Live editing cannot start",
      body: "The server cannot start live editing for a document in this workspace and keeps trying. Try again to start it now.",
      recovery: "resume",
      Icon: RefreshCw,
    };
  }
  if (reason === "conflict-parent-withheld") {
    return {
      title: "Live editing cannot resume",
      body: "A conflict was resolved in a document, so live editing cannot resume for it. People with the link can still read the last shared version, but your edits may not reach them. Share a copy of the document to edit it live with them again.",
      recovery: "none",
      Icon: AlertTriangle,
    };
  }
  if (reason === "live-hosting-unavailable") {
    return {
      title: "Live editing unavailable",
      body: "This server does not host live editing for this workspace, so others cannot edit its files live. Your edits are saved on this computer and keep syncing.",
      recovery: "retry",
      Icon: AlertTriangle,
    };
  }
  if (reason === "server-unreachable") {
    return {
      title: "Live editing retrying",
      body: "dohc could not reach the server's live editing. Your edits are saved on this computer, and dohc keeps trying.",
      recovery: "retry",
      Icon: RefreshCw,
    };
  }
  if (reason === "restart-required") {
    return {
      title: "Live editing paused",
      body: "Restart dohc to enable live editing. Your edits are saved on this computer.",
      recovery: "restart",
      Icon: RefreshCw,
    };
  }
  return {
    title: "Live editing retrying",
    body: "Your edits are saved on this computer.",
    recovery: "retry",
    Icon: RefreshCw,
  };
}

// A retry dohc is still fixing by itself toasts and adds a row only once its
// ring has shown in the title bar this long.
const QUIET_RETRY_MS = 15_000;
function quietLiveRetry(reason: SyncStatusResult["ownerLiveDeliveryReason"]): boolean {
  return (
    reason === "server-unreachable" ||
    reason === "live-hosting-unavailable" ||
    reason === "live-history-held" ||
    reason === "live-start-failing"
  );
}

// Whether `key` has stayed the same, and not null, for `ms`. A key that
// changes or clears starts the wait again.
function useLasted(key: string | null, ms: number): boolean {
  const [lasted, setLasted] = useState<string | null>(null);
  if (lasted !== null && lasted !== key) setLasted(null);
  useEffect(() => {
    if (key === null || ms === 0) return;
    const timer = setTimeout(() => setLasted(key), ms);
    return () => clearTimeout(timer);
  }, [key, ms]);
  return key !== null && (ms === 0 || lasted === key);
}

// Owner live enrollment refusals: one workspace fact, however many shares it
// covers. Try again starts each one again; one that fails again names its files.
const OWNER_LIVE_REFUSALS_TITLE = "Some shares could not start live editing";
const OWNER_LIVE_REFUSALS_BODY =
  "Others cannot edit some shared files live. Your edits are saved on this computer. Try again to start live editing for them.";

// Pages whose edits the server refused, each read-only until its owner acts.
// Only edits this computer keeps can go in the file by a Stop, so when Stop
// acts on only some of the pages, the body names them.
const REFUSED_EDITS_TITLE = "Live editing paused";
const fileName = (path: string): string => path.split("/").pop() ?? path;
const pagesNamed = (paths: readonly string[]): string =>
  paths.length === 1 ? fileName(paths[0]!) : `${paths.length} pages`;
function refusedEditsBody(
  paths: readonly string[],
  retry: boolean,
  stoppable: readonly string[],
): string {
  const next =
    stoppable.length === paths.length
      ? " Try again, or stop live editing to put them in the file."
      : stoppable.length === 1
        ? ` Try again, or stop live editing for ${fileName(stoppable[0]!)} to put its edits in the file.`
        : stoppable.length > 1
          ? ` Try again, or stop live editing for ${stoppable.length} of them to put their edits in the file.`
          : retry
            ? " Try again to send them again."
            : "";
  return `The server refused live edits to ${pagesNamed(paths)}. Your edits are kept.${next}`;
}
// A Stop took a page's kept edits but could not write them to its file.
const UNWRITTEN_EDITS_TITLE = "Kept edits not in the file";
function unwrittenEditsBody(paths: readonly string[], write: boolean, copy: boolean): string {
  const next =
    write && copy
      ? " Try again to write them, or save a copy to keep them next to the file."
      : write
        ? " Try again to write them."
        : copy
          ? " Save a copy to keep them next to the file."
          : "";
  return `dohc stopped live editing for ${pagesNamed(paths)} but could not put your kept edits in the file.${next}`;
}
// One key per row's state, so a page refused again after a Try again is news.
const keptEditsKey = (rows: readonly { objectId: string; recovery: string; incident: string }[]) =>
  rows
    .map((row) => `${row.objectId}:${row.recovery}:${row.incident}`)
    .sort()
    .join("\n");

// A synced workspace that can't sync on this computer's session. No row
// blames the server, and none has a dismiss: each stays until sync can run
// again. A failure's copy holds exactly what its row says. Not connected is
// a choice, with nothing to report.
function syncBlockedNotice(input: {
  id: string;
  tone: Notice["tone"];
  title: string;
  body: string;
  actions: Array<NoticeAction | null>;
  target: NoticeTarget;
  Icon: Notice["Icon"];
}): Notice {
  const actions = input.actions.filter((action): action is NoticeAction => action !== null);
  return {
    id: input.id,
    tone: input.tone,
    title: input.title,
    body: input.body,
    ...(actions.length > 0 ? { actions } : {}),
    target: input.target,
    ...(input.tone === "danger" ? { copy: { report: `${input.title}\n${input.body}` } } : {}),
    Icon: input.Icon,
  };
}

// Nobody is connected. Disconnecting is a choice, so the row is neutral and
// offers the way back: the same connect flow as Settings' Connect server.
const NOT_CONNECTED_TITLE = "Not connected to your server";
export function notConnectedNotice(input: { onConnectServer: (() => void) | undefined }): Notice {
  return syncBlockedNotice({
    id: "not-connected",
    tone: "neutral",
    title: NOT_CONNECTED_TITLE,
    body: `${SYNC_NOT_CONNECTED} Your changes stay on this computer.`,
    actions: [
      input.onConnectServer ? { label: "Connect server", onClick: input.onConnectServer } : null,
    ],
    target: { to: "server-connection" },
    Icon: CloudOff,
  });
}

// Signed in, but not as the account that syncs this workspace. Try again
// reads the signed-in account's session again, the same enable Settings runs.
const ACCOUNT_UNCONFIRMED_TITLE = "dohc could not confirm this workspace's account";
export function accountUnconfirmedNotice(input: {
  onTryAgain: (() => void) | undefined;
  onOpenSyncSettings: (() => void) | undefined;
}): Notice {
  return syncBlockedNotice({
    id: "account-unconfirmed",
    tone: "danger",
    title: ACCOUNT_UNCONFIRMED_TITLE,
    body: `${SYNC_UNCONFIRMED_ACCOUNT} Your changes stay on this computer.`,
    actions: [
      input.onTryAgain ? { label: "Try again", onClick: input.onTryAgain } : null,
      input.onOpenSyncSettings
        ? { label: "Sync settings", onClick: input.onOpenSyncSettings }
        : null,
    ],
    target: { to: "sync-settings" },
    Icon: AlertTriangle,
  });
}

// The server stopped accepting this computer's sign-in. Sign in again
// renews it at the same server, the same action as Settings' row.
const SIGN_IN_EXPIRED_TITLE = "Your sign-in expired";
export function signInExpiredNotice(input: { onSignInAgain: (() => void) | undefined }): Notice {
  return syncBlockedNotice({
    id: "sign-in-expired",
    tone: "danger",
    title: SIGN_IN_EXPIRED_TITLE,
    body: `${SYNC_SIGN_IN_EXPIRED} Your changes stay on this computer.`,
    actions: [
      input.onSignInAgain ? { label: "Sign in again", onClick: input.onSignInAgain } : null,
    ],
    target: { to: "server-connection" },
    Icon: AlertTriangle,
  });
}

// An oversized unclaimed lineage shares its latest saved file at each push,
// never its live edits. An open copy elsewhere takes it only after closing.
type SharingDeclined = NonNullable<SyncStatusResult["sharingDeclined"]>[number];
const SHARING_DECLINED_TITLE = "Too large to edit live with others";
function sharingDeclinedBody(declined: SharingDeclined): string {
  const fileName = declined.path.split("/").pop() ?? declined.path;
  return `People you share ${fileName} with get your saved edits when dohc syncs. If they have it open in dohc, they see your edits after they close it. Close ${fileName} and open it again to fix this.`;
}
function sharingDeclinedDetails(workspaceId: string, declined: SharingDeclined): string {
  return errorDetails([
    ["Notice", SHARING_DECLINED_TITLE],
    ["Detail", sharingDeclinedBody(declined)],
    ["File", declined.path],
    ["Size", `${declined.observedBytes} bytes`],
    ["Limit", `${declined.limitBytes} bytes`],
    ["Constraint", declined.constraint],
    ["Object id", declined.objectId],
    ["Version id", declined.versionId],
    ["Saved file sha256", declined.headBlobSha256],
    ["Workspace id", workspaceId],
  ]);
}
// One refusal of one saved file: a rename keeps it, and a refusal after a new
// save is announced again. The head is null only before the first save.
const sharingDeclinedKey = (workspaceId: string, declined: SharingDeclined): string =>
  JSON.stringify([workspaceId, declined.objectId, declined.versionId, declined.headBlobSha256]);
const declinePlace = (workspaceId: string, declined: SharingDeclined): string =>
  `${workspaceId}\0sharing-declined\0${declined.versionId}\0${declined.objectId}`;
// What the person did about this refusal of this save, if anything.
const declineTold = (workspaceId: string, declined: SharingDeclined) => {
  const told = toldConditions.get(declinePlace(workspaceId, declined));
  return told?.news === String(declined.headBlobSha256) ? told : undefined;
};

// The rows Notices shows for this workspace's sync status, in their order,
// each with its toast while that is still open. A closed toast or a dismissed
// row is remembered with the conditions the shell declares: the shell
// remounts on every workspace switch, and a person who comes back should not
// be told again. A status not read yet (null) forgets nothing.
export function useStatusNotices(input: {
  workspaceId: string;
  status: SyncStatusResult | null;
  // Files in this workspace whose save failed. The title bar names them
  // ahead of a disconnected server.
  failedSaves: number;
  conflictSummaries: readonly string[];
  steps: StatusSteps;
}): readonly StatusNotice[] {
  const { workspaceId, status, conflictSummaries } = input;
  const {
    openConflicts,
    refreshShareView,
    rebuildEngineStore,
    retryLiveDelivery,
    resumeLiveEditing,
    retryLiveShares,
    retryRefusedEdits,
    stopRefusedPages,
    writeKeptEditsAgain,
    saveKeptEditsCopy,
    runningLive,
    openSharingDeclined,
    connectServer,
    signInAgain,
    confirmSyncAccount,
    openSyncSettings,
    updateApp,
  } = input.steps;

  // Derived from the status, never accumulated: a snapshot that repeats
  // itself gives the same row, and delivery that recovers to active (or
  // reports nothing at all) leaves no row and no toast behind.
  // The workspace is part of the key: a dismissal answers one workspace's
  // failure, so the same failure in another workspace is still news. While
  // the title bar names the server, the server's own toast and row report
  // the outage, so live editing files nothing and its open toast closes.
  // A retry with no reason, or a quiet one, waits QUIET_RETRY_MS, counted
  // from when its ring shows; another named reason stays until someone acts,
  // so it shows at once.
  const liveDeliveryReason = status?.ownerLiveDeliveryReason;
  const liveRetryKey =
    status?.ownerLiveDelivery === "retrying"
      ? `${workspaceId}:retrying:${liveDeliveryReason ?? "transient"}`
      : null;
  const serverNamed = titleBarNamesServer(status, input.failedSaves);
  const liveDeliveryKey = useLasted(
    serverNamed ? null : liveRetryKey,
    liveDeliveryReason && !quietLiveRetry(liveDeliveryReason) ? 0 : QUIET_RETRY_MS,
  )
    ? liveRetryKey
    : null;
  const [toldRevision, toldChanged] = useReducer((revision: number) => revision + 1, 0);
  const tell = useCallback((place: string, news: string, dismissed = false) => {
    toldConditions.set(place, { news, dismissed });
    toldChanged();
  }, []);
  const liveDeliveryPlace = `${workspaceId}\0owner-live-delivery`;
  const refusalsPlace = `${workspaceId}\0owner-live-refusals`;
  const refusedPlace = `${workspaceId}\0owner-live-refused-edits`;
  const unwrittenPlace = `${workspaceId}\0owner-live-unwritten-edits`;
  const refused = useMemo(
    () => (status?.ownerLiveQuarantines ?? []).filter(queueHoldsNote),
    [status],
  );
  const unwritten = useMemo(
    () => (status?.ownerLiveQuarantines ?? []).filter(unwrittenKeptEdits),
    [status],
  );
  const refusedKey = refused.length
    ? `${workspaceId}:refused-edits:${keptEditsKey(refused)}`
    : null;
  const unwrittenKey = unwritten.length
    ? `${workspaceId}:unwritten-edits:${keptEditsKey(unwritten)}`
    : null;
  // Recovery forgets the dismissal, so the next failure is announced again
  // instead of staying silent behind an answer about an older one.
  useEffect(() => {
    if (!status) return;
    if (status.ownerLiveDelivery !== "retrying") toldConditions.delete(liveDeliveryPlace);
    if (!status.hasOwnerLiveRefusals) toldConditions.delete(refusalsPlace);
    if (!refusedKey) toldConditions.delete(refusedPlace);
    if (!unwrittenKey) toldConditions.delete(unwrittenPlace);
  }, [
    status,
    liveDeliveryPlace,
    refusalsPlace,
    refusedKey,
    refusedPlace,
    unwrittenKey,
    unwrittenPlace,
  ]);
  // Keyed, so an unchanged status keeps one copy object.
  const pausedPaths = status?.ownerLivePausedPaths?.join("\n") ?? "";
  const liveDelivery = useMemo(
    () =>
      liveDeliveryKey
        ? liveDeliveryCopy(liveDeliveryReason, pausedPaths ? pausedPaths.split("\n") : [])
        : null,
    [liveDeliveryKey, liveDeliveryReason, pausedPaths],
  );
  // One report for the row and the toast, so a person who copies from either
  // pastes the same facts — including when the notice was raised.
  const liveDeliveryDetails = useMemo(
    () =>
      liveDelivery
        ? errorDetails([
            ["Live editing", liveDelivery.title],
            ["Detail", liveDelivery.body],
            ["Reason", liveDeliveryReason ?? "retrying"],
            ["Workspace id", workspaceId],
            ["Time", new Date().toISOString()],
          ])
        : "",
    [liveDelivery, liveDeliveryReason, workspaceId],
  );

  // One status bit gives one workspace-keyed notice.
  const refusalsKey = status?.hasOwnerLiveRefusals ? `${workspaceId}:live-refusals` : null;
  // The row and toast copy the same safe report.
  const refusalsDetails = useMemo(
    () =>
      refusalsKey
        ? errorDetails([
            ["Live editing", OWNER_LIVE_REFUSALS_TITLE],
            ["Detail", OWNER_LIVE_REFUSALS_BODY],
            ["Workspace id", workspaceId],
            ["Time", new Date().toISOString()],
          ])
        : "",
    [refusalsKey, workspaceId],
  );

  return useMemo<StatusNotice[]>(() => {
    const next: StatusNotice[] = [];
    const state = status?.state;
    const conflictCount = status?.conflictCount ?? 0;
    // A live-editing step that runs reads as working, and the others for its pages wait.
    const liveStep = (
      name: string,
      action: NoticeAction,
      paths: readonly string[] = [],
    ): NoticeAction =>
      // It runs where the row is, so Notices stays open on Working… and its result.
      runningLive?.steps.has(name)
        ? { ...action, label: "Working…", busy: true, disabled: true, stays: true }
        : paths.some((path) => runningLive?.pages.has(path))
          ? { ...action, disabled: true, stays: true }
          : { ...action, stays: true };
    // Above the sync states: the local save is fine, and this says what is
    // not — live editing for the owner's own documents.
    if (liveDelivery && liveDeliveryKey) {
      // One control for the row and the toast, so they can never offer
      // different ways out of the same state. A restart has no command to call.
      const tryAgain =
        liveDelivery.recovery === "retry"
          ? retryLiveDelivery
          : liveDelivery.recovery === "resume"
            ? resumeLiveEditing
            : undefined;
      const action =
        tryAgain &&
        (tryAgain === resumeLiveEditing
          ? liveStep("resume", { label: "Try again", onClick: tryAgain })
          : { label: "Try again", onClick: tryAgain });
      next.push({
        id: "owner-live-delivery",
        tone: "warning",
        title: liveDelivery.title,
        body: liveDelivery.body,
        // Try again changes state, so the row itself opens nothing.
        ...(action ? { actions: [action] } : {}),
        onRead: () => tell(liveDeliveryPlace, liveDeliveryKey),
        revision: liveDeliveryKey,
        copy: { report: liveDeliveryDetails },
        Icon: liveDelivery.Icon,
        ...(toldConditions.get(liveDeliveryPlace)?.news === liveDeliveryKey
          ? {}
          : {
              toast: {
                testId: "owner-live-delivery-toast",
                actionTestId: "owner-live-delivery-toast-action",
                closeLabel: "Dismiss live editing notice",
              },
            }),
      });
    }

    // Enrollment refused for at least one share. Nothing here promises a
    // retry will succeed.
    if (refusalsKey) {
      next.push({
        id: "owner-live-refusals",
        tone: "warning",
        title: OWNER_LIVE_REFUSALS_TITLE,
        body: OWNER_LIVE_REFUSALS_BODY,
        ...(retryLiveShares
          ? { actions: [liveStep("shares", { label: "Try again", onClick: retryLiveShares })] }
          : {}),
        onRead: () => tell(refusalsPlace, refusalsKey),
        revision: refusalsKey,
        copy: { report: refusalsDetails },
        Icon: AlertTriangle,
        ...(toldConditions.get(refusalsPlace)?.news === refusalsKey
          ? {}
          : {
              toast: {
                testId: "owner-live-refusals-toast",
                actionTestId: "owner-live-refusals-toast-action",
                // Closing ends the announcement; the row stays in Notices.
                closeLabel: "Dismiss live editing refusals notice",
              },
            }),
      });
    }

    // Kept edits the person can act on, from the Notice itself. One that only
    // waits on a step already taken shows no toast.
    const keptEditsNotice = (input: {
      id: string;
      title: string;
      body: string;
      rows: readonly { path: string; reason: string }[];
      actions: Array<NoticeAction | null>;
      key: string;
      place: string;
      closeLabel: string;
    }) => {
      const actions = input.actions.filter((action): action is NoticeAction => action !== null);
      next.push({
        id: input.id,
        tone: "warning",
        title: input.title,
        body: input.body,
        ...(actions.length ? { actions } : {}),
        onRead: () => tell(input.place, input.key),
        revision: input.key,
        copy: {
          report: errorDetails([
            ["Live editing", input.title],
            ["Detail", input.body],
            ...input.rows.flatMap((row): [string, string][] => [
              ["File", row.path],
              ["Reason", row.reason],
            ]),
            ["Workspace id", workspaceId],
          ]),
        },
        Icon: AlertTriangle,
        ...(actions.length === 0 || toldConditions.get(input.place)?.news === input.key
          ? {}
          : {
              toast: {
                testId: `${input.id}-toast`,
                actionTestId: `${input.id}-toast-action`,
                closeLabel: input.closeLabel,
              },
            }),
      });
    };
    if (refusedKey) {
      const retry = refused.some(canRetryRefused) ? retryRefusedEdits : undefined;
      const stoppable = refused.filter(canStopRefused);
      const stop = stoppable.length ? stopRefusedPages : undefined;
      const paths = refused.map((row) => row.path);
      keptEditsNotice({
        id: "owner-live-refused-edits",
        title: REFUSED_EDITS_TITLE,
        body: refusedEditsBody(
          refused.map((row) => row.path),
          !!retry,
          stoppable.map((row) => row.path),
        ),
        rows: refused,
        actions: [
          retry ? liveStep("retry:", { label: "Try again", onClick: retry }, paths) : null,
          stop ? liveStep("stop", { label: "Stop live editing", onClick: stop }, paths) : null,
        ],
        key: refusedKey,
        place: refusedPlace,
        closeLabel: "Dismiss live editing paused notice",
      });
    }
    if (unwrittenKey) {
      const write = unwritten.some(canWriteKeptEditsAgain) ? writeKeptEditsAgain : undefined;
      const copy = saveKeptEditsCopy;
      const paths = unwritten.map((row) => row.path);
      keptEditsNotice({
        id: "owner-live-unwritten-edits",
        title: UNWRITTEN_EDITS_TITLE,
        body: unwrittenEditsBody(
          unwritten.map((row) => row.path),
          !!write,
          !!copy,
        ),
        rows: unwritten,
        actions: [
          write ? liveStep("write", { label: "Try again", onClick: write }, paths) : null,
          copy ? liveStep("copy", { label: "Save a copy", onClick: copy }, paths) : null,
        ],
        key: unwrittenKey,
        place: unwrittenPlace,
        closeLabel: "Dismiss kept edits notice",
      });
    }

    const projection = status?.shareProjection;
    // Only held files remain, each waiting on a person's step, so the row
    // names the file and the step. A background refresh skips an unchanged
    // share, so once the person moves their own file, Refresh brings the
    // shared one in. Only the sharer can rename one of two spellings.
    if (
      projection?.state === "pending" &&
      projection.pendingPathCount === 0 &&
      !projection.pullInFlight &&
      projection.collisionPathCount > 0 &&
      projection.heldPathCount === projection.collisionPathCount
    ) {
      next.push({
        id: "share-projection-held",
        tone: "warning",
        title:
          projection.heldPathCount === 1
            ? "dohc held back a shared file"
            : `dohc held back ${projection.heldPathCount} shared files`,
        ...(projection.heldPaths.some((entry) => entry.reason === "local-collision")
          ? {
              body: unjournalablePathMessages(projection.heldPaths).join(" "),
              actions: [{ label: "Refresh", onClick: refreshShareView }],
            }
          : { body: unjournalablePathMessages(projection.heldPaths).join(" ") }),
        Icon: AlertTriangle,
      });
    } else if (projection?.state === "pending") {
      next.push({
        id: "share-projection-pending",
        tone: "warning",
        title: "Shared files need repair",
        body: "Some shared files are out of date in this folder. Refresh the shared view to repair them.",
        actions: [{ label: "Refresh", onClick: refreshShareView }],
        Icon: AlertTriangle,
      });
    }

    if (state === "conflict") {
      next.push({
        id: "sync-conflict",
        tone: "danger",
        title:
          conflictCount > 1
            ? `${conflictCount} files changed on two machines`
            : "A file changed on two machines",
        body:
          conflictSummaries[0] ??
          "Both copies are safe. Review the differences to choose what stays.",
        actions: [{ label: "Review", onClick: openConflicts }],
        target: { to: "conflicts" },
        Icon: AlertTriangle,
      });
    } else if (status?.updateRequired) {
      const update = status.updateRequired;
      next.push({
        id: "relay-update-required",
        tone: "warning",
        title: UPDATE_REQUIRED_LABEL[update],
        body: `${RELAY_API_VERSION_CAUSE[update]} ${
          update === "app"
            ? "Update dohc to sync again."
            : "Ask the server's operator to update it, then restart dohc."
        } Your changes stay on this computer.`,
        // An app update offers the title bar's next update step.
        ...(update === "server" ? { target: { to: "server-connection" } as const } : {}),
        ...(update === "app" && updateApp ? { actions: [updateApp] } : {}),
        Icon: CloudOff,
      });
    } else if (state === "not-connected") {
      next.push(notConnectedNotice({ onConnectServer: connectServer }));
    } else if (state === "sign-in-expired") {
      next.push(signInExpiredNotice({ onSignInAgain: signInAgain }));
    } else if (state === "account-unconfirmed") {
      next.push(
        accountUnconfirmedNotice({
          onTryAgain: confirmSyncAccount,
          onOpenSyncSettings: openSyncSettings,
        }),
      );
    }

    for (const pending of status?.ownerAdmissionPending ?? []) {
      if (pending.historyHeld && liveDeliveryReason === "live-history-held") continue;
      next.push({
        id: `owner-admission-pending-${pending.originId}-${pending.originSeq}`,
        tone: "warning",
        title: pending.historyHeld ? historyHeldWords.title : "Waiting to share",
        body: pending.historyHeld
          ? historyHeldWords.body
          : `Your edits to "${pending.path}" are saved on this computer. The shared file update is pending.`,
        target: { to: "file", path: pending.path },
        Icon: CloudOff,
      });
    }

    // One toast at a time: the first refusal nobody has been told about.
    // Closing a toast keeps its row; dismissing the row removes both.
    let declineToasted = false;
    for (const declined of status?.sharingDeclined ?? []) {
      const told = declineTold(workspaceId, declined);
      if (told?.dismissed) continue;
      const place = declinePlace(workspaceId, declined);
      const news = String(declined.headBlobSha256);
      const toasts: boolean = !declineToasted && !told;
      declineToasted ||= toasts;
      next.push({
        id: `sharing-declined-${encodeURIComponent(declined.versionId)}:${encodeURIComponent(declined.objectId)}`,
        tone: "warning",
        title: SHARING_DECLINED_TITLE,
        body: sharingDeclinedBody(declined),
        ...(openSharingDeclined
          ? {
              actions: [
                {
                  label: "Open document",
                  onClick: () => {
                    tell(place, news);
                    openSharingDeclined(declined.versionId, declined.objectId);
                  },
                },
              ],
              target: {
                to: "sharing-declined",
                versionId: declined.versionId,
                objectId: declined.objectId,
              } as const,
            }
          : {}),
        onDismiss: () => tell(place, news, true),
        onRead: () => tell(place, news),
        revision: sharingDeclinedKey(workspaceId, declined),
        copy: { report: sharingDeclinedDetails(workspaceId, declined) },
        Icon: AlertTriangle,
        ...(toasts
          ? {
              toast: {
                testId: "sharing-declined-toast",
                actionTestId: "sharing-declined-toast-open",
                // Closing ends the announcement; the row stays in Notices.
                closeLabel: `Close notice for ${declined.path}`,
              },
            }
          : {}),
      });
    }

    if (status?.engineStoreRefused) {
      const refusal = status.engineStoreRefused;
      // A store this build could not migrate is intact and offers no
      // action here: the workspace itself says what to do.
      const rebuild = engineStoreRefusalRecovery(refusal) === "rebuild";
      next.push({
        id: "engine-store-refused",
        tone: "danger",
        title: engineStoreRefusalSentence(refusal),
        body: rebuild
          ? `Your files are untouched. Rebuild moves the data store to ${ENGINE_STORE_BACKUP_DIR} and rebuilds History from your files.`
          : ENGINE_STORE_UPDATE_NEXT_STEP,
        ...(rebuild
          ? {
              actions: [{ label: "Rebuild", onClick: rebuildEngineStore }],
            }
          : {}),
        Icon: AlertTriangle,
      });
    }
    // History that stopped recording is the shell's workspace error, with
    // its toast and Try again.

    // Persistent while true: no engine capture means no history recorder
    // exists at all. Never spammy: the flags change only at workspace open,
    // and the cause comes from main's own open-time decision, riding the
    // status the renderer already consumes.
    //
    // A shared view takes no notice at all: at view and comment it gets no
    // recorder by design, a capability, not a failure; at edit it
    // does get one. The share banner already says what the surface is.
    if (status?.historyShareView) {
      // Nothing to warn about.
    } else if (status?.historyRecordingUnavailable) {
      // The recorder could not be built at open. Main builds the
      // recorder once per workspace per app session, so reopening the
      // workspace re-reads nothing; a restart is the step that retries it.
      next.push({
        id: "history-recording-unavailable",
        tone: "warning",
        title: "History is off for this workspace",
        body: "dohc could not start recording History for this workspace. Your files still save normally. Restart dohc to try again.",
        Icon: AlertTriangle,
      });
    }
    return next;
  }, [
    toldRevision,
    workspaceId,
    status,
    conflictSummaries,
    liveDelivery,
    liveDeliveryDetails,
    liveDeliveryKey,
    liveDeliveryPlace,
    refusalsDetails,
    refusalsKey,
    refusalsPlace,
    refused,
    refusedKey,
    refusedPlace,
    unwritten,
    unwrittenKey,
    unwrittenPlace,
    tell,
    openConflicts,
    refreshShareView,
    rebuildEngineStore,
    retryLiveDelivery,
    resumeLiveEditing,
    retryLiveShares,
    retryRefusedEdits,
    stopRefusedPages,
    writeKeptEditsAgain,
    saveKeptEditsCopy,
    runningLive,
    openSharingDeclined,
    connectServer,
    signInAgain,
    confirmSyncAccount,
    openSyncSettings,
    updateApp,
  ]);
}
