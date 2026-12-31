import { levelAtPath } from "@dohc/security-contract/listed-reach";
import { shareSenderLabel } from "@dohc/security-contract/share-labels";
import {
  SHARED_COLLECTION_DEFINITION,
  shareAccessRank,
  sharedCollectionLevel,
} from "@dohc/security-contract/share-selector";
import { RefreshCw } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  SHARE_EDITING_NOT_READY_MESSAGE,
  type CheckSharedViewAccessResult,
  type KeptShareEdit,
  type MyShareChangeRow,
  type NoticeRow,
  type RefreshSharedViewPayload,
  type WorkspaceSummary,
} from "../ipc/bridgeContract";
import { EDIT_HISTORY_EVENTS } from "../ipc/channels";
import { joinedByAnother } from "../ipc/joinedAccountWords";
import type { NoticeTarget } from "../notices/noticeTarget";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import { bridge } from "./bridge";
import { marker, markerId } from "./canvas/canvasStore";
import { listGrant } from "./canvas/listGrant";
import { useCanvasListChanges } from "./canvas/canvasListChanges";
import { DialogBoundary } from "./DialogBoundary";
import { dialogPanel, Overlay } from "./Overlay";
import { LazyCloudLogin } from "./canvas/lazyModals";
import { SharedCanvas } from "./canvas/SharedCanvas";
import { CollectionFieldMarksProvider } from "./collections/collectionFieldMarks";
import {
  setCollectionFieldWriteAccess,
  settlePreviousWorkspace,
  useCollectionWriteLineage,
  useCollectionWritesBlockingAdmission,
} from "./collections/recordFieldWrites";
import { documentCollectionFolder } from "@dohc/workspace-contracts/collection";
import { useCreateCollectionRecord } from "./collections/useCreateCollectionRecord";
import { advanceReopenKey, useReopenKey, watchLiveSessions } from "./documentVersionKey";
import { forwardEditHistory } from "./editHistory";
import { ExternalLinkConfirm } from "./ExternalLinkConfirm";
import { FileWithComments } from "./canvas/CanvasFileComments";
import { FileInspector } from "./FileInspector";
import { KeptVersionsDialog, keptVersionsNotices } from "./KeptVersionsDialog";
import type { HeadingTarget } from "./MarkdownView";
import { ENDED_MEMBERSHIP_MARK } from "./workbench/membershipWords";
import { loadLiveDraftRecovery, useAllOrphanedDrafts } from "./orphanedDrafts";
import { isDatasetDescriptor } from "./path";
import { saveShareDrafts } from "./pendingEditorDrafts";
import { formatDayClock } from "./time";
import { pathAllows } from "./shell/pathAllows";
import { NO_REFRESH_CAUSES, type RefreshCauses } from "./refreshCauses";
import { hasUnacknowledgedShareSkips, shareSkipNoticeLines } from "./shareSkipNotice";
import { shareUnjournalableNotice } from "./shareUnjournalableNotice";
import { useAccessSavedNotice } from "./shell/accessSavedNotice";
import { ShareEditStands } from "./shell/shareAccessCheck";
import { collectionFile } from "./shell/findNoticeAutomation";
import { noticeRows } from "./shell/noticeRows";
import { AccountGate } from "./AccountGate";
import { useListAccount } from "./listAccount";
import { LazyCollectionPage, LazyTransactionalCollection } from "./shell/lazyViews";
import { useDocumentSaveNotices } from "./shell/useDocumentSaveNotices";
import { type ShareViewRefresh, useShareDirectWrites } from "./shell/useShareDirectWrites";
import { usePaced } from "./shell/usePaced";
import { useSharedViewAccess } from "./shell/useSharedViewAccess";
import { ShellErrorReporter, ShellNoticeClear, useShellError } from "./shell/useShellError";
import { useWorkLinkOpener } from "./shell/useWorkLinkOpener";
import { useWindowNotices } from "./shell/useWindowNotices";
import { JoinedWorkspaceMark, Titlebar, workspaceName } from "./Titlebar";
import { SecondaryButton } from "./ui/controls";
import { TitlebarUpdateButton } from "./UpdateButton";
import { useMenuCommandsWithoutWorkspace } from "./appMenuCommands";
import { NoticeCenter, type WorkspaceErrorNotice } from "./workbench/NoticeCenter";
import { ENDED_COPY_LABELS, EndedCopyDialog, type EndedCopyAction } from "./EndedCopyDialog";
import { WorkspaceOpenFailure, workspaceOpenFailureFor } from "./WorkspaceOpenFailure";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession, WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { YourApps } from "./YourApps";

export type SharedWorkspaceViewProps = {
  // A workspace with `shareView`: a received share or a joined workspace.
  workspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  refreshWorkspaceRegistry: () => Promise<WorkspaceSummary[]>;
  onSwitchWorkspace?: (workspace: WorkspaceSummary, target?: NoticeTarget) => void;
  sentNotices?: readonly NoticeRow[];
  // A Notice target or deep link to handle once. A new id handles it again.
  activation?: { id: number; target: NoticeTarget };
  onActivationHandled?: (id: number) => void;
};

type Access = "view" | "comment" | "edit";
type ShareView = NonNullable<WorkspaceSummary["shareView"]>;
type Trigger = NonNullable<RefreshSharedViewPayload["trigger"]>;
// A view with no readable marker fails closed, as a damaged one.
const DAMAGED: ShareView = { granterEmail: null, damaged: true };
const LEVEL_WORDS: Record<Access, string> = { view: "View", comment: "Comment", edit: "Edit" };
const COLLISION_ROW = "share-collision-record";
const NOT_READY_ROW = "share-editing-not-ready";
const SEND_ROW = "share-send-result";
const NO_LISTS: Extract<
  Awaited<ReturnType<ReturnType<typeof bridge>["dataset"]>>,
  { kind: "list" }
>["datasets"] = [];
const DELIVERY = "Pages and lists send automatically. Send all pending files for review.";
function proposalOutcome({ state, accepted, files }: MyShareChangeRow) {
  const outcome = state === "open" ? "waiting for review" : state;
  if (accepted && accepted < files)
    return `${accepted} of ${files} files accepted, the rest ${outcome}`;
  if (accepted === undefined && files > 1 && (state === "declined" || state === "withdrawn"))
    return `remaining files ${state}`;
  return outcome;
}

function outsideMessage(count: number) {
  return count === 1
    ? "1 file was not sent because it is outside this share."
    : count > 1
      ? `${count} files were not sent because they are outside this share.`
      : null;
}
const REOPEN =
  "This share must be reopened. In Manage workspaces, choose Remove from list on its row, then open the share code again. Its folder stays.";
const NOOP = () => undefined;
const OPENS_HERE: ReadonlySet<NoticeTarget["to"]> = new Set(["file", "collection", "folder"]);
const NO_FOLDERS: string[] = [];
// How often files that change can make the window ask the owner's server again about the canvas's
// lists, apps and Room. That server gives this person and their agent one small budget for each list.
const LOOK_AGAIN_MS = 30_000;

// A saved version carries none of its files' comments, so its file shows alone.
function FileWithCommentsUnlessSaved(
  props: Parameters<typeof FileWithComments>[0] & { savedVersion: boolean },
) {
  const { savedVersion, ...file } = props;
  return savedVersion ? file.children : <FileWithComments {...file} />;
}

export function SharedWorkspaceView(props: SharedWorkspaceViewProps) {
  return (
    <WorkspaceSessionProvider workspaceId={props.workspace.workspaceId}>
      <View key={props.workspace.workspaceId} {...props} />
    </WorkspaceSessionProvider>
  );
}

function View(props: SharedWorkspaceViewProps) {
  const { workspace } = props;
  const workspaceId = workspace.workspaceId;
  const view = workspace.shareView ?? DAMAGED;
  const session = useWorkspaceSession();
  const refreshRef = useRef<(trigger?: Trigger | "stated-level") => Promise<ShareViewRefresh>>(
    async () => "stale",
  );
  const retrySharedView = useCallback(() => void refreshRef.current(), []);
  const pullQuietly = useCallback(async () => {
    // A pull after a widget move runs outside the scheduler. It can be the
    // first to hear of a changed level, even when no files changed.
    if ((await refreshRef.current("background")) !== "level-changed") return;
    const result = await latestAccessCheck.current();
    if (result.status === "current" && result.relayStatesMore)
      await refreshRef.current("stated-level");
  }, []);
  const notices = useShellError(workspaceId, retrySharedView);
  const { reportShellError, reportShellFailure, showSuccessNotice, showWarningNotice } = notices;
  const { clearIdentity, clearKind } = notices;
  // Every answer checks this before it repaints: a later view owns the window.
  const [admission] = useState(() => ({ superseded: false }));
  useEffect(() => {
    admission.superseded = false;
    return () => void (admission.superseded = true);
  }, [admission]);

  const otherWrites = useCollectionWritesBlockingAdmission(workspaceId);
  const open = useWorkspaceQuery(session, {
    key: "open",
    load: async (signal) => {
      const blocked = await settlePreviousWorkspace(workspaceId, () => signal.aborted);
      signal.throwIfAborted();
      if (blocked) return blocked;
      await bridge().openWorkspace({ workspaceId });
      return { opened: true as const };
    },
  });
  const blocked = open.value && "blockedOnCollectionWrites" in open.value ? open.value : null;
  const ready = !!open.value && "opened" in open.value;
  useEffect(() => {
    if (blocked && !otherWrites && !open.pending && !open.error) void open.retry();
  }, [blocked, otherWrites, open.pending, open.error, open.retry]);

  // What access checks and pulls learned since this snapshot. A registry refresh replaces it.
  const [learned, setLearned] = useState<{
    view: ShareView;
    ended?: true;
    needsReopen?: true;
    access?: Access;
  }>({ view });
  const known = learned.view === view ? learned : { view };
  const ended = !!view.ended || !!known.ended;
  const damaged = !!view.damaged || !!known.needsReopen;
  const access = known.access ?? view.access;
  // Left from a membership. Memberships ended, so it only reads, even before a check says so.
  const membership = view.membership === true;
  const cloud = useWorkspaceQuery(session, {
    key: "cloud",
    manual: true,
    load: () => bridge().cloudStatus({ workspaceId }),
  });
  const reloadCloud = cloud.retry;
  const [changing, setChanging] = useState(false);
  useEffect(() => {
    if (ready) void reloadCloud();
  }, [ready, reloadCloud]);
  useEffect(() => {
    if (membership || damaged || ended || !cloud.error) return;
    reportShellError("dohc could not check which account is signed in.", cloud.error, () => {
      void reloadCloud();
    });
  }, [membership, damaged, ended, cloud.error, reportShellError, reloadCloud]);
  // Main reads the saved sign-in on this computer and refuses another account's
  // writes itself, so this waits only for its first answer. A failed or newer
  // check keeps the last answer: the right person is not locked out offline.
  const live = !damaged && !ended && !membership;
  const accountAnswered = useRef(false);
  if (cloud.value !== undefined || cloud.error !== null) accountAnswered.current = true;
  const accountUnverified = live && !accountAnswered.current;
  // What a person has seen is only theirs, so that waits for a certain answer about who is here.
  const accountKnown = !cloud.pending && !cloud.error && cloud.value?.settled === true && !changing;
  const otherAccount =
    live && cloud.value?.connected === true && cloud.value.joinedBySignedInAccount === false;
  const levelWritable = live && access === "edit";
  const editingNotReady =
    !!view.editingNotReady && !damaged && !ended && !membership && !levelWritable;
  const learnedChangedAccess = known.access !== undefined && known.access !== view.access;
  const levelCanSend =
    !damaged &&
    !ended &&
    !membership &&
    !editingNotReady &&
    (learnedChangedAccess ? access === "edit" : (view.canSendChanges ?? access === "edit"));
  const writable = levelWritable && !otherAccount && !accountUnverified;
  const canSendChanges = levelCanSend && !otherAccount && !accountUnverified;
  const hadEdit = useRef(view.access === "edit" || view.canSendChanges === true);
  if (levelWritable || levelCanSend) hadEdit.current = true;
  const endedRefusal = membership ? "Your membership ended." : "Your access to this share ended.";
  const changedRefusal = hadEdit.current
    ? "Your access to this share changed. Ask for Edit access, then return to this window."
    : "This share does not have Edit access.";
  const refusal =
    ended || membership
      ? endedRefusal
      : otherAccount
        ? joinedByAnother(cloud.value?.email ?? null)
        : accountUnverified && (levelWritable || levelCanSend)
          ? "Checking which account is signed in…"
          : damaged
            ? !view.recipientUserId || known.needsReopen
              ? REOPEN
              : "dohc cannot read what this share grants. Open the share again to restore it."
            : editingNotReady
              ? SHARE_EDITING_NOT_READY_MESSAGE
              : changedRefusal;
  useEffect(() => {
    if (!editingNotReady) return clearIdentity(NOT_READY_ROW);
    reportShellFailure({
      message: SHARE_EDITING_NOT_READY_MESSAGE,
      retry: () => void refreshRef.current(),
      kind: "share-editing-not-ready",
      identity: NOT_READY_ROW,
      noDismiss: true,
      repeat: true,
    });
  }, [editingNotReady, reportShellFailure, clearIdentity]);
  useEffect(() => {
    notices.reportShareCapture(
      view.shareId ?? "damaged",
      view.unsavedPaths,
      view.unconfirmedChanges,
      view.ended === true,
    );
  }, [view, notices.reportShareCapture]);

  const files = useWorkspaceQuery(session, {
    key: "files",
    manual: true,
    load: () => bridge().listWorkspaceFiles({ workspaceId }),
  });
  // One account's Collections, which the next one never sees.
  const listsOf = useListAccount().account;
  const datasets = useWorkspaceQuery(session, {
    key: `datasets:${listsOf ?? ""}`,
    manual: true,
    load: async (signal) => {
      const collected: typeof NO_LISTS = [];
      let after: string | undefined;
      const seen = new Set<string>();
      for (;;) {
        const page = await bridge().dataset({
          workspaceId,
          action: "list",
          limit: 50,
          ...(after ? { after } : {}),
        });
        signal.throwIfAborted();
        if (page.kind !== "list") return page;
        collected.push(...page.datasets);
        const next = page.nextCursor ?? undefined;
        if (!next || seen.has(next)) break;
        seen.add(next);
        after = next;
      }
      return { kind: "list" as const, datasets: collected, nextCursor: null };
    },
  });
  const reloadFiles = files.retry;
  const reloadDatasets = datasets.retry;
  useEffect(() => {
    if (!ready) return;
    void reloadFiles();
    if (!damaged) void reloadDatasets();
  }, [ready, damaged, reloadFiles, reloadDatasets]);
  useEffect(() => {
    if (!ready) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let collections = false;
    const stop = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      // This person's agent moved a widget on the owner's canvas. The next pull shows it if this fails.
      if (event.pullShare) void pullQuietly().catch(NOOP);
      if (!event.pathSetChanged && !event.paths?.length) return;
      // A Collection added or changed after the view opened needs the list
      // that opens it as a Collection, not as its descriptor file.
      collections ||= !event.paths || event.paths.some(isDatasetDescriptor);
      clearTimeout(timer);
      timer = setTimeout(() => {
        void reloadFiles();
        if (collections && !damaged) void reloadDatasets();
        collections = false;
      }, 150);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [ready, damaged, workspaceId, reloadFiles, reloadDatasets, pullQuietly]);
  const filesFailed = files.error;
  useEffect(() => {
    if (filesFailed)
      reportShellError(
        "dohc could not read this share's files.",
        filesFailed,
        () => void reloadFiles(),
      );
  }, [filesFailed, reportShellError, reloadFiles]);

  const [epoch, setEpoch] = useState(0);
  const [editVerified, setEditVerified] = useState(0);
  // A canvas's lists read their grants after each foreground refresh and each changed level.
  const [refreshed, setRefreshed] = useState(0);
  // Rises when the canvas's Room can't be followed, and when it can again: the canvas asks about it.
  const [roomChecks, setRoomChecks] = useState(0);
  // Lists open only for the account the share came to, so every settled sign-in
  // reads them again. Main has no sign-in to read them with before "ready".
  const [signIns, setSignIns] = useState(0);
  useEffect(
    () =>
      bridge().onCloudSessionChanged(({ phase, account }) => {
        setChanging(phase === "changing");
        if (!ready || phase !== "ready") return;
        void reloadCloud();
        // A session that ran out leaves the lists as they are.
        if (damaged || account?.expired) return;
        void reloadDatasets();
        listSince.current = Date.now();
        setSignIns((n) => n + 1);
      }),
    [ready, damaged, reloadCloud, reloadDatasets],
  );
  // Rises after changed files made the window list its Collections again: what a canvas couldn't show
  // is tried again.
  const [looked, setLooked] = useState(0);
  const lookAgain = usePaced(async () => {
    await reloadDatasets();
    if (!admission.superseded) setLooked((n) => n + 1);
  }, LOOK_AGAIN_MS);
  // An answer from the server came under another grant or other rules, for whichever list.
  useEffect(
    () =>
      bridge().onCollectionCopyChanged((event) => {
        if (event.workspaceId === workspaceId) void lookAgain();
      }),
    [workspaceId, lookAgain],
  );
  const [foregroundRefreshes, setForegroundRefreshes] = useState(0);
  const refreshing = foregroundRefreshes > 0;
  const listSince = useRef(0);
  const [excluded, setExcluded] = useState<Parameters<typeof shareUnjournalableNotice>[0]>([]);
  const [dismissedGeneration, setDismissedGeneration] = useState<number | null>(null);
  const skipped =
    hasUnacknowledgedShareSkips(view.skippedOps) &&
    view.skippedOps.generation !== dismissedGeneration
      ? view.skippedOps
      : null;

  const [keptVersions, setKeptVersions] = useState<readonly KeptShareEdit[] | null>(null);
  const reportKeptEdits = useCallback(
    (edits: readonly KeptShareEdit[]) => {
      for (const { message, paths, opens } of keptVersionsNotices(edits))
        reportShellFailure({
          // A warning, not a failure: the person's own text stays in
          // History.
          tone: "warning",
          message,
          identity: `kept-edits:${opens ? "text" : "binary"}:${edits.map((edit) => edit.momentId).join(" ")}`,
          ...(paths ? { paths } : {}),
          ...(opens
            ? {
                action: {
                  label: opens.label,
                  run: () => setKeptVersions(opens.edits),
                  reads: true,
                },
              }
            : {}),
        });
    },
    [reportShellFailure],
  );
  const refreshShareView = useCallback(
    async (trigger: Trigger | "stated-level" = "manual"): Promise<ShareViewRefresh> => {
      if (!ready || admission.superseded || damaged) return "stale";
      if (ended) return "ended";
      const background = trigger !== "manual" && trigger !== "stated-level";
      const retry = () => void refreshRef.current();
      // A pull can bring a new Collection, which opens from the list of Collections.
      const reload = () => Promise.all([reloadFiles(), lookAgain(!background)]);
      const repaint = async () => {
        await reload();
        if (!admission.superseded) setEpoch((n) => n + 1);
      };
      if (!background) setForegroundRefreshes((n) => n + 1);
      const startedAt = Date.now();
      try {
        const outcome = await bridge().refreshSharedView({
          workspaceId,
          trigger: background ? trigger : "manual",
        });
        if (admission.superseded) return "stale";
        // First, because a refresh that failed can still have replaced a file.
        if (outcome.keptEdits) reportKeptEdits(outcome.keptEdits);
        if (outcome.collisionRecordQuarantined)
          reportShellFailure({
            tone: "warning",
            message:
              "dohc could not read its list of your files that share a path with a shared file. Your files stay separate.",
          });
        if (!outcome.ok) {
          if (outcome.changedPaths > 0) await repaint().catch(NOOP);
          if (outcome.errorKind === "collision-record") {
            reportShellFailure({
              message: outcome.errorMessage,
              ...(outcome.errorCause ? { details: [["Cause", outcome.errorCause] as const] } : {}),
              retry,
              noDismiss: true,
              kind: "share-collision-record",
              identity: COLLISION_ROW,
              repeat: background,
            });
            return "stale";
          }
          if (outcome.editingNotReady) return "stale";
          const error = Object.assign(new Error(outcome.errorMessage), {
            errorKind: outcome.errorKind,
          });
          if (background) throw error;
          if (outcome.errorKind === "file-arriving")
            reportShellFailure({ tone: "warning", message: outcome.errorMessage });
          else reportShellError("dohc could not refresh the shared view.", error, retry);
          return "stale";
        }
        if (outcome.askRoom) setRoomChecks((n) => n + 1);
        if (outcome.probed)
          return outcome.levelChanged ? "level-changed" : outcome.held ? "held" : "current";
        clearIdentity(COLLISION_ROW);
        if (outcome.status === "ended") {
          setCollectionFieldWriteAccess(workspaceId, endedRefusal);
          setLearned((current) => ({ ...current, view, ended: true }));
        }
        setExcluded(outcome.status === "ended" ? [] : outcome.unjournalablePaths);
        // A live session already shows what the pull wrote.
        if (outcome.shownLive) await reload();
        else if (outcome.changedPaths > 0) await repaint();
        if (!background) await props.refreshWorkspaceRegistry().catch(NOOP);
        if (outcome.status === "ended") return "ended";
        if (outcome.held) return "held";
        return background && outcome.changedPaths > 0 ? "changed" : "current";
      } catch (error) {
        if (background || admission.superseded) throw error;
        reportShellError("dohc could not refresh the shared view.", error, retry);
        return "stale";
      } finally {
        // A failed Refresh asks again too, so nothing shown outlasts a check it failed.
        if (!background && !admission.superseded) {
          listSince.current = Math.max(listSince.current, startedAt);
          setRefreshed((n) => n + 1);
          setForegroundRefreshes((n) => n - 1);
        }
      }
    },
    [
      ready,
      admission,
      damaged,
      ended,
      workspaceId,
      view,
      endedRefusal,
      reloadFiles,
      lookAgain,
      props.refreshWorkspaceRegistry,
      reportKeptEdits,
    ],
  );
  refreshRef.current = refreshShareView;

  const keepsFolderEditAt = (level: Access | undefined) =>
    membership && view.canSendChanges === true && level === view.access;
  const stillEdits = ({ status, access: level }: CheckSharedViewAccessResult) =>
    status === "current" && (level === "edit" || keepsFolderEditAt(level));
  const onVerified = (result: CheckSharedViewAccessResult) => {
    const keepsFolderEdit = keepsFolderEditAt(result.access);
    if (stillEdits(result)) setEditVerified((n) => n + 1);
    const lost =
      result.status === "ended" ||
      result.status === "needs-reopen" ||
      (result.access !== undefined && result.access !== "edit" && !keepsFolderEdit);
    if (lost)
      setCollectionFieldWriteAccess(
        workspaceId,
        result.status === "ended"
          ? endedRefusal
          : result.status === "needs-reopen"
            ? REOPEN
            : changedRefusal,
      );
    setLearned((current) => ({
      ...(current.view === view ? current : { view }),
      ...(result.status === "ended" ? { ended: true as const } : {}),
      ...(result.status === "needs-reopen" ? { needsReopen: true as const } : {}),
      ...(result.access ? { access: result.access } : {}),
    }));
    if (membership && result.levelChanged && result.access) {
      const words = `Members can now ${result.access === "view" ? "view only" : result.access}.`;
      if (access === "edit" || (access === "comment" && result.access === "view"))
        showWarningNotice(words, { change: true, identity: "member-level-lowered" });
      else showSuccessNotice(words);
    }
    if (result.status === "ended" || (result.access && result.access !== access))
      void props.refreshWorkspaceRegistry().catch(NOOP);
  };
  const checkShareAccess = useSharedViewAccess({
    workspaceId,
    enabled: ready && !damaged && !ended,
    admission,
    pull: async (pressBurst, hold) => {
      const pulled = await refreshRef.current(
        pressBurst ? "press-burst" : hold ? "held" : "background",
      );
      return pulled === "held" || pulled === "level-changed" ? pulled : "other";
    },
    endWait: () => void bridge().endSharedViewWait({ workspaceId }).catch(NOOP),
    followStatedLevel: () => refreshRef.current("stated-level"),
    onPersistentFailure: (error) =>
      reportShellError(
        "dohc could not refresh the shared view.",
        error,
        () => void refreshRef.current(),
      ),
    onVerified,
  });

  const latestAccessCheck = useRef(checkShareAccess);
  latestAccessCheck.current = checkShareAccess;
  const latestStillEdits = useRef(stillEdits);
  latestStillEdits.current = stillEdits;
  const editStands = useCallback(async () => {
    const result = await latestAccessCheck.current();
    return result.status === "unverified" || latestStillEdits.current(result);
  }, []);

  const granter = shareSenderLabel(view.sharerName, view.granterEmail);
  // The level this person last saw. Its Room and lists read their grants again under a new one.
  const seenAccess = useRef({ access, refreshed });
  useEffect(() => {
    const { access: before, refreshed: lastRefresh } = seenAccess.current;
    seenAccess.current.refreshed = refreshed;
    if (!access || access === before || membership || ended || damaged || editingNotReady) return;
    seenAccess.current.access = access;
    if (!before) return;
    listSince.current = Date.now();
    // A foreground refresh covers the new level, including when its completion and
    // the registry's access update land in the same commit.
    if (!refreshing && lastRefresh === refreshed) setRefreshed((n) => n + 1);
    const words = `${view.sharerName || granter} changed your access to ${LEVEL_WORDS[access]}.`;
    if (shareAccessRank(access) < shareAccessRank(before))
      showWarningNotice(words, { change: true, identity: "share-level-lowered" });
    else {
      clearIdentity("share-level-lowered");
      showSuccessNotice(words);
    }
  }, [
    access,
    refreshing,
    refreshed,
    membership,
    ended,
    damaged,
    editingNotReady,
    view.sharerName,
    granter,
    showWarningNotice,
    showSuccessNotice,
    clearIdentity,
  ]);
  const canReadSent =
    ready && !ended && !membership && !damaged && !otherAccount && !accountUnverified;
  const [sentRevision, setSentRevision] = useState(0);
  // A proposal receipt confirms submission only. The owner's answer can
  // change while this window is closed, so read it again on open and Refresh.
  const sent = useWorkspaceQuery(session, {
    key: JSON.stringify(["my-proposals", canReadSent, refreshed, sentRevision]),
    manual: !canReadSent,
    load: () => bridge().listMyShareChanges({ workspaceId }),
  });
  const proposals = canReadSent && !sent.error ? sent.value?.proposals : undefined;
  const newest = proposals?.length
    ? proposals.reduce((latest, row) => (row.createdAtMs > latest.createdAtMs ? row : latest))
    : undefined;
  const waiting = proposals?.filter((row) => row !== newest && row.state === "open").length ?? 0;
  const declined =
    proposals?.filter((row) => row !== newest && row.state === "declined").length ?? 0;
  const savedRevision = useRef(0);
  const [savedHere, setSavedHere] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const canSubmit = useRef(canSendChanges);
  canSubmit.current = canSendChanges;
  const [shareChangesSubmitting, setShareChangesSubmitting] = useState(false);
  const submittingShareChangesRef = useRef(false);
  const [shareChangesSkipped, setShareChangesSkipped] = useState<{
    message: string;
    outsideShare: number;
    morePending: boolean;
  } | null>(null);
  useEffect(() => {
    if (ended || damaged || otherAccount || !levelCanSend) {
      setShareChangesSkipped(null);
      setSavedHere(false);
      setUnconfirmed(false);
      clearIdentity(SEND_ROW);
    }
  }, [ended, damaged, otherAccount, levelCanSend, clearIdentity]);
  const sendShareChanges = useCallback(async () => {
    if (admission.superseded || submittingShareChangesRef.current) return;
    if (!canSubmit.current) {
      reportShellError(refusal, new Error(refusal));
      return;
    }
    submittingShareChangesRef.current = true;
    setShareChangesSubmitting(true);
    let attempted = false;
    try {
      if (!(await saveShareDrafts(workspaceId)))
        throw new Error("A file is still waiting to save.");
      if (admission.superseded || !canSubmit.current) return;
      const saved = savedRevision.current;
      attempted = true;
      const result = await bridge().submitShareChanges({ workspaceId });
      if (admission.superseded) return;
      if (result.capturedLocalChanges > 0) {
        await reloadFiles();
        if (admission.superseded) return;
        advanceReopenKey(workspaceId);
      }
      if (!canSubmit.current) return;
      if (!result.ok) throw new Error(result.errorMessage);
      setSentRevision((value) => value + 1);
      setUnconfirmed(false);
      clearIdentity(SEND_ROW);
      if (!result.morePending && !result.skippedOutsideShare && savedRevision.current === saved) {
        setSavedHere(false);
        clearKind("direct-write-stale", "direct-write-refused");
      }
      const skippedText = outsideMessage(result.skippedOutsideShare);
      const moreText = result.morePending
        ? "More changes are waiting. Choose Send changes again to propose all pending files."
        : null;
      const message = [skippedText, moreText].filter(Boolean).join(" ");
      setShareChangesSkipped(
        message
          ? { message, outsideShare: result.skippedOutsideShare, morePending: result.morePending }
          : null,
      );
      const sentText =
        result.submitted > 0
          ? `Sent ${result.submitted === 1 ? "1 change" : `${result.submitted} changes`} to ${granter} for review.`
          : null;
      if (message) {
        reportShellFailure({
          tone: "warning",
          identity: SEND_ROW,
          repeat: true,
          message: [sentText, message].filter(Boolean).join(" "),
        });
      } else {
        showSuccessNotice(sentText ?? "No file changes were submitted for review.");
      }
      void checkShareAccess.pull();
    } catch (error) {
      if (admission.superseded) return;
      if (!attempted) {
        reportShellError(
          "Nothing sent. Check the file that could not save.",
          error,
          null,
          undefined,
          SEND_ROW,
        );
        return;
      }
      void checkShareAccess();
      if (!canSubmit.current) return;
      setUnconfirmed(true);
      setShareChangesSkipped((previous) =>
        previous?.outsideShare
          ? { ...previous, message: outsideMessage(previous.outsideShare)!, morePending: false }
          : null,
      );
      clearIdentity(SEND_ROW);
      setSentRevision((value) => value + 1);
      reportShellError(
        "dohc could not confirm delivery. Check your proposals before sending again.",
        error,
        null,
        undefined,
        SEND_ROW,
      );
    } finally {
      submittingShareChangesRef.current = false;
      if (!admission.superseded) setShareChangesSubmitting(false);
    }
  }, [
    admission,
    clearIdentity,
    clearKind,
    refusal,
    workspaceId,
    reloadFiles,
    reportShellError,
    reportShellFailure,
    showSuccessNotice,
    granter,
    checkShareAccess,
  ]);
  useShareDirectWrites({
    workspaceId,
    sharedView: true,
    membership,
    workspaceName: workspaceName(workspace),
    enabled: levelCanSend,
    otherAccount,
    ready,
    ownerName: granter,
    refreshShareView,
    checkShareAccess: async () => {
      if (ended || membership) return "ended";
      if (!levelCanSend) return "changed";
      const result = await checkShareAccess();
      if (result.status === "unverified" || result.status === "needs-reopen") return "stale";
      if (result.status !== "current") return result.status;
      return result.access === "edit" ? "current" : "changed";
    },
    sendShareChanges,
    showNotice: notices.showDirectWriteNotice,
  });

  const [endedCopy, setEndedCopy] = useState<EndedCopyAction | null>(null);
  const reopenKey = useReopenKey(workspaceId);
  useEffect(() => watchLiveSessions(workspaceId), [workspaceId]);

  // Undo with focus on the viewer itself goes to the page it shows.
  useEffect(() => {
    const platform = bridge().platform;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      const command = matchesShortcut(event, "editor-undo", platform)
        ? "undo"
        : matchesShortcut(event, "editor-redo", platform)
          ? "redo"
          : null;
      if (command && forwardEditHistory(command, event.target)) event.preventDefault();
    };
    const menu = (["undo", "redo"] as const).map((command) => {
      const listener = (event: Event) => {
        if (!event.defaultPrevented && forwardEditHistory(command, event.target))
          event.preventDefault();
      };
      window.addEventListener(EDIT_HISTORY_EVENTS[command], listener);
      return () => window.removeEventListener(EDIT_HISTORY_EVENTS[command], listener);
    });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      for (const stop of menu) stop();
    };
  }, []);

  // Notices: this window's own, and what this computer keeps for it.
  // Only the sources every window has: a received share never files an
  // owned home's sent notices, share mounts or automation holds.
  const { update, crash, keptTyping } = useWindowNotices(workspaceId, {
    reportFailure: reportShellFailure,
    reportError: reportShellError,
    showSuccess: showSuccessNotice,
    clearKind,
    clearIdentity,
  });
  useAccessSavedNotice(workspaceId, view.accessSaved, reportShellFailure);
  const [showAccount, setShowAccount] = useState(false);
  const openAccount = useCallback(() => setShowAccount(true), []);
  const closeAccount = () => setShowAccount(false);
  const openManager = useCallback(() => {
    void bridge()
      .openWorkspaceManager()
      .catch((error: unknown) =>
        reportShellError("dohc could not open the workspace manager.", error, openManager),
      );
  }, [reportShellError]);
  useMenuCommandsWithoutWorkspace(reportShellError, update.run, openManager);
  useEffect(() => {
    let current = true;
    const recover = () =>
      void loadLiveDraftRecovery(workspaceId, () => current && !admission.superseded).catch(
        (error: unknown) => {
          if (current) reportShellError("dohc could not read set-aside edits.", error, recover);
        },
      );
    if (ready) recover();
    const stop = bridge().onLiveDraftRecoveryChanged((event) => {
      if (event.workspaceId === workspaceId) recover();
    });
    return () => {
      current = false;
      stop();
    };
  }, [ready, workspaceId, admission, reportShellError]);
  const recoveries = useAllOrphanedDrafts().some((row) => row.workspaceId === workspaceId);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [selectedTables, setSelectedTables] = useState<Record<string, string>>({});
  const [showCollectionSchema, setShowCollectionSchema] = useState(false);
  const [collectionViews, setCollectionViews] = useState<Record<string, string | null>>({});
  // Where a section link asked the open page to start. Each open replaces it.
  const [heading, setHeading] = useState<HeadingTarget | null>(null);
  // A share that holds a canvas folder opens on its canvas. Opening a file shows Files.
  const [showFiles, setShowFiles] = useState(false);
  const selectFile = useCallback((path: string, target?: HeadingTarget) => {
    setShowFiles(true);
    setSelected(path);
    setHeading(target ?? null);
    setShowCollectionSchema(false);
  }, []);
  const [openRequest, openNotices] = useState(0);
  const failedSaves = useDocumentSaveNotices({
    workspaceId,
    openRequest,
    onTextWritten: () => {
      savedRevision.current++;
      if (canSubmit.current) setSavedHere(true);
    },
    report: reportShellFailure,
    clear: clearIdentity,
    open: selectFile,
  });
  const showUnavailableChat = useCallback(() => {
    showWarningNotice("dohc cannot open chat messages from this shared view yet.");
  }, [showWarningNotice]);
  useWorkLinkOpener({
    workspaceId,
    workspaces: props.workspaces,
    enabled: ready,
    onOpenMessage: showUnavailableChat,
    onSwitchWorkspace: props.onSwitchWorkspace,
  });
  const activation = props.activation;
  const onActivationHandled = props.onActivationHandled;
  const handledActivationRef = useRef<number | null>(null);
  // What a Notice target opens here: a file of this share, inside this view,
  // or a warning that says why it cannot. Nothing opens in another workspace
  // from a shared view.
  const openTarget = useCallback(
    (target: NoticeTarget) => {
      if (target.to === "file") selectFile(target.path);
      else if (target.to === "collection") selectFile(collectionFile(target.path));
      else if (target.to === "folder") {
        setShowFiles(true);
        setFilter(target.path);
      } else if (target.to === "automation-controls") {
        if (target.sharedFile) {
          selectFile(target.sharedFile);
          showWarningNotice(
            "dohc cannot open automation controls from this shared view yet; opened its file instead.",
          );
        } else {
          showWarningNotice("dohc cannot open automation controls from this shared view yet.");
        }
      } else if (target.to === "chat" || target.to === "chat-channel") showUnavailableChat();
      else showWarningNotice("dohc cannot open this from this shared view yet.");
    },
    [selectFile, showUnavailableChat, showWarningNotice],
  );
  // A row opens what it is about when this view can open it; other rows
  // keep no target, so they offer no open.
  const workspaceErrors = useMemo<WorkspaceErrorNotice[]>(
    () =>
      noticeRows(
        notices.shellErrors,
        { kind: "shared", shareId: view.shareId ?? null },
        bridge().platform,
      ).map(({ target, ...row }) =>
        target && OPENS_HERE.has(target.to) ? { ...row, target } : row,
      ),
    [notices.shellErrors, view.shareId],
  );
  const openRowTarget = useCallback(
    async (target: NoticeTarget) => {
      openTarget(target);
      return null;
    },
    [openTarget],
  );
  useEffect(() => {
    if (!activation || handledActivationRef.current === activation.id) return;
    handledActivationRef.current = activation.id;
    openTarget(activation.target);
    onActivationHandled?.(activation.id);
  }, [activation, onActivationHandled, openTarget]);
  const allFiles = useMemo(
    () => [...(files.value?.files ?? [])].sort((a, b) => a.path.localeCompare(b.path)),
    [files.value],
  );
  // Only a canvas share opens on its canvas: not a membership, and not a share holding several.
  const canvasId = useMemo(() => {
    if (membership) return undefined;
    const ids = allFiles.flatMap((file) => markerId(file.path) ?? []);
    return ids.length === 1 ? ids[0] : undefined;
  }, [allFiles, membership]);
  const shown = filter
    ? allFiles.filter((file) => file.path.toLowerCase().includes(filter.toLowerCase()))
    : allFiles;
  const causes = useMemo<RefreshCauses>(
    () => ({
      ...NO_REFRESH_CAUSES,
      version: reopenKey,
      share: epoch,
      shareEditVerified: editVerified,
    }),
    [reopenKey, epoch, editVerified],
  );
  // Before any Collection control can queue a write. Keep this tied to
  // workspace-wide write reach (`canSendChanges`), never the currently selected
  // file, so clicking a read-only file never cancels queued edits in another
  // editable Collection.
  useLayoutEffect(() => {
    setCollectionFieldWriteAccess(workspaceId, canSendChanges ? null : refusal);
  }, [workspaceId, canSendChanges, refusal]);
  const rootWritable =
    !damaged &&
    !ended &&
    !membership &&
    !editingNotReady &&
    !otherAccount &&
    !accountUnverified &&
    (view.fileLevels && !learnedChangedAccess ? view.fileLevels.rootLevel === "edit" : writable);
  const editable = useCallback(
    (path: string): boolean => {
      if (damaged || ended || membership || editingNotReady || otherAccount || accountUnverified)
        return false;
      if (sharedCollectionLevel(view.collectionFolders ?? [], path, "edit") === "view")
        return false;
      if (view.fileLevels && !learnedChangedAccess) {
        return levelAtPath(view.fileLevels, path) === "edit";
      }
      return writable;
    },
    [
      damaged,
      ended,
      membership,
      editingNotReady,
      otherAccount,
      accountUnverified,
      view.collectionFolders,
      view.fileLevels,
      learnedChangedAccess,
      writable,
    ],
  );
  // A canvas's layout file changes only through the server, a widget at a time.
  const pathWritable = useCallback((path: string) => !markerId(path) && editable(path), [editable]);
  const allowsFor = useCallback(
    (path: string) => pathAllows({ shareView: true, shareViewWritable: pathWritable(path) }, path),
    [pathWritable],
  );
  // A list this canvas share includes: its records take the share's level, and
  // its definition is the owner's.
  const isIncludedList = (path: string | null) => {
    const folder = path === null ? null : documentCollectionFolder(path);
    return folder !== null && view.collectionFolders?.includes(folder) === true;
  };
  const onCanvas = canvasId !== undefined && !showFiles;
  const selectedWritable = selected ? pathWritable(selected) : rootWritable;
  const recordsWritable = onCanvas || isIncludedList(selected) ? rootWritable : selectedWritable;
  // A copy left from a membership says why it only reads where Edit would be.
  // A received share's banner already says it.
  const mark = membership ? ENDED_MEMBERSHIP_MARK : null;
  const selectedRefusal =
    canSendChanges && !selectedWritable
      ? selected && markerId(selected)
        ? "To arrange this canvas, move its widgets in Canvas."
        : isIncludedList(selected)
          ? "Only the owner can change how this list is set up."
          : "This folder is view-only."
      : refusal;
  const recordsRefusal = recordsWritable === selectedWritable ? selectedRefusal : refusal;
  const allows = selected ? allowsFor(selected) : null;
  const collectionFolder = selected ? documentCollectionFolder(selected) : null;
  const collectionLineage = useCollectionWriteLineage(workspaceId);
  const listed = datasets.value?.kind === "list" ? datasets.value.datasets : NO_LISTS;
  // What the server last said each list gives this person, to tell when that changes.
  const listGrants = useMemo(
    () => new Map(listed.map((list) => [list.datasetId, listGrant(list)])),
    [listed],
  );
  const dataset =
    selected && isDatasetDescriptor(selected)
      ? listed.find((entry) => entry.datasetPath === selected)
      : undefined;
  const table =
    dataset && selected
      ? (dataset.tables.find((entry) => entry.tableId === selectedTables[selected]) ??
        dataset.tables[0])
      : undefined;
  const report = useCallback(
    (fallback: string, error: unknown, retry?: (() => void) | null, identity?: string) =>
      reportShellError(fallback, error, retry ?? null, undefined, identity),
    [reportShellError],
  );
  // On the canvas and in Files alike, a shared list's changes report here. They go only at Edit:
  // below it, the server runs none, whatever the list itself was shared with.
  useCanvasListChanges(workspaceId, ready && writable, {
    reportError: reportShellError,
    clearIdentity,
    showSuccess: showSuccessNotice,
  });
  const createCollectionRecord = useCreateCollectionRecord({
    workspaceId,
    files: allFiles,
    folders: files.value?.folders,
    onOpenPath: selectFile,
    onRefreshFiles: reloadFiles,
    report,
    isShareView: true,
    shareViewWritable: recordsWritable,
    shareWriteRefusal: recordsRefusal,
    checkShareAccess,
  });

  const collectionPage = (folder: string, onList: boolean) => (
    <Suspense fallback={null}>
      <LazyCollectionPage
        key={`${workspaceId}:${folder}:${collectionLineage}:${reopenKey}`}
        workspaceId={workspaceId}
        collectionPath={folder}
        readOnly={
          onList
            ? !recordsWritable
            : !allowsFor(`${folder}/${SHARED_COLLECTION_DEFINITION}`).editable
        }
        recordsOnly={onList}
        receivedShare
        canSendChanges={canSendChanges}
        accessEnded={ended}
        writeRefusal={onList ? recordsRefusal : selectedRefusal}
        activeViewName={collectionViews[folder] ?? null}
        onActiveViewChange={(viewName) =>
          setCollectionViews((current) => ({ ...current, [folder]: viewName }))
        }
        onNewRecord={createCollectionRecord}
        onOpenRecord={selectFile}
        onOpenFile={selectFile}
        onOpenScheduleSettings={NOOP}
        onError={report}
        onNotice={(message, undo) => void showSuccessNotice(message, undo)}
        automationFocus={null}
        onAutomationFocused={NOOP}
      />
    </Suspense>
  );

  // A share of one saved version holds its files as they were saved and none
  // of their comments. Edit keeps its own words beside Send changes.
  const savedVersion = view.savedVersion === true;
  const savedReadOnly = savedVersion && access !== "edit";
  const status = membership
    ? ENDED_MEMBERSHIP_MARK.title
    : ended
      ? `This share was ended${view.granterEmail ? ` by ${view.granterEmail}` : ""}. Your copy stays readable but will not update anymore.`
      : damaged
        ? refusal
        : otherAccount
          ? levelWritable || levelCanSend
            ? `${refusal} This copy is read-only until that account signs in.`
            : refusal
          : editingNotReady
            ? SHARE_EDITING_NOT_READY_MESSAGE
            : writable
              ? `Shared view from ${granter}. ${DELIVERY}`
              : access === "comment" && !savedVersion
                ? `Shared view from ${granter}. You can comment. Ask ${view.granterEmail ?? "the owner"} for changes.`
                : `Shared view from ${granter}, read-only. Ask ${view.granterEmail ?? "the owner"} for changes.`;
  const skipLines = skipped ? shareSkipNoticeLines(skipped, view.granterEmail) : [];

  const shownView = (
    <ShellErrorReporter.Provider value={reportShellFailure}>
      <ShellNoticeClear.Provider value={clearIdentity}>
        <CollectionFieldMarksProvider workspaceId={workspaceId}>
          <div
            className="flex h-screen flex-col bg-bg"
            data-testid="shared-workspace-view"
            data-ready={ready ? "true" : "false"}
          >
            <div className="app-chrome">
              <Titlebar
                workspace={workspace}
                workspaces={props.workspaces}
                onManageWorkspaces={openManager}
                {...(membership ? { level: ENDED_MEMBERSHIP_MARK.label } : {})}
                update={<TitlebarUpdateButton update={update} />}
              />
            </div>
            <div
              data-testid="shared-view-banner"
              data-ended={ended || undefined}
              data-access={access ?? "unknown"}
              className={`flex min-h-8 flex-wrap items-center gap-2 border-b border-line px-3 text-[12px] ${ended || damaged ? "bg-warning/10 text-warning" : "bg-panel text-muted"}`}
            >
              {membership ? <JoinedWorkspaceMark /> : null}
              {view.subjectName ? (
                <span className="max-w-64 truncate font-medium">{view.subjectName}</span>
              ) : null}
              {access && !damaged ? (
                <span className="rounded bg-panel-2 px-1.5 py-0.5 text-ink">
                  {savedReadOnly
                    ? "Saved version"
                    : membership || otherAccount
                      ? "Read-only"
                      : LEVEL_WORDS[access]}
                </span>
              ) : null}
              <span id="share-delivery" className="min-w-40 flex-1">
                {status}
              </span>
              {otherAccount ? (
                <SecondaryButton size="compact" onClick={openAccount}>
                  Switch account
                </SecondaryButton>
              ) : null}
              {excluded.length > 0 ? (
                <span className="text-warning">{shareUnjournalableNotice(excluded)}</span>
              ) : null}
              {skipLines.map((line) => (
                <span key={line.kind} title={line.detail} className="text-warning">
                  {line.text}
                </span>
              ))}
              {skipped ? (
                <button
                  type="button"
                  className="rounded px-1 hover:text-ink"
                  onClick={() => {
                    const { generation } = skipped;
                    setDismissedGeneration(generation);
                    void bridge()
                      .dismissShareSkips({ workspaceId, generation })
                      .then(() => props.refreshWorkspaceRegistry())
                      .catch((error: unknown) => {
                        if (admission.superseded) return;
                        setDismissedGeneration((current) =>
                          current === generation ? null : current,
                        );
                        reportShellError("dohc could not dismiss the warning.", error);
                      });
                  }}
                >
                  Dismiss
                </button>
              ) : null}
              {canSendChanges && (failedSaves || savedHere || unconfirmed) ? (
                <span role="status" className="text-warning">
                  {failedSaves ? (
                    <button type="button" onClick={() => openNotices((request) => request + 1)}>
                      File save failed. Check Notices.
                    </button>
                  ) : null}
                  {savedHere && !failedSaves ? " File saved on this computer." : null}
                  {unconfirmed ? " Delivery unconfirmed. Check before sending again." : null}
                </span>
              ) : null}
              {canReadSent && hadEdit.current && sent.error ? (
                <button type="button" className="text-warning" onClick={() => void sent.retry()}>
                  Couldn’t check proposals. Try again
                </button>
              ) : newest ? (
                <span role="status">
                  Latest proposal ({formatDayClock(newest.createdAtMs)}) {proposalOutcome(newest)}.
                  {waiting > 0 ? ` ${waiting} waiting for review.` : null}
                  {declined > 0
                    ? ` ${declined} earlier ${declined === 1 ? "proposal" : "proposals"} with declined files.`
                    : null}
                </span>
              ) : null}
              {canSendChanges && shareChangesSkipped ? (
                <span
                  data-testid="share-changes-skipped"
                  data-skipped={shareChangesSkipped.outsideShare || undefined}
                  data-more-pending={shareChangesSkipped.morePending || undefined}
                  className="text-warning"
                >
                  {shareChangesSkipped.message}
                </span>
              ) : null}
              {canSendChanges ? (
                <SecondaryButton
                  data-testid="shared-view-send-changes"
                  aria-describedby="share-delivery"
                  disabled={!ready || shareChangesSubmitting}
                  onClick={() => void sendShareChanges()}
                >
                  {shareChangesSubmitting ? "Sending…" : "Send changes"}
                </SecondaryButton>
              ) : null}
              {live && !otherAccount && !accountUnverified && view.personalApps ? (
                <YourApps
                  workspaceId={workspaceId}
                  owner={canSendChanges && view.canOfferApps ? granter : null}
                  disabled={!ready}
                  onChanged={() => setSentRevision((value) => value + 1)}
                  showSuccess={showSuccessNotice}
                  reportError={reportShellError}
                  sentNotices={props.sentNotices}
                  report={reportShellFailure}
                  clear={clearIdentity}
                />
              ) : null}
              {!ended && !damaged ? (
                <SecondaryButton
                  className="inline-flex items-center gap-1.5"
                  disabled={!ready || refreshing}
                  onClick={() => void refreshShareView()}
                >
                  <RefreshCw size={12} aria-hidden className={refreshing ? "animate-spin" : ""} />
                  Refresh
                </SecondaryButton>
              ) : null}
              {ended && !damaged
                ? (["keep", "trash"] as const).map((action) => (
                    <SecondaryButton
                      key={action}
                      data-testid={`ended-copy-${action}`}
                      onClick={() => setEndedCopy(action)}
                    >
                      {ENDED_COPY_LABELS[action]}
                    </SecondaryButton>
                  ))
                : null}
              <SecondaryButton onClick={openManager}>Open another workspace</SecondaryButton>
            </div>
            {endedCopy ? (
              <EndedCopyDialog
                workspace={workspace}
                action={endedCopy}
                onClose={() => setEndedCopy(null)}
                onDone={async () => {
                  setEndedCopy(null);
                  await props.refreshWorkspaceRegistry();
                }}
              />
            ) : null}
            {ready && canvasId ? (
              <div
                role="tablist"
                aria-label="Show"
                className="flex shrink-0 items-center gap-1 border-b border-line px-3 py-1.5 text-[12px]"
              >
                {[false, true].map((files) => (
                  <button
                    key={String(files)}
                    type="button"
                    role="tab"
                    aria-selected={showFiles === files}
                    onClick={() => setShowFiles(files)}
                    className={`rounded px-2 py-0.5 transition-colors ${showFiles === files ? "bg-selected font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}
                  >
                    {files ? "Files" : "Canvas"}
                  </button>
                ))}
              </div>
            ) : null}
            {open.error || blocked ? (
              <WorkspaceOpenFailure
                workspace={workspace}
                failure={blocked && !open.error ? blocked : workspaceOpenFailureFor(open.error)}
                retry={() => void open.retry()}
                refreshWorkspaceRegistry={props.refreshWorkspaceRegistry}
                report={reportShellError}
                privacy={notices.privacySettingsAction}
                manage={openManager}
              />
            ) : !ready ? (
              <div role="status" className="m-auto text-[13px] text-muted">
                Opening {workspaceName(workspace)}…
              </div>
            ) : canvasId && !showFiles ? (
              <SharedCanvas
                onSwitchAccount={openAccount}
                key={canvasId}
                workspaceId={workspaceId}
                canvasId={canvasId}
                viewer={savedVersion || otherAccount || !accountKnown ? null : view.recipientUserId}
                files={allFiles}
                folders={files.value?.folders ?? NO_FOLDERS}
                revision={reopenKey + epoch}
                refreshing={refreshing}
                hasEdit={levelWritable}
                checks={reopenKey + refreshed + signIns + looked}
                listRevision={refreshed + signIns}
                listSince={listSince.current}
                looked={looked}
                signedIn={cloud.value?.connected !== false && !otherAccount}
                listGrants={listGrants}
                roomChecks={roomChecks}
                refreshCauses={causes}
                accessEnded={ended}
                allowsFor={allowsFor}
                canPlay={
                  live &&
                  !changing &&
                  !cloud.pending &&
                  !accountUnverified &&
                  !otherAccount &&
                  !files.error
                }
                canArrange={!view.savedVersion && editable(marker(canvasId))}
                pull={pullQuietly}
                onOpenFile={selectFile}
                collectionFolders={view.collectionFolders ?? NO_FOLDERS}
                renderCollection={(folder) => collectionPage(folder, true)}
                report={report}
                notice={showSuccessNotice}
              />
            ) : (
              <div className="flex min-h-0 flex-1">
                <nav
                  aria-label="Shared files"
                  className="flex w-64 shrink-0 flex-col border-r border-line"
                >
                  {/* An active filter keeps its input, even when fewer files remain. */}
                  {allFiles.length > 15 || filter !== "" ? (
                    <input
                      type="search"
                      aria-label="Filter files"
                      placeholder="Filter files"
                      value={filter}
                      onChange={(event) => setFilter(event.target.value)}
                      className="m-2 rounded border border-line bg-bg px-2 py-1 text-[13px]"
                    />
                  ) : null}
                  <ul className="min-h-0 flex-1 overflow-y-auto py-1">
                    {shown.map((file) => (
                      <li key={file.path}>
                        <button
                          type="button"
                          aria-current={file.path === selected || undefined}
                          onClick={() => selectFile(file.path)}
                          className={`block w-full truncate px-3 py-1 text-left text-[13px] ${file.path === selected ? "bg-selected text-ink" : "text-muted hover:bg-hover"}`}
                        >
                          {file.path}
                        </button>
                      </li>
                    ))}
                  </ul>
                </nav>
                <section
                  data-editor-group-id="shared"
                  tabIndex={-1}
                  className="flex min-w-0 flex-1 flex-col"
                >
                  {!selected || !allows ? (
                    <p className="m-auto text-[13px] text-muted">Choose a file to open it.</p>
                  ) : dataset && table ? (
                    <AccountGate>
                      {dataset.tables.length > 1 ? (
                        <div
                          role="tablist"
                          aria-label="Tables"
                          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-3 py-1.5 text-[12px]"
                        >
                          {dataset.tables.map((entry) => {
                            const active = entry.tableId === table.tableId;
                            return (
                              <button
                                key={entry.tableId}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() =>
                                  setSelectedTables((current) => ({
                                    ...current,
                                    [selected]: entry.tableId,
                                  }))
                                }
                                className={`rounded px-2 py-0.5 transition-colors ${active ? "bg-selected font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}
                              >
                                {entry.name || entry.tableId}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                        <Suspense fallback={null}>
                          <LazyTransactionalCollection
                            key={`${workspaceId}:${selected}:${table.tableId}`}
                            workspaceId={workspaceId}
                            datasetPath={selected}
                            tableId={table.tableId}
                            role="member"
                            onError={(fallback, error, retry, identity, quiet, onDismiss) =>
                              reportShellError(
                                fallback,
                                error,
                                retry ?? null,
                                undefined,
                                identity,
                                quiet,
                                onDismiss,
                              )
                            }
                            onSettled={clearIdentity}
                            onNotice={(message, undo, options) =>
                              void showSuccessNotice(
                                message,
                                undo,
                                undefined,
                                undefined,
                                undefined,
                                options?.identity,
                                options?.onDismiss,
                              )
                            }
                            onOpenFile={selectFile}
                            onOpenScheduleSettings={NOOP}
                            onFormCreated={() => void reloadFiles()}
                          />
                        </Suspense>
                      </div>
                    </AccountGate>
                  ) : collectionFolder !== null ? (
                    <>
                      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-1.5 text-[12px] text-muted">
                        <span className="truncate">{selected}</span>
                        <SecondaryButton
                          size="row"
                          onClick={() => setShowCollectionSchema((current) => !current)}
                        >
                          {showCollectionSchema ? "Collection view" : "View schema"}
                        </SecondaryButton>
                      </div>
                      {!showCollectionSchema ? (
                        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                          {collectionPage(collectionFolder, isIncludedList(selected))}
                        </div>
                      ) : (
                        <FileInspector
                          key={`${workspaceId}:${selected}`}
                          workspaceId={workspaceId}
                          path={selected}
                          allows={allows}
                          refreshCauses={causes}
                          accessEnded={ended}
                          autoFocus={false}
                          onOpenPath={selectFile}
                          {...(heading ? { headingTarget: heading } : {})}
                          levelMark={mark}
                          onSwitchAccount={openAccount}
                          onButtonError={report}
                          onButtonNotice={showSuccessNotice}
                        />
                      )}
                    </>
                  ) : (
                    // The file's comments, as on the owner's canvas, except in a
                    // saved version. Main and the relay decide who may write them.
                    <FileWithCommentsUnlessSaved
                      key={`${workspaceId}:${selected}`}
                      savedVersion={savedVersion}
                      workspaceId={workspaceId}
                      path={selected}
                      report={report}
                      onOpenPath={selectFile}
                    >
                      <FileInspector
                        workspaceId={workspaceId}
                        path={selected}
                        allows={allows}
                        refreshCauses={causes}
                        accessEnded={ended}
                        autoFocus={false}
                        onOpenPath={selectFile}
                        {...(heading ? { headingTarget: heading } : {})}
                        levelMark={mark}
                        onSwitchAccount={openAccount}
                        onButtonError={report}
                        onButtonNotice={showSuccessNotice}
                      />
                    </FileWithCommentsUnlessSaved>
                  )}
                </section>
              </div>
            )}
            {openRequest > 0 ||
            workspaceErrors.length > 0 ||
            recoveries ||
            crash.crashReport ||
            keptTyping.keptTyping.length > 0 ? (
              <div data-testid="shared-view-notices" className="fixed bottom-2 right-3 z-30">
                <NoticeCenter
                  workspaceId={workspaceId}
                  openRequest={openRequest}
                  host="corner"
                  activeAgentRun={null}
                  onOpenHistory={NOOP}
                  onOpenTarget={openRowTarget}
                  workspaceErrors={workspaceErrors}
                  onRetryWorkspaceError={notices.retryShellError}
                  onWorkspaceErrorAction={notices.runShellErrorAction}
                  onHideWorkspaceError={notices.hideShellError}
                  onDismissWorkspaceError={notices.dismissShellError}
                  {...crash}
                  keptTyping={keptTyping.keptTyping}
                  onDismissKeptTyping={keptTyping.dismiss}
                />
              </div>
            ) : null}
            {keptVersions ? (
              <KeptVersionsDialog
                session={session}
                workspaceId={workspaceId}
                edits={keptVersions}
                onClose={() => setKeptVersions(null)}
              />
            ) : null}
            <ExternalLinkConfirm workspaceId={workspaceId} alwaysConfirm />
          </div>
        </CollectionFieldMarksProvider>
        {showAccount ? (
          <Overlay onClose={closeAccount} panelProps={dialogPanel("Sync and sharing")}>
            <DialogBoundary onClose={closeAccount}>
              <LazyCloudLogin onClose={closeAccount} onConnected={closeAccount} />
            </DialogBoundary>
          </Overlay>
        ) : null}
      </ShellNoticeClear.Provider>
    </ShellErrorReporter.Provider>
  );
  return <ShareEditStands.Provider value={editStands}>{shownView}</ShareEditStands.Provider>;
}
