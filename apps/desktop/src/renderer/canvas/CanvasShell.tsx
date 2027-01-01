import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { DohcMark } from "@dohc/brand";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRightFromLine,
  Images,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Copy,
  Menu as MenuIcon,
  Files,
  FolderOpen,
  Globe,
  History,
  Layers,
  KeyRound,
  LockKeyhole,
  Map as MapIcon,
  Link2,
  SquarePen,
  LayoutGrid,
  FileQuestion,
  FileText,
  GitFork,
  MessageCircle,
  Moon,
  PenLine,
  Play,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Settings2,
  Shield,
  Sun,
  Monitor,
  X,
  AppWindow,
  Table2,
  Rows2,
  Waypoints,
  Palette,
  UserPlus,
  Trash2,
  RotateCcw,
  ScanSearch,
  Zap,
} from "lucide-react";
import {
  ENGINE_STORE_BACKUP_DIR,
  engineStoreRefusalRecovery,
  engineStoreRefusalSentence,
} from "../../ipc/bridgeConstants";
import type {
  BrowserViewEvent,
  CanvasThreadLink,
  DesktopUserSettingsResult,
  LargeFileSync,
  LargeFileSyncResult,
  WorkspaceFileEntry,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import type { NoticeTarget } from "../../notices/noticeTarget";
import { z } from "zod";
import { canvasNumberKey } from "../../shortcuts/canvasNumberKey";
import { bridge } from "../bridge";
import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import {
  isUnanswered,
  isWorkFileRefused,
  isWorkspaceUpdatingError,
  readError,
} from "../../ipc/errorWords";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import { deferCalendarDate } from "../collections/calendarDateChoice";
import { useFieldRemovalBlocker } from "../fieldRemoval";
import {
  keepSeenCanvases,
  seenAs,
  seenHome,
  seenCanvas,
  seenOrStandIn,
  useSeenCanvas,
  useStandIns,
} from "./seen";
import { compareClosedPages, SeenGone } from "./seenFile";
import { readLocal, recoveryLayout, useCanvasLayouts } from "./useCanvasLayouts";
import { isComposingKey } from "../ui/keys";
import { Menu, type MenuEntry } from "../ui/Menu";
import { closeTopMenu, useDismiss } from "../ui/useDismiss";
import { ErrorBoundary } from "../ErrorBoundary";
import { preloadableDialog } from "../DialogBoundary";
import { dialogPanel, Overlay } from "../Overlay";
import { useFocusReturn } from "../ui/focusReturn";
import { hasBlockingModal, NOT_COLOR_ROW } from "../modalFocus";
import { openExistingFolder } from "../NewWorkspaceCard";
import { isUntitledPage } from "../workbench/new-file-name";
import { type HeadingTarget, type PageEditor, type ScrollTarget } from "../MarkdownView";
import { basenameOf, isDatasetDescriptor, isHtmlPath } from "../path";
import { refuse } from "../reducedMotion";
import { setExtraToolsOn, useExtraTools } from "../extraTools";
import { playSound, setSoundOn, soundOn } from "../sound";
import { isWorkspaceVisibilityPolicyPath, MAX_MISSING_WIDGETS } from "../../ipc/bridgeContract";
import { missingFileNote } from "./largeFileSyncWords";
import { foldCase } from "../workbench/quick-open-rank";
import type { AccountDeletion } from "../shell/useAccountDeletion";
import type { SentNotices } from "../shell/useSentNotices";
import { WorkspaceOpenFailure, workspaceOpenFailureFor } from "../WorkspaceOpenFailure";
import { ShellNoticeClear } from "../shell/useShellError";
import {
  addNoticeIdentity,
  sourceName,
  useCanvasReport,
  useSourcesOpening,
  widgetHeading,
} from "./canvasReport";
import { reportLeftBehind } from "./canvasNewList";
import { type ChatThreadReads, useChatThreadReads } from "../workbench/chatThreadView";
import { agentAsksInRoom } from "./roomQuestion";
import { PendingSendNotices } from "../workbench/pendingSends";
import { useRevisionChange } from "../workspace/useRevisionChange";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useCanvasFiles } from "./useCanvasFiles";
import { useWorkspaceSession, WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasRuntimeHost, type CanvasRuntimeHandle } from "./CanvasRuntimeHost";
import {
  CanvasFooter,
  CanvasActivity,
  CanvasStyle,
  createMarkdown,
  passageHolds,
  pasteOnCanvas,
  looksLikeCells,
  type QuickSection,
  palette,
} from "./CanvasFooter";
import {
  NeedsYou,
  type NeedsYouStore,
  type NeedsYouHome,
  useNeedsYouStore,
} from "./needsYou/NeedsYou";
import { QuestionGuide, type Visit } from "./needsYou/QuestionGuide";
import { nextQuestion } from "./needsYou/questionDirections";
import { RoomAnswer, DecisionWidget } from "./needsYou/NeedsYouCards";
import type { WaitingQuestion } from "./needsYou/needsYouStack";
import { AgentLightsContext } from "./AgentLight";
import { useSparks } from "./widgetSpark";
import type { AgentLights } from "./agentLights";
import { createAgentWatch } from "./agentWatch";
import { CanvasFileIcon } from "./CanvasArtwork";
import { CanvasFileSets, type FileSetView } from "./CanvasFileSets";
import { applyLineUp, type FileSets } from "./fileSets";
import { StartWithFiles, startingFile } from "./StartWithFiles";
import { fileDetails, insideFolders } from "./fileScope";
import { CanvasThread, CanvasThreadPicker, type ThreadDrafts } from "./CanvasThreads";
import { CollectionFieldMarksProvider } from "../collections/collectionFieldMarks";
import { MessageDeleteRole } from "../workbench/messageDelete";
import { MessageLinks, useMessageLinkMaker } from "../workbench/messageLinks";
import { LastRowsProvider } from "../lastRows";
import {
  settlePreviousWorkspace,
  useCollectionWritesBlockingAdmission,
} from "../collections/recordFieldWrites";
import { useCanvasListChanges } from "./canvasListChanges";
import { CanvasLive, type OpenAppRequest } from "./CanvasLive";
import { CanvasBrowser } from "./CanvasBrowser";
import { cleanStartPageUrl } from "./browserUrl";
import {
  addAnswerToRoom,
  appendWorkToRoom,
  canLinkInRoom,
  agentOff,
  CanvasRoom,
  EarlierChats,
  EarlierChatsButton,
  RoomAgents,
  roomAnswers,
} from "./CanvasRoom";
import { workspaceName } from "../Titlebar";
import { useWindowFullScreen } from "../windowFullScreen";
import { inkPath } from "../../canvasFolder";
import { backgroundPictureUrl, CanvasBackground } from "./CanvasBackground";
import { CanvasFileRevision } from "./BoardPicture";
import { copyCanvasBackground } from "./copyCanvasBackground";
import {
  canvasHears,
  CanvasStage,
  type CanvasPosition,
  type CanvasStageHandle,
} from "./CanvasStage";
import { CanvasZoom } from "./CanvasZoom";
import { CanvasUpdates } from "./CanvasUpdates";
import { isPlayable, type PlayEdge } from "./canvasPlayModel";
import { canPack, type PlacedFile } from "./storyFiles";
import type { BoardList } from "./boardList";
import { ownedPage } from "./timeLens";
import { canCompareImages } from "./canvasImageCompareModel";
import { isWallPicture, replacePicture } from "./pictureWall";
import { AskInRoom } from "../editor/askInRoom";
import { CopyForProject } from "../editor/copyForProject";
import { importCanvasFiles } from "./canvasImport";
import { CanvasFile, FileWidget } from "./CanvasFile";
import { IntakeDeliveryMonitor } from "./intakeDeliveryMonitor";
import {
  LazyCanvasAdd,
  LazyCanvasNextRound,
  LazyCanvasRehearsal,
  LazyRehearsalReview,
  LazyCanvasTablePaste,
  LazyCanvasMakeBoard,
  LazyStoryExport,
  LazyCanvasAgents,
  LazyCanvasData,
  LazyCanvasHistory,
  LazyCanvasPlay,
  LazyCanvasStory,
  LazyCanvasTakes,
  LazyCanvasImageCompare,
  LazyCanvasPictureWall,
  LazyCanvasTimeLens,
  LazyCanvasPublish,
  LazyCanvasSyncedPublishedApps,
  LazyOwnerAppReviewDialog,
  LazyReportsPrivacyContent,
  LazyScheduleHostRow,
  LazyWorkspaceSecretsSettings,
  LazyWorkspaceWebhooksSettings,
} from "./lazyModals";
import type { Round } from "./nextRound";
import { Rehearsal, rehearsalKey } from "./rehearsalLink";
import {
  canvasFolder,
  createCanvas,
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  loadHome,
  markerId,
  newCanvas,
  referenceFor,
  threadsOn,
  activityMovesSources,
  listHistoryCards,
  resolveCardsReporting,
  OccupiedFolder,
  Layout,
  workReferences,
  type CanvasRecord,
} from "./canvasStore";
import {
  canvasBackground,
  starterTitle,
  decisionOn,
  isDecisionCard,
  placeDecision,
  type DecisionCard,
} from "@dohc/workspace-contracts/canvas";
import { browserCardSource, isMain, type Card } from "../../canvasLayout";
import type {
  Bounds,
  CanvasContext,
  Camera,
  Move,
  MoveInput,
  Placement,
  Point,
  Source,
  TypeAheadHold,
} from "./types";
import {
  createCanvasUndo,
  type CanvasUndo,
  type SavedThreads,
  type Side,
  type Step,
  type ThreadChange,
} from "./canvasUndo";
import { onEditHistory } from "../editHistory";
import type { EditHistoryCommand } from "../../ipc/channels";
import {
  appKey,
  changeView,
  moveCards,
  nextZ,
  onNewestPage,
  overlaps,
  placeCards,
  placement,
  removeCard,
  restoreCard,
  sameBounds,
  startView,
  appVersion,
} from "./canvasPlacement";
import { sameStringList } from "./canvasPages";
import {
  beside,
  enclosingBounds,
  freeSpace,
  tidyCards,
  tidySome,
  viewport,
  world,
} from "./stageGeometry";
import {
  endTypeAhead,
  holdFirstWords,
  holdTypeAhead,
  isTypingAhead,
  refuseTypeAhead,
  takeTypeAhead,
} from "./typeAhead";
import "./shell.css";

const LazyHomeMap = preloadableDialog(
  () => import("./HomeMap").then((mod) => mod.HomeMap),
  "Home map",
);

type CanvasActions = Required<
  Pick<CanvasContext, "openSettings" | "openChat" | "changeView" | "refuseAdd">
> & {
  // Answers once it has placed what it could.
  open: (...args: Parameters<CanvasContext["open"]>) => Promise<void>;
};

type HomeContext = Omit<
  CanvasContext,
  keyof CanvasActions | "channel" | "folder" | "title" | "directOpen" | "placeLater"
>;

type Props = {
  accountDeletion: AccountDeletion;
  sentNotices?: SentNotices;
  refreshWorkspaceRegistry: () => Promise<WorkspaceSummary[]>;
  onUserSettingsChange?: (result: DesktopUserSettingsResult) => void;
  onSwitchWorkspace: (workspace: WorkspaceSummary, target?: NoticeTarget) => void;
  activation?: { id: number; target: NoticeTarget | "first-canvas" };
  onActivationHandled?: (id: number) => void;
  workspace: WorkspaceSummary;
  settings: DesktopUserSettingsResult | null;
  workspaces: WorkspaceSummary[];
};
const SETTINGS_ROWS = [
  { page: "agents", label: "Agents", Icon: Settings2 },
  { page: "automations", label: "Automations", Icon: Zap },
  { page: "secrets", label: "Secrets", Icon: KeyRound },
  { page: "publish", label: "Published apps", Icon: AppWindow },
  { page: "sync", label: "Sync and sharing", Icon: Cloud },
  { page: "privacy", label: "Privacy", Icon: Shield },
] as const;

type Sheet =
  | "start-with-files"
  | "next-round"
  | "rehearse"
  | "review-rehearsal"
  | "link-thread"
  | "new-thread"
  | {
      action: "paste";
      canvas: string;
      text: string;
      files: File[];
      table?: { at?: Point; versionEpoch?: number };
    }
  | { action: "rename" | "style"; canvas: string }
  | "settings"
  | "agents"
  | "add-agent"
  | "earlier"
  | "add"
  | "find"
  | "map"
  | "history"
  | "records"
  | "connections"
  | "publish"
  | "file";
// Only this device needs the source to finish copying its style and background.
// Plain creations and older pending copies stored the layout by itself.
type Creation = { plan: Layout; sourceId?: string; remaining?: number };
const Creation = z.union([
  Layout.transform((plan): Creation => ({ plan })),
  z.object({ plan: Layout, sourceId: z.uuid() }),
  z.object({ plan: Layout, remaining: z.number().int().positive() }),
]);

const Preferences = z.object({
  current: z.uuid().optional(),
  wheelZoom: z.boolean().optional(),
  styles: z.record(z.uuid(), z.enum(palette)).optional(),
  // Canvases showing their style here instead of their own background.
  plain: z.array(z.uuid()).optional(),
  order: z.array(z.uuid()).optional(),
  pinned: z.array(z.uuid()),
  settled: z.array(z.uuid()),
});
const CameraState = z.object({
  center: z.object({ x: z.number(), y: z.number() }),
  zoom: z.number().min(0.1).max(3),
});
type View = { key: string; canvas: string; kind: "app" | "browser" };

function cardSource(card: Card, sources: ReadonlyMap<string, Source>): Source | undefined {
  if (isBrowserCard(card)) return browserCardSource(card);
  return card.reference === "room" ? { kind: "room" } : sources.get(card.reference);
}

// A widget can point at another note later, so what a note calls itself is kept for this one alone.
const noteKey = (key: string, path: string) => key + "/" + path;
function cardHeading(
  source: Source,
  key: string,
  running: boolean,
  names: Readonly<Record<string, string>>,
) {
  // A note whose file nobody named goes by its page title or first line. The file keeps its name.
  if (source.kind === "file")
    return (
      (isUntitledPage(source.path) && names[noteKey(key, source.path)]) ||
      fileDisplayName(source.path)
    );
  const title = names[key];
  // Relinking keeps the card ID, so its last reported title can belong to another app.
  if (!running && source.kind === "app") return sourceName(source);
  return widgetHeading(source, !running && source.kind === "browser" ? undefined : title);
}
const widgetCount = ({ cards }: Layout) =>
  cards.length === 1 ? "1 widget" : cards.length + " widgets";
const toggle = (ids: string[], id: string) =>
  ids.includes(id) ? ids.filter((i) => i !== id) : [id, ...ids];
// Settling stops no agent, so it says what goes on out of sight. One agent can
// work and wait at once, so nothing here counts them.
function settledWords({ working, waiting }: { working: boolean; waiting: boolean }) {
  if (working && waiting)
    return "Canvas settled. Work is still going on there, and an agent is waiting for you.";
  if (working) return "Canvas settled. An agent is still working there.";
  if (waiting) return "Canvas settled. An agent there is waiting for you.";
  return "Canvas settled.";
}
const desktopCard = (card: Card) => isKnownCard(card) || isDecisionCard(card);
const blankCamera = { x: 0, y: 0, zoom: 1 };
function starterLayout(records: CanvasRecord[], source?: Layout): Layout {
  const title = starterTitle(
    records.map(({ layout }) => layout.title),
    source?.title,
  );
  if (source)
    return {
      ...newCanvas("Canvas"),
      title,
      // Comparisons belong to the original Room. A duplicate starts its own.
      cards: source.cards
        .filter((c) => !isDecisionCard(c))
        .map((card) => ({ ...card, id: crypto.randomUUID() })),
    };
  return { ...newCanvas(title), autoTitle: "available" };
}
const LIMIT = "A canvas browser keeps http and https addresses up to 2048 characters.";
// Longer than a placement takes once dohc has read the file.
const SLOW_PLACE_MS = 1_500;
function Panel({
  busy,
  title,
  close,
  children,
  wide = false,
  back = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
  busy?: boolean;
  back?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useFocusReturn(back, panel);
  return (
    <Overlay
      panelRef={panel}
      onClose={busy ? undefined : close}
      panelProps={{ ...dialogPanel(title), className: "cv-panel" + (wide ? " cv-wide" : "") }}
    >
      <header>
        {back && (
          <button
            className="cv-btn cv-back"
            aria-label="Back to Settings"
            autoFocus
            onClick={close}
          >
            <ChevronLeft size={16} />
            Settings
          </button>
        )}
        <h2>{title}</h2>
        <button className="cv-icon" aria-label="Close" disabled={busy} onClick={close}>
          <X size={17} />
        </button>
      </header>
      <ErrorBoundary
        scope="panel"
        resetKeys={[title]}
        recoveryMessage="The rest of dohc keeps working."
      >
        {children}
      </ErrorBoundary>
    </Overlay>
  );
}

function CanvasPaste({
  ctx,
  text,
  files,
  close,
}: {
  ctx: CanvasContext;
  text: string;
  files: File[];
  close: () => void;
}) {
  // Sharing can change while this canvas stays open and its layout stays identical.
  const privateRoom = useWorkspaceQuery(useWorkspaceSession(), {
    key: ctx.channel.id,
    load: async () => {
      const { channels } = await bridge().listChatChannels({
        workspaceId: ctx.workspaceId,
        localOnly: true,
        omitFileThreads: true,
      });
      const channel = channels.find((channel) => channel.id === ctx.channel.id);
      return channel?.fileLinks?.kind === "any" && !agentOff(channel);
    },
  });
  function paste() {
    close();
    void pasteOnCanvas(ctx, text, files);
  }
  const pastePrivately = useEffectEvent(paste);
  useLayoutEffect(() => {
    if (privateRoom.value) pastePrivately();
  }, [privateRoom.value]);
  if (privateRoom.value !== false && privateRoom.error === null) return null;
  return (
    <Panel title={"Paste into " + ctx.title + "?"} close={close}>
      <p>
        Anyone with access to this folder can see{" "}
        {files.length === 1 ? "this file" : files.length ? "these files" : "the new note"}.
      </p>
      <footer>
        <button className="cv-btn" autoFocus onClick={close}>
          Cancel
        </button>
        <button className="cv-primary" onClick={paste}>
          Paste
        </button>
      </footer>
    </Panel>
  );
}

/**
 * What a canvas offers by who reads its Room. While anyone else may, or dohc
 * can't tell, nothing asks the owner's agent there, a paste asks first. A synced home asks before a
 * paste too.
 */
export function roomUse(
  home: { drawHere: boolean; sync: boolean },
  channel: CanvasRecord["channel"] | undefined,
): { canAsk: boolean; confirmPaste: boolean } {
  const off = !channel || agentOff(channel);
  return {
    canAsk: home.drawHere && !home.sync && !off,
    confirmPaste: home.sync || off,
  };
}

export function CanvasShell(props: Props) {
  const makeMessageLink = useMessageLinkMaker(props.workspace);
  return (
    <WorkspaceSessionProvider workspaceId={props.workspace.workspaceId}>
      <CollectionFieldMarksProvider workspaceId={props.workspace.workspaceId}>
        <LastRowsProvider
          key={props.workspace.workspaceId}
          workspaceId={props.workspace.workspaceId}
        >
          <MessageDeleteRole owner={!!props.workspace.sync}>
            <MessageLinks.Provider value={makeMessageLink}>
              <RoomAgents workspaceId={props.workspace.workspaceId}>
                <Home {...props} />
              </RoomAgents>
            </MessageLinks.Provider>
          </MessageDeleteRole>
        </LastRowsProvider>
      </CollectionFieldMarksProvider>
    </WorkspaceSessionProvider>
  );
}

function Home(props: Props) {
  const workspaceId = props.workspace.workspaceId;
  const session = useWorkspaceSession();
  const otherWrites = useCollectionWritesBlockingAdmission(workspaceId);
  const loadSeq = useRef(0);
  const home = useWorkspaceQuery(session, {
    key: "canvas",
    load: async (signal) => {
      const blocked = await settlePreviousWorkspace(workspaceId, () => signal.aborted);
      signal.throwIfAborted();
      if (blocked) return blocked;
      const loaded = await loadHome(workspaceId, signal);
      return { ...loaded, generation: ++loadSeq.current };
    },
  });
  const blocked = home.value && "blockedOnCollectionWrites" in home.value ? home.value : null;
  const opened = home.value && "records" in home.value ? home.value : null;
  useEffect(() => {
    if (blocked && !otherWrites && !home.pending && !home.error) void home.retry();
  }, [blocked, otherWrites, home.pending, home.error, home.retry]);
  const reloadHome = useCallback(() => {
    void home.retry();
  }, [home.retry]);
  return (
    <CanvasRuntimeHost
      workspace={props.workspace}
      workspaces={props.workspaces}
      settings={props.settings}
      onUserSettingsChange={props.onUserSettingsChange}
      accountDeletion={props.accountDeletion}
      sentNotices={props.sentNotices}
      refreshWorkspaceRegistry={props.refreshWorkspaceRegistry}
      onSwitchWorkspace={props.onSwitchWorkspace}
      ready={Boolean(opened)}
      statusReady={!blocked && (Boolean(opened) || Boolean(home.error))}
      onEngineStoreRebuilt={reloadHome}
      onWorkspaceStateChanged={reloadHome}
      home={opened?.version ?? null}
      initialFiles={opened?.files.files}
      initialFolders={opened?.files.folders}
    >
      {(runtime) => (
        <HomeContent
          {...props}
          opened={opened}
          blocked={blocked}
          homeError={home.error}
          retryHome={home.retry}
          runtime={runtime}
        />
      )}
    </CanvasRuntimeHost>
  );
}

const HomeContent = memo(function HomeContent(
  props: Props & {
    opened: (Awaited<ReturnType<typeof loadHome>> & { generation: number }) | null;
    blocked: Extract<Awaited<ReturnType<typeof settlePreviousWorkspace>>, object> | null;
    homeError: unknown;
    retryHome: () => Promise<void>;
    runtime: CanvasRuntimeHandle;
  },
) {
  const { opened, blocked, homeError, retryHome, runtime } = props;
  const { notices } = runtime;
  const notice = useCallback<CanvasContext["notice"]>(
    (message, undo, options) => {
      if (options?.warning)
        notices.showWarning(message, { identity: options.identity, change: true });
      else
        notices.showSuccess(
          message,
          undo,
          undefined,
          undefined,
          undefined,
          options?.identity,
          options?.onDismiss,
          options?.quiet,
        );
    },
    [notices.showWarning, notices.showSuccess],
  );
  // History reloads Desk, but the same home's Undo notices survive that reload.
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const [appEdits] = useState(() => ({
    live,
    pending: new Set<string>(),
    listeners: new Set<(root: string) => void>(),
  }));
  const session = useWorkspaceSession();
  const [undo] = useState(() => createCanvasUndo(session));
  const versionId = opened?.version.id;
  useLayoutEffect(() => () => undo.clear(), [undo, versionId]);
  const rebuildRefusal =
    runtime.syncStatus?.engineStoreRefused != null &&
    engineStoreRefusalRecovery(runtime.syncStatus.engineStoreRefused) === "rebuild"
      ? runtime.syncStatus.engineStoreRefused
      : null;
  const lastReportedHomeErrorRef = useRef<unknown>(null);
  useEffect(() => {
    if (!opened || !homeError) {
      if (lastReportedHomeErrorRef.current !== null) {
        lastReportedHomeErrorRef.current = null;
        notices.clearIdentity("canvas-home-refresh");
      }
      return;
    }
    if (lastReportedHomeErrorRef.current === homeError) return;
    lastReportedHomeErrorRef.current = homeError;
    notices.reportError(
      "dohc could not refresh canvases.",
      homeError,
      () => void retryHome(),
      undefined,
      "canvas-home-refresh",
    );
  }, [opened, homeError, notices.reportError, notices.clearIdentity, retryHome]);
  // A full-screen Mac window has no traffic lights to make room for.
  const fullScreen = useWindowFullScreen();
  useCanvasListChanges(props.workspace.workspaceId, Boolean(opened), {
    reportError: notices.reportError,
    clearIdentity: notices.clearIdentity,
    showSuccess: notices.showSuccess,
  });
  return (
    <main
      className="cv-shell"
      data-testid="workspace-shell"
      data-ready={opened ? "true" : "false"}
      data-platform={bridge().platform}
      data-full-screen={fullScreen ? "" : undefined}
    >
      {!opened && <div className="cv-top" />}
      {opened ? (
        <Desk
          key={opened.generation}
          {...props}
          initial={opened}
          notice={notice}
          appEdits={appEdits}
          undo={undo}
          runtime={runtime}
        />
      ) : homeError && rebuildRefusal ? (
        <div
          className="cv-empty mx-auto flex max-w-md flex-col items-center gap-3 px-6 text-center"
          role="alert"
          data-testid="engine-store-rebuild-panel"
        >
          <p className="m-0 text-sm font-semibold text-ink">
            dohc cannot read this workspace’s data store
          </p>
          <p className="m-0 text-xs leading-relaxed text-muted">
            {engineStoreRefusalSentence(rebuildRefusal)} Move the old data store to{" "}
            <span>{ENGINE_STORE_BACKUP_DIR}</span> and rebuild history from your files, or open your
            files directly.
          </p>
          <div className="mt-1 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              className="cv-primary"
              data-testid="engine-store-rebuild-open"
              onClick={runtime.openRebuildEngineStore}
            >
              Move and rebuild…
            </button>
            <button type="button" className="cv-btn" onClick={() => runtime.openHomeFiles()}>
              Browse files
            </button>
            <button type="button" className="cv-btn" onClick={runtime.manageWorkspaces}>
              Manage workspaces
            </button>
          </div>
        </div>
      ) : homeError || blocked ? (
        <WorkspaceOpenFailure
          workspace={props.workspace}
          failure={blocked && !homeError ? blocked : workspaceOpenFailureFor(homeError)}
          retry={retryHome}
          refreshWorkspaceRegistry={props.refreshWorkspaceRegistry}
          report={notices.reportError}
          privacy={notices.privacySettingsAction}
          manage={runtime.manageWorkspaces}
        />
      ) : (
        <div className="cv-empty" role="status">
          Opening canvases…
        </div>
      )}
    </main>
  );
});

const EMPTY_FOLDERS: readonly string[] = [];
const unrestricted = prepareVisibilityPolicy([]);

function sameFileEntries(a: readonly WorkspaceFileEntry[], b: readonly WorkspaceFileEntry[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1)
    if (a[i]?.path !== b[i]?.path || a[i]?.kind !== b[i]?.kind) return false;
  return true;
}

/** How often the canvas asks where large files are while one is on its way. */
const LARGE_FILES_POLL_MS = 5_000;

// The current canvas and the one shown before it keep their file and ink
// widgets mounted, so going back and forth between two heavy canvases doesn't
// rebuild every editor, document preview and ink scene. Any other hidden
// canvas keeps only its running apps.
const MAX_WARM_WIDGET_CANVASES = 2;

// Desk remounts for each home. Drop closed canvases in the render that closes them.
function useWarmCanvases(
  current: string | undefined,
  open: (canvas: string) => boolean,
): readonly string[] {
  const [previous, setPrevious] = useState<readonly string[]>([]);
  const next = [
    ...(current === undefined ? [] : [current]),
    ...previous.filter((canvas) => canvas !== current && open(canvas)),
  ].slice(0, MAX_WARM_WIDGET_CANVASES);
  if (sameStringList(previous, next)) return previous;
  setPrevious(next);
  return next;
}

function bump(set: Dispatch<SetStateAction<Record<string, number>>>, paths: readonly string[]) {
  if (paths.length)
    set((before) => {
      const after = { ...before };
      for (const p of paths) after[p] = (before[p] ?? 0) + 1;
      return after;
    });
}

// Keep normal Tab access to Pin, Delete and Restore. Arrows visit only destinations,
// and Enter in the filter must never perform an action on a deleted canvas.
function canvasListKey(event: ReactKeyboardEvent<HTMLDivElement>) {
  const { key, target, currentTarget: list } = event;
  if (
    (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Enter") ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    isComposingKey(event)
  )
    return;
  const filter = list.querySelector("input");
  if (key === "Enter") {
    if (target !== filter || !filter?.value.trim() || event.repeat) return;
    const first = list.querySelector<HTMLButtonElement>("[data-cv-open]");
    if (!first) return;
    event.preventDefault();
    first.click();
    return;
  }
  const rows = [...list.querySelectorAll<HTMLButtonElement>("[data-cv-open]")];
  const index = rows.findIndex((row) => row === target);
  if (!rows.length || (index < 0 && target !== filter && target !== list)) return;
  event.preventDefault();
  const down = key === "ArrowDown";
  const edge = down ? rows[0] : rows.at(-1);
  const next = index < 0 ? edge : rows[index + (down ? 1 : -1)];
  (next ?? filter ?? edge)?.focus();
}

// The All canvases filter keeps its text here, so typing in it re-renders only
// the list and never the desk, its stage or its drawing.
export function CanvasListFilter<T extends { title: string }>({
  group,
  children,
}: {
  group: readonly T[];
  children: (tab: T) => ReactNode;
}) {
  const [filter, setFilter] = useState("");
  const needle = foldCase(filter.trim());
  const filtered = group.filter((tab) => foldCase(tab.title).includes(needle));
  const results = useRef<HTMLElement>(null);
  // Enter's destination must be visible after scrolling down or using ArrowUp.
  function showFirst() {
    if (results.current) results.current.scrollTop = 0;
  }
  return (
    <>
      {(group.length > 6 || filter) && (
        <input
          type="search"
          aria-label="Filter canvases"
          placeholder="Find a canvas"
          value={filter}
          onFocus={showFirst}
          onChange={(e) => {
            showFirst();
            setFilter(e.target.value);
          }}
        />
      )}
      <section ref={results} data-filtered={needle ? "" : undefined}>
        {filtered.map(children)}
        {needle && !filtered.length && <p role="status">No matching canvases</p>}
      </section>
    </>
  );
}

function ExtraToolsChoice() {
  const on = useExtraTools();
  return (
    <label
      className="cv-choice"
      title="Paper slips, Lend a paragraph, Copy for…, Line up files and Find a path"
    >
      <span>Extra tools</span>
      <input
        type="checkbox"
        checked={on}
        onChange={(event) => setExtraToolsOn(event.currentTarget.checked)}
      />
    </label>
  );
}

function SoundChoice() {
  const [on, setOn] = useState(soundOn);
  return (
    <label className="cv-choice">
      <span>Sound</span>
      <input
        type="checkbox"
        checked={on}
        onChange={(event) => {
          setSoundOn(event.currentTarget.checked);
          setOn(soundOn());
        }}
      />
    </label>
  );
}

function Desk({
  workspace,
  settings,
  workspaces,
  activation,
  onActivationHandled,
  initial,
  notice,
  appEdits,
  undo,
  runtime,
}: Props & {
  initial: Awaited<ReturnType<typeof loadHome>>;
  notice: CanvasContext["notice"];
  appEdits: NonNullable<CanvasContext["appEdits"]>;
  undo: CanvasUndo;
  runtime: CanvasRuntimeHandle;
}) {
  const { workspaceId } = workspace;
  const session = useWorkspaceSession();
  const report = useCanvasReport();
  const clearNotice = useContext(ShellNoticeClear);
  const clearReport = useCallback((identity: string) => clearNotice?.(identity), [clearNotice]);
  const localKey = "dohc:canvas:" + workspaceId;
  const [prefs, setPrefs] = useState<z.infer<typeof Preferences>>(
    () => readLocal(localKey, Preferences) ?? { pinned: [], settled: [] },
  );
  const [running, setRunning] = useState<View[]>([]);
  // Unsaved work lives in apps. A web page closes with its widget without holding the layout.
  const runningApps = useMemo(() => running.filter((v) => v.kind === "app"), [running]);
  const {
    records: allRecords,
    settledLayouts,
    setDeleted,
    edit,
    insert,
    saving,
    recoveries,
    resolveDraft,
    live,
    refreshLayouts,
    unavailable: unavailableIds,
  } = useCanvasLayouts(
    workspaceId,
    localKey,
    initial.records,
    report,
    initial.unavailable,
    runningApps,
    clearReport,
    initial.version.id,
  );
  const records = useMemo(() => allRecords.filter((r) => !r.layout.deleted), [allRecords]);
  const deleted = useMemo(() => allRecords.filter((r) => r.layout.deleted), [allRecords]);
  const deletedFolders = useMemo(
    () => new Set(deleted.map((r) => canvasFolder(r.layout.id))),
    [deleted],
  );
  const settledSet = new Set(prefs.settled);
  const pinnedSet = new Set(prefs.pinned);
  // A settled canvas is shown only when something opens it.
  const current =
    records.find((r) => r.layout.id === prefs.current) ??
    records.find((r) => !settledSet.has(r.layout.id));
  const id = current?.layout.id;
  // Older tabs unmount. Keep their picks, arrangements and reading position in
  // this desk session only, outside the layout and pending creation record.
  const [fileViews, setFileViews] = useState(
    () => new Map<string, { epoch: number; view: FileSetView }>(),
  );
  const rememberFileView = useCallback(
    (canvas: string, view: FileSetView) => {
      setFileViews((all) => new Map(all).set(canvas, { epoch: runtime.versionEpoch, view }));
    },
    [runtime.versionEpoch],
  );
  const lookingAtSettled = !!id && settledSet.has(id);
  const t3 = useWorkspaceQuery(session, {
    key: "t3-code-available",
    load: () => bridge().readT3CodeConnection({}),
  });
  // Retire the previous account's widgets as soon as a connected home changes hands.
  const [account, setAccount] = useState({ revision: 0, changing: false });
  useLayoutEffect(() => {
    if (!workspace.sync) return;
    return bridge().onCloudSessionChanged(({ phase }) => {
      setAccount(({ revision }) => ({ revision: revision + 1, changing: phase === "changing" }));
      setSheet((sheet) =>
        sheet === "new-thread" ||
        sheet === "link-thread" ||
        (typeof sheet === "object" && sheet?.action === "paste" && sheet.table)
          ? null
          : sheet,
      );
    });
  }, [workspace.sync]);
  // A deleted canvas can come back, and one that can't be read now is still there.
  useEffect(() => {
    const ids = [...allRecords.map((r) => r.layout.id), ...unavailableIds];
    if (ids.length && isMain(initial.version.id)) keepSeenCanvases(workspaceId, new Set(ids));
  }, [workspaceId, allRecords, unavailableIds, initial.version.id]);
  const signedIn = useWorkspaceQuery(session, {
    key: `canvas-account:${workspace.sync}:${account.revision}`,
    manual: !workspace.sync || account.changing,
    load: async () => {
      const { settled, sessionKey } = await bridge().cloudStatus({ workspaceId });
      // Another account is on its way, and this is asked again once it is here.
      return settled ? (sessionKey ?? null) : undefined;
    },
  });
  const { value: viewer, error: accountError, retry: askAccount } = signedIn;
  useEffect(() => {
    if (!accountError) return;
    const again = setTimeout(() => void askAccount(), 5_000);
    return () => clearTimeout(again);
  }, [accountError, askAccount]);
  // Another version's work can arrive before this page is drawn again for it.
  const versionMoves =
    runtime.versionChanging ||
    (isMain(initial.version.id) ? "main" : initial.version.id) !==
      (runtime.openVersion?.id ?? "main");
  // Null until it is known who looks at this connected home, and at which version.
  const seenIn = useMemo(() => {
    if (versionMoves) return null;
    if (!workspace.sync) return workspaceId;
    return viewer === undefined ? null : seenHome(workspaceId, viewer);
  }, [versionMoves, workspace.sync, workspaceId, viewer]);
  // This page's own, so nothing said on it is taken for what the next one shows.
  const standIn = useId();
  useStandIns(standIn, seenIn);
  const threadsRetired = !id || (!!workspace.sync && account.changing);
  const threads = useWorkspaceQuery(session, {
    key: `canvas-threads:${id}:${workspace.sync}:${account.revision}`,
    manual: threadsRetired,
    load: () => bridge().listCanvasThreads({ workspaceId, canvasId: id! }),
  });
  const [placingThread, setPlacingThread] = useState(false);
  const threadDrafts = useRef<ThreadDrafts>(new Map());
  // A Room unmounts when its canvas is hidden, so the desk keeps its last read.
  const roomReads = useChatThreadReads(!!workspace.sync);
  const localThreads = threads.value;
  const offerThreads = !!localThreads && t3.value?.available;
  const hasThread = (key: string) => localThreads?.some((link) => "thread:" + link.id === key);
  const threadRead = useRef<Promise<void>>(undefined);
  // Undo can run after a switch away and back, when an older read is retired.
  // While the account changes, a late save must not bring its threads back.
  const retryThreads = useRef(threads.retry);
  retryThreads.current = threadsRetired ? async () => {} : threads.retry;
  // Settles once the canvas shows what is saved. A newer read drops an older
  // one, so the latest answer is the one to wait for.
  async function readThreads() {
    let read = (threadRead.current = retryThreads.current());
    await read;
    while (read !== threadRead.current) await (read = threadRead.current);
  }
  // Takes threads to one side of a step, and settles once the canvas shows what was saved. Undo and Redo leave
  // alone a thread moved since, and one unlinked too long ago stays gone.
  async function saveThreads(
    canvasId: string,
    changes: readonly ThreadChange[],
    to: Side,
    checked = true,
  ): Promise<SavedThreads> {
    const scope = { workspaceId, canvasId };
    const saves = await Promise.allSettled(
      changes.map(async (change) => {
        const { linkId } = change;
        const was = change[to === "before" ? "after" : "before"];
        const bounds = change[to];
        if (was && bounds)
          return bridge().moveCanvasThread({
            ...scope,
            linkId,
            bounds,
            ...(checked && { from: was }),
          });
        if (was) {
          const removed = await bridge().unlinkCanvasThread({
            ...scope,
            linkId,
            ...(checked && { from: was }),
          });
          if (!removed) return false;
          change.until = removed.undoUntil;
        } else if (!bounds || Date.now() >= (change.until ?? 0)) return false;
        else {
          const source = { kind: "undo" as const, linkId };
          const link = await bridge().linkCanvasThread({ ...scope, bounds, source });
          // Someone linked the thread again themselves.
          return link.id === linkId;
        }
        return true;
      }),
    );
    const failed = saves.findIndex((save) => save.status === "rejected");
    try {
      if (saves.some((save) => save.status === "fulfilled" && save.value)) await readThreads();
      const save = saves[failed];
      if (save?.status === "rejected") throw save.reason;
    } catch (cause) {
      const { before, after } = changes[Math.max(0, failed)]!;
      if (live.current && selected.current === canvasId)
        report(
          !(before && after)
            ? `Could not ${(to === "before" ? before : after) ? "restore" : "remove"} the thread.`
            : changes.length > 1
              ? "Could not move all the thread widgets."
              : "Could not move the thread.",
          cause,
        );
      const refused = changes.flatMap(({ linkId }, i) => {
        const save = saves[i]!;
        return save.status === "rejected" && !isUnanswered(save.reason) ? ["thread:" + linkId] : [];
      });
      if (refused.length) refuseOn(canvasId, refused);
    }
    return {
      done: changes.filter((_, i) => {
        const save = saves[i]!;
        return save.status === "fulfilled" && save.value;
      }),
      failed: changes.filter((_, i) => saves[i]!.status === "rejected"),
    };
  }
  // Shakes what could not be changed on the canvas in front, or Add when none of it is in view.
  function refuseOn(canvas: string, ids: readonly string[]) {
    if (live.current && selected.current === canvas && !stage.current?.refuse(ids))
      refuse(document.querySelector(".cv-add-button"));
  }
  // Makes this person's change and keeps it for Undo. A change that came from elsewhere goes through `edit`.
  // Adding something that opens is not kept: Undo would close an app or web page in use without a word.
  function change(
    canvas: string,
    update: (layout: Layout) => Layout,
    more: Partial<Omit<Step, "cards">> = {},
  ) {
    let cards: Step["cards"] = [];
    let asked: string[] = [];
    const changed = edit(canvas, (layout) => {
      const next = update(layout);
      const all = undo.changes(layout, next);
      asked = all.map(({ id }) => id);
      cards = all.filter(({ before, after }) => {
        const card = after?.();
        if (!card || before?.().reference === card.reference || !isKnownCard(card)) return true;
        // A source placed just now is not resolved yet.
        const { kind } = sources.current.get(card.reference) ?? sourceFor(card) ?? {};
        return kind !== "app" && kind !== "browser";
      });
      return next;
    });
    if (!changed && asked.length) refuseOn(canvas, asked);
    const step: Step = { threads: [], ...more, cards: changed ? cards : [] };
    const saving = step.threads.length
      ? saveThreads(canvas, step.threads, "after", false)
      : undefined;
    if (step.cards.length || step.threads.length) undo.record(canvas, step, saving);
    return { changed, step, saving };
  }
  // Says what a change did. Its Undo and the Undo key take back the same step, once.
  function announce(
    message: string,
    canvas: string,
    step: Step,
    more?: { until?: number; or?: { label: string; run: () => void } },
  ) {
    const run = () => void undo.run(canvas, "before", step);
    step.dismiss = runtime.notices.showSuccess(
      message,
      !step.cards.length && !step.threads.length ? undefined : { run, ...more },
    );
  }
  function removeWidgets(canvas: string, cards: readonly Card[], threads: ThreadChange[]) {
    if (cards.length) {
      setExpanded(null);
      setActive(null);
    }
    const { changed, step, saving } = change(
      canvas,
      (layout) => cards.reduce((next, { id }) => removeCard(next, id), layout),
      { threads },
    );
    if (changed) {
      const keys = new Set(cards.map((c) => appKey(canvas, c.id)));
      setRunning((all) => all.filter((v) => !keys.has(v.key)));
      announce("Removed from canvas.", canvas, step);
    } else
      void saving?.then(() => {
        const until = threads.find((thread) => thread.until)?.until;
        if (until && live.current && selected.current === canvas)
          announce("Removed from canvas. The thread stays in T3 Code.", canvas, step, { until });
      });
  }
  const isOpen = (canvas: string, card: string) =>
    running.some((v) => v.key === appKey(canvas, card));
  // Brings what a step changed into view, on the canvas in front.
  function showStep(canvas: string, step: Step, to: Side) {
    if (selected.current !== canvas) return;
    if (step.view !== undefined) {
      if (to === "before") stage.current?.restore(step.view, "glide");
      else
        requestAnimationFrame(() => {
          if (live.current && selected.current === canvas) stage.current?.fit();
        });
      return;
    }
    const places = [
      ...step.cards.flatMap(({ before, after }) => {
        const card = (to === "before" ? (before ?? after) : (after ?? before))?.();
        return card ? [card.bounds] : [];
      }),
      ...step.threads.flatMap(({ before, after }) => {
        const bounds = to === "before" ? (before ?? after) : (after ?? before);
        return bounds ? [bounds] : [];
      }),
    ];
    const { center, size } = viewOf(canvas);
    const view = { x: center.x - size.width / 2, y: center.y - size.height / 2, ...size };
    if (!places.length || places.some((place) => overlaps(place, view))) return;
    stage.current?.reveal(enclosingBounds(places));
  }
  // Whether these widgets show any of the lists, or one of their records.
  async function listsIn(cards: readonly Card[]) {
    const { sources, missed } = await resolveCardsReporting(workspaceId, [
      ...new Set(workReferences(cards)),
    ]);
    const ids = new Set<string>();
    for (const source of sources.values()) if (source.kind === "table") ids.add(source.datasetId);
    return { ids, missed };
  }
  async function archiveList(canvas: string, list: BoardList) {
    const { startOver } = list;
    list.startOver = undefined;
    undo.lists.add(list);
    // A canvas or widget that can't be read may use it.
    const usedElsewhere = async () => {
      const layouts = await settledLayouts();
      if (!layouts || unavailableIds.length) return true;
      const { ids, missed } = await listsIn(layouts.flatMap((layout) => layout.cards));
      return !!missed || ids.has(list.datasetId);
    };
    let said: string | undefined;
    try {
      said = (await list.archive(usedElsewhere))
        ? list.name + " is archived. Redo brings it back, or open it in Files to restore it."
        : list.name + " is still in your Library.";
    } catch (cause) {
      if (live.current)
        report("The board is off the canvas. Couldn’t archive " + list.name + ".", cause);
    }
    if (!live.current) return;
    void refresh();
    if (said) notice(said);
    if (selected.current === canvas) startOver?.();
  }
  async function restoreList(list: BoardList) {
    try {
      await list.restore();
      if (live.current) void refresh();
    } catch (cause) {
      if (live.current)
        report("Couldn’t restore " + list.name + ". Open it in Files to restore it.", cause);
    }
  }
  // Another step can bring back a widget of a list that Undo has archived since.
  async function restoreLists(step: Step, to: Side) {
    const back = step.cards.flatMap((card) => {
      const now = card[to]?.();
      const was = card[to === "before" ? "after" : "before"]?.();
      return now && now.reference !== was?.reference ? [now] : [];
    });
    if (!back.length || !undo.lists.size) return;
    const { ids, missed } = await listsIn(back).catch(() => ({
      ids: new Set<string>(),
      missed: true,
    }));
    for (const list of undo.lists) if (ids.has(list.datasetId)) void restoreList(list);
    if (missed && live.current)
      report("Couldn’t check every list this brought back. Restore an archived one from Files.");
  }
  const [boardAgain, setBoardAgain] = useState<{
    canvas: string;
    files: readonly PlacedFile[];
  } | null>(null);
  if (boardAgain && boardAgain.canvas !== id) setBoardAgain(null);
  undo.desk = {
    edit: (canvas, change) =>
      flushSync(() =>
        edit(canvas, (now) => {
          const next = change(now);
          const seen = seenOrStandIn(standIn, seenIn, canvas);
          seen.repointed(now.cards, next.cards, ({ id, reference = "" }) =>
            seenAs(id, sources.current.get(reference), initial.version.id),
          );
          return next;
        }),
      ),
    isOpen,
    saveThreads,
    show: showStep,
    settleLists: (canvas, step, to) => {
      if (!step.list) void restoreLists(step, to);
      else if (to === "before") void archiveList(canvas, step.list);
      else void restoreList(step.list);
    },
    refuse: (canvas, step) => {
      if (step.list) step.list.startOver = undefined;
      refuseOn(canvas, [
        ...step.cards.map(({ id }) => id),
        ...step.threads.map(({ linkId }) => "thread:" + linkId),
      ]);
    },
  };
  const [drawing, setDrawing] = useState<string>();
  const drawHere =
    workspace.mode === "local-first" && !workspace.shareView && !runtime.workspaceStopped;
  const canAskFor = (record: CanvasRecord | undefined) =>
    roomUse({ drawHere, sync: !!workspace.sync }, record?.channel).canAsk;
  // Only Main's app opens without App access.
  const opensDirectly = (record: CanvasRecord | undefined) =>
    canAskFor(record) && !runtime.openVersion;
  useLayoutEffect(() => {
    setDrawing(undefined);
  }, [id]);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const extraTools = useExtraTools();
  const canMap = drawHere && !workspace.sync && !versionMoves && !runtime.openVersion;
  const mapShortcut = canMap && records.length > 0 && !drawing;
  if (sheet === "map" && !canMap) setSheet(null);
  const canStartRound =
    current &&
    !versionMoves &&
    opensDirectly(current) &&
    canLinkInRoom(current.channel) &&
    current.layout.cards.some((card) => isWorkCard(card) && card.reference !== "room");
  const rehearsal = useMemo(
    () => (id ? readLocal(rehearsalKey(workspaceId, id), Rehearsal) : undefined),
    [workspaceId, id],
  );
  const draftHere =
    rehearsal &&
    current &&
    !versionMoves &&
    opensDirectly(current) &&
    canLinkInRoom(current.channel)
      ? rehearsal
      : undefined;
  const original = draftHere && records.find((r) => r.layout.id === draftHere.origin);
  const canCompare =
    original && original !== current && opensDirectly(original) && canLinkInRoom(original.channel);
  const outsideDraft = useMemo(() => {
    if (!draftHere || !current) return 0;
    const copies = new Set(draftHere.pairs.map((pair) => pair.to));
    return current.layout.cards.filter(
      (card) => card.reference !== "room" && !copies.has(card.reference),
    ).length;
  }, [draftHere, current]);
  if ((sheet === "next-round" || sheet === "rehearse") && !canStartRound) setSheet(null);
  if (sheet === "review-rehearsal" && !canCompare) setSheet(null);
  // A remounted overlay takes focus. Wait for sign-in or review to close before restoring Sync.
  if (!sheet && runtime.syncSettings && !runtime.syncSettings.covered) setSheet("settings");
  const [settingsPage, setSettingsPage] = useState<
    "agents" | "automations" | "secrets" | "publish" | "earlier" | "privacy" | null
  >(null);
  const [sheetOwner, setSheetOwner] = useState<string>();
  if (sheetOwner !== id && typeof sheet === "string" && sheet !== "settings" && sheet !== "earlier")
    setSheet(null);
  const [quick, setQuick] = useState<QuickSection | { address: string }>();
  const [list, setList] = useState(false);
  const [menu, setMenu] = useState(false);
  const [archive, setArchive] = useState<"Settled" | "Deleted" | null>(null);
  // Counts list openings, so choosing the group already open clears its filter.
  const [listOpenKey, setListOpenKey] = useState(0);
  const targeted = sheet && typeof sheet === "object" ? sheet : null;
  const targetLayout = targeted && records.find((r) => r.layout.id === targeted.canvas)?.layout;
  // A paste belongs to the Main view that received it. Never reopen it as a
  // fresh import after a version switch or a stopped workspace.
  const stalePaste =
    targeted?.action === "paste" &&
    (targeted.canvas !== id ||
      (targeted.table &&
        (runtime.workspaceStopped ||
          runtime.openVersion ||
          targeted.table.versionEpoch !== runtime.versionEpoch)));
  if (targeted && (!targetLayout || stalePaste)) setSheet(null);
  const [recordsFor, setRecordsFor] = useState<string>();
  const [publishRoot, setPublishRoot] = useState<string>();
  // Form delivery polls in a leaf; the desk hears only when its problem flag flips.
  const deliveryEnabled = !workspace.sync;
  const [deliveryProblem, setDeliveryProblem] = useState(false);
  const deliveryRetryRef = useRef<(() => Promise<void>) | null>(null);
  const [syncedPublishRoot, setSyncedPublishRoot] = useState<string | null>(null);
  const [appAccess, setAppAccess] = useState<{ root: string; versionId?: string } | null>(null);
  const [file, setFile] = useState("");
  // The unavailable widget the Library is choosing a new source for.
  const [relink, setRelink] = useState<{ canvas: string; card: string } | null>(null);
  const [earlierTarget, setEarlierTarget] = useState<{
    source?: string;
    thread?: string;
    messageId?: string;
  } | null>(null);
  const [agentFocus, setAgentFocus] = useState<{ agentId: string } | null>(null);
  const [roomFocus, setRoomFocus] = useState<{
    canvasId: string;
    threadId?: string;
    messageId?: string;
  } | null>(null);
  const handledActivationRef = useRef<number | null>(null);
  const [creating, setCreating] = useState(false);
  const inFlight = useRef(false);
  const navigateOnCreate = useRef(false);
  const [focusFile, setFocusFile] = useState<string>();
  // Where the Page a link or Search match just opened lands, once.
  const [landing, setLanding] = useState<{
    card: string;
    heading?: HeadingTarget;
    match?: ScrollTarget;
  } | null>(null);
  const matchLanded = useCallback(
    (nonce: number) =>
      setLanding((now) => (now?.match?.nonce === nonce ? { ...now, match: undefined } : now)),
    [],
  );
  const focusHold = useRef<TypeAheadHold>(undefined);
  // Typing in another home or version is never for a note in this one.
  useEffect(() => endTypeAhead, []);
  const focusCreatedFile = useCallback((page: PageEditor | null) => {
    setFocusFile(undefined);
    const hold = focusHold.current;
    const typing = isTypingAhead();
    const taken = takeTypeAhead(hold, (typed) => {
      // This opens the note at the path now, which can be another one.
      if (!page || (hold?.blank && page.editor.getMarkdown().trim())) return false;
      return page.editor.insertTypedText(typed, typed.length, "end");
    });
    // Typing is for a newer note now.
    if (!page || hold?.replaced) return;
    if (taken && typing) return page.editor.focus();
    const target = document.activeElement;
    if (!target || target === document.body) page.editor.focus(taken ? "end" : "start");
  }, []);
  // Counts each press on the desk and sheet opened, so work that finishes later can tell the person moved on.
  const departures = useRef(0);
  // A new list opens on its first row, unless the person has gone elsewhere.
  const claimCreatedList = useCallback(() => {
    setFocusFile(undefined);
    const target = document.activeElement;
    return !target || target === document.body;
  }, []);
  const [focusRoom, setFocusRoom] = useState<string>();
  const focused = useCallback(() => setFocusRoom(undefined), []);
  const [revision, setRevision] = useState(0);
  const [changedFiles, setChangedFiles] = useState<Record<string, number>>({});
  // Moves when any file may have changed, without saying which.
  const [anyFile, setAnyFile] = useState(0);
  // The Library preview of a file also rereads once the file is gone.
  const [goneFiles, setGoneFiles] = useState<Record<string, number>>({});
  const recovery = recoveries.find((r) => r.draft.id === id);
  const [later, setLater] = useState<string>();
  const review =
    recovery && (recovery.file?.key ?? recovery.legacy ?? id) + ":" + recovery.disk.hash;
  const merged = recovery && recoveryLayout(recovery);
  const restored = merged ?? recovery?.draft;
  const unreadable = !!id && unavailableIds.includes(id);
  const [active, setActive] = useState<string | null>(null);
  const [focusMode, setFocusMode] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  type SavedWidget = { id: string; reference: Card["reference"] | null };
  const expandedTabs = useRef(new Map<string, SavedWidget>());
  function saveWidget(key: string | null): SavedWidget | undefined {
    if (!key) return;
    const card = current?.layout.cards.find((c) => c.id === key);
    if (card) return { id: key, reference: card.reference };
    if (hasThread(key)) return { id: key, reference: null };
  }
  function resumeWidget(layout?: Layout, saved?: SavedWidget) {
    // Private thread membership is checked after the destination's links load below.
    if (!layout || !saved) return null;
    return saved.reference === null ||
      layout.cards.some((c) => c.id === saved.id && c.reference === saved.reference)
      ? saved.id
      : null;
  }
  // Settling or deleting a tab can land on a canvas without going through selectTab.
  useLayoutEffect(() => {
    if (id) expandedTabs.current.delete(id);
  }, [id]);
  useEffect(() => {
    // Private threads are loaded only after switching to their canvas.
    const exists = (key: string) =>
      key.startsWith("thread:")
        ? hasThread(key) || (!threadsRetired && !localThreads && !threads.error)
        : current?.layout.cards.some((c) => c.id === key);
    if (active && !exists(active)) setActive(null);
    if (expanded && !exists(expanded)) setExpanded(null);
  }, [current, active, expanded, localThreads, threadsRetired, threads.error]);
  const [histories, setHistories] = useState(
    () => new Map<string, { name: string; open(): void }>(),
  );
  const offerHistory = useCallback((cardId: string, name: string, open: () => void) => {
    setHistories((current) => new Map(current).set(cardId, { name, open }));
    return () =>
      setHistories((current) => {
        const next = new Map(current);
        next.delete(cardId);
        return next;
      });
  }, []);
  const [names, setNames] = useState<Record<string, string>>({});
  // A card saves a web address without sign-in details. Its page first opens at the full one, kept only here.
  const launches = useRef(new Map<string, string>());
  const namesFor = useRef(new Map<string, (title: string) => void>());
  // Per-canvas actions keep one identity so memoized widgets skip unrelated desk renders.
  const actionsFor = useRef(
    new Map<string, { latest: CanvasActions | null; stable: CanvasActions }>(),
  );
  const stage = useRef<CanvasStageHandle | null>(null);
  const [updateSlot, setUpdateSlot] = useState<HTMLSpanElement | null>(null);
  // A canvas belongs to the version it was started in, so only that one resumes it.
  const versionId = initial.version.id;
  const pendingKey = localKey + ":pending" + (isMain(versionId) ? "" : ":" + versionId);
  const [pending, setPending] = useState<Creation | undefined>(() =>
    readLocal(pendingKey, Creation),
  );
  const pendingPlan = pending?.plan;
  const creatingPlan = useRef<Creation | null>(pending ?? null);
  // An app placed from a selection waits for Open, even if its reference resolves later.
  const pausedPlacements = useRef(new Set<string>());
  useFieldRemovalBlocker(() => !!creatingPlan.current || !!appEdits.pending.size);
  const selected = useRef(id);
  selected.current = id;
  // Keep the last answer while chat activity rereads, so Running doesn't flicker away.
  const status = useWorkspaceQuery(session, {
    key: `runs:${workspace.sync}:${account.revision}`,
    load: async (signal) => {
      try {
        const answer = await bridge().listChatUnread({ workspaceId });
        if (!signal.aborted) agentWatch.rooms(answer);
        return answer;
      } catch (error) {
        if (!signal.aborted) agentWatch.roomsFailed();
        throw error;
      }
    },
  });
  const readRooms = useRef(status.retry);
  readRooms.current = status.retry;
  const agentWatch = useMemo(
    () =>
      createAgentWatch({
        api: bridge(),
        workspaceId,
        sources: () => sources.current.values(),
        readRooms: () => void readRooms.current(),
      }),
    [workspaceId, workspace.sync, account.revision],
  );
  useEffect(() => agentWatch.start(), [agentWatch]);
  useRevisionChange(revision, () => {
    void status.retry();
  });
  const runs = useMemo(() => {
    const byChannel = new Map<string, { activeRun?: boolean | undefined; unreadCount: number }>();
    for (const chat of status.value?.chats ?? [])
      if (!byChannel.has(chat.channelId)) byChannel.set(chat.channelId, chat);
    return byChannel;
  }, [status.value]);
  const runFor = (r: CanvasRecord) => runs.get(r.channel.id)?.activeRun;
  const previous = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!pending || creatingPlan.current !== pending) return;
    // A lost final reply can leave the marker and its matching Room already
    // open. Finish the local copy once without recreating or reopening the Room.
    const saved = initial.records.find(({ layout }) => layout.id === pending.plan.id);
    if (!saved) return;
    creatingPlan.current = null;
    setPending(undefined);
    localStorage.removeItem(pendingKey);
    if (!saved.layout.deleted && saved.layout.channelName === pending.plan.channelName) {
      pauseSelectedApps(pending);
      copyAppearance(pending);
    }
  }, [pendingKey, pending]);
  const existing = useCanvasFiles(workspaceId, versionId);
  const refresh = existing.retry;
  const [sourcesChanging, setSourcesChanging] = useState(false);
  const listed = existing.value?.listing ?? initial.files;
  // Content-only saves trigger a fresh listing IPC; keep array identities when nothing changed.
  const stableFiles = useRef(listed.files);
  if (!sameFileEntries(stableFiles.current, listed.files)) stableFiles.current = listed.files;
  const files = stableFiles.current;
  const nextFolders = listed.folders ?? EMPTY_FOLDERS;
  const stableFolders = useRef(nextFolders);
  if (!sameStringList(stableFolders.current, nextFolders)) stableFolders.current = nextFolders;
  const folders = stableFolders.current;
  const cameras = useRef<Record<string, Camera>>({});
  const zoomLabel = useRef<HTMLButtonElement>(null);
  const position = useRef<CanvasPosition | null>(null);
  // One deliberate jump, never wheel motion, ordinary tab switches or edit history.
  const [returnTo, setReturnTo] = useState<{
    from: string;
    to: string;
    view: CanvasPosition | null;
    active?: SavedWidget;
    expanded?: SavedWidget;
  }>();
  const origin = returnTo && records.find((r) => r.layout.id === returnTo.from);
  if (returnTo && (returnTo.to !== id || !origin || unavailableIds.includes(returnTo.from)))
    setReturnTo(undefined);
  function rememberJump(to: string) {
    if (!id) return;
    setReturnTo({
      from: id,
      to,
      view: position.current,
      active: saveWidget(active),
      expanded: saveWidget(expanded),
    });
  }
  function returnFromJump() {
    if (!returnTo || !origin || stage.current?.moving()) return;
    const { from, active, expanded, view } = returnTo;
    flushSync(() => {
      select(from, resumeWidget(origin.layout, expanded));
      setActive(resumeWidget(origin.layout, active));
    });
    stage.current?.restore(view);
    stage.current?.focusStage();
  }
  const frameNewWidgets = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (frameNewWidgets.current === id && id && !position.current) stage.current?.fit();
    frameNewWidgets.current = undefined;
  }, [records, id]);
  const cameraFor = (canvas: string): Camera => cameras.current[canvas] ?? blankCamera;
  const camera = id ? cameraFor(id) : blankCamera;
  // The part of a canvas in view, or the part it opens on.
  function viewOf(canvas: string) {
    const area = viewport({ width: window.innerWidth, height: window.innerHeight });
    const camera = cameras.current[canvas];
    const saved = camera ? null : readLocal(localKey + ":" + canvas, CameraState);
    const zoom = camera?.zoom ?? saved?.zoom ?? 1;
    return {
      center:
        (selected.current === canvas ? stage.current?.center() : null) ??
        saved?.center ??
        world(camera ?? blankCamera, area.center),
      size: { width: area.width / zoom, height: area.height / zoom },
    };
  }
  // The threads a new widget must not cover. A failed read doesn't stop the widget.
  async function threadsToClear(canvas: string) {
    if (canvas === id && localThreads) return localThreads;
    return threadsOn(workspaceId, canvas).catch(() => []);
  }
  const warmCanvases = useWarmCanvases(
    id,
    (canvas) => !settledSet.has(canvas) && records.some((r) => r.layout.id === canvas),
  );
  // Canvases whose first marks have no file yet. They stay open until they do.
  const [unsavedInk, setUnsavedInk] = useState<readonly string[]>([]);
  const onUnsavedInk = useCallback(
    (canvas: string, unsaved: boolean) =>
      setUnsavedInk((all) => [...all.filter((c) => c !== canvas), ...(unsaved ? [canvas] : [])]),
    [],
  );
  const findCanvases = useMemo(() => {
    if (sheet !== "find") return;
    const rank = (layout: Layout) => {
      const index = warmCanvases.indexOf(layout.id);
      return index === -1 ? warmCanvases.length : index;
    };
    return records.map((r) => r.layout).sort((a, b) => rank(a) - rank(b));
  }, [sheet, records, warmCanvases]);
  const visited = records.filter(
    (r) =>
      r.layout.id === id ||
      warmCanvases.includes(r.layout.id) ||
      unsavedInk.includes(r.layout.id) ||
      running.some((v) => v.canvas === r.layout.id),
  );
  // Check previously viewed pages once after paint, then only named saves.
  // retry reads the latest tabs and listing even if someone switched during idle.
  const home = isMain(initial.version.id) ? seenIn : null;
  const pageChecks = useMemo(() => ({ initial: true, paths: new Set<string>() }), [home]);
  const { retry: checkPages } = useWorkspaceQuery(session, {
    key: JSON.stringify(["return", home]),
    manual: true,
    load: async (signal) => {
      if (home === null) return;
      const changed = pageChecks.initial
        ? files
        : Array.from(pageChecks.paths, (path) => ({ path, kind: "file" }));
      const named = !pageChecks.initial;
      pageChecks.initial = false;
      pageChecks.paths.clear();
      await compareClosedPages(
        workspaceId,
        changed,
        records.flatMap(({ layout }) =>
          layout.id === selected.current ||
          settledSet.has(layout.id) ||
          warmCanvases.includes(layout.id)
            ? []
            : [{ seen: seenCanvas(home, layout.id), cards: layout.cards }],
        ),
        signal,
        named,
      );
    },
  });
  const pageUpdates = useMemo(() => {
    let busy = false;
    const batch = createActivityCoalescer(read);
    function read() {
      if (busy) return;
      busy = true;
      void checkPages().finally(() => {
        busy = false;
        if (pageChecks.paths.size) batch.schedule();
      });
    }
    return { read, ...batch };
  }, [checkPages, pageChecks]);
  useEffect(() => {
    if (home === null) return;
    pageChecks.initial = true;
    const idle = window.requestIdleCallback?.(pageUpdates.read, { timeout: 2000 });
    if (idle === undefined) pageUpdates.read();
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      pageUpdates.cancel();
      pageChecks.paths.clear();
    };
  }, [home, pageUpdates, pageChecks]);
  const references = Array.from(
    new Set(workReferences(visited.flatMap((r) => r.layout.cards))),
  ).sort();
  const sources = useRef(new Map<string, Source>());
  const openId = runtime.openVersion?.id;
  const openName = runtime.openVersion?.name;
  const openVersion = useMemo(
    () => (openId === undefined ? null : { id: openId, name: openName }),
    [openId, openName],
  );
  // The same path can hold other work in another version, so nothing found in one shows in the next.
  const sourcesIn = useRef(openId);
  if (sourcesIn.current !== openId) {
    sourcesIn.current = openId;
    sources.current = new Map();
  }
  const lookupKey = [...(openId === undefined ? [] : [openId]), ...references].join(",");
  const statusChanged = useRef(false);
  const lookup = useWorkspaceQuery(session, {
    key: lookupKey,
    load: () => {
      statusChanged.current = false;
      return resolveCardsReporting(workspaceId, references, sources.current);
    },
  });
  // While a new home's files are recorded, no source can be looked up. The end asks again.
  const recording = isWorkspaceUpdatingError(lookup.error);
  const opening = useSourcesOpening(lookupKey, lookup) || recording;
  const resolved = lookup.value?.sources;
  useLayoutEffect(() => {
    // Keep mounted guests across transient lookup failures. A successful
    // answer replaces the entire cache, including unavailable references.
    if (resolved) sources.current = new Map(resolved);
  }, [resolved]);
  useEffect(() => agentWatch.placed(), [agentWatch, resolved, localThreads]);
  // Warm canvases keep their widgets mounted. Only the visible one asks about transfers.
  const onScreen =
    current && resolved && !versionMoves && !account.changing
      ? [...new Set(workReferences(current.layout.cards))].sort()
      : [];
  const placedFiles = onScreen.flatMap((reference) => {
    const source = resolved?.get(reference);
    return source?.kind === "file" ? [source.path] : [];
  });
  const missingWidgets = onScreen.filter((reference) => !resolved?.has(reference));
  const large = useWorkspaceQuery(session, {
    key: JSON.stringify([
      "large-files",
      workspaceId,
      workspace.sync,
      openId,
      account.revision,
      id,
      placedFiles.map((path) => [path, changedFiles[path]]),
      missingWidgets,
    ]),
    load: async (signal) => {
      const result: LargeFileSyncResult = { files: [], missing: [] };
      const count = Math.max(placedFiles.length, missingWidgets.length);
      for (let i = 0; i < count; i += MAX_MISSING_WIDGETS) {
        signal.throwIfAborted();
        const batch = await bridge().listLargeFiles({
          workspaceId,
          versionId: openId ?? "main",
          paths: placedFiles.slice(i, i + MAX_MISSING_WIDGETS),
          references: missingWidgets.slice(i, i + MAX_MISSING_WIDGETS),
        });
        result.files.push(...batch.files);
        result.missing.push(...batch.missing);
      }
      return result;
    },
  });
  const { largeFiles, missingFiles } = useMemo(
    () => ({
      largeFiles: new Map(large.value?.files.map(({ path, sync }) => [path, sync])),
      missingFiles: new Map(large.value?.missing.map(({ reference, sync }) => [reference, sync])),
    }),
    [large.value],
  );
  // A sync pass can bring a new binding or acknowledge an edit without a path change.
  const largeRevision = useRef(revision);
  const recheck = workspace.sync === "on" && (missingWidgets.length > 0 || largeFiles.size > 0);
  useEffect(() => {
    if (largeRevision.current === revision || large.pending) return;
    largeRevision.current = revision;
    if (recheck) void large.retry();
  }, [revision, large.pending, large.retry, recheck]);
  const transfers = [...largeFiles.values(), ...missingFiles.values()];
  const moving = transfers.some((sync) => sync.state === "moving");
  const waiting = transfers.some((sync) => sync.state === "waiting");
  // An early reference can outlive a file never uploaded. After a minute
  // without an upload, wait for activity, Try again or a return to the app.
  const waitingSince = useRef(0);
  useEffect(() => {
    waitingSince.current = Date.now();
  }, [large.retry, waiting, moving]);
  useEffect(() => {
    if ((!moving && !waiting) || large.pending) return;
    const refresh = () => {
      if (!document.hidden) void large.retry();
    };
    const timer =
      moving || Date.now() - waitingSince.current < 60_000
        ? setTimeout(refresh, LARGE_FILES_POLL_MS)
        : undefined;
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [moving, waiting, large.pending, large.retry]);
  // Only the canvas on screen keeps asking: a missing widget on a hidden warm
  // canvas shouldn't poll while someone works on another one.
  const unresolved =
    !!resolved &&
    !!current &&
    workReferences(current.layout.cards).some((reference) => !resolved.has(reference));
  useEffect(() => {
    if (!unresolved) return;
    const timer = setTimeout(() => void lookup.retry(), 1000);
    return () => clearTimeout(timer);
  }, [unresolved, lookup.retry, files]);
  // A widget keeps its last source when only its own lookup failed.
  const lookAgain = unresolved || lookup.error !== null || lookup.value?.missed === true;
  const waitingForSource = useRef(lookAgain);
  useLayoutEffect(() => {
    waitingForSource.current = lookAgain;
  }, [lookAgain]);
  // The status can change while a lookup that fails is still running.
  useEffect(() => {
    if (lookAgain && statusChanged.current) void lookup.retry();
  }, [lookAgain, lookup.value, lookup.error, lookup.retry]);
  const sourceFor = (card: Card) => cardSource(card, resolved ?? sources.current);
  useEffect(() => {
    if (lookup.error && !recording)
      report(
        "Couldn’t refresh the widgets. Try again to check their sources.",
        lookup.error,
        lookup.retry,
      );
  }, [lookup.error]);
  const limit = Math.min(8, bridge().keptAppViews);
  useEffect(() => {
    if (!resolved) return;
    const apps = visited.flatMap(({ layout }) =>
      layout.cards.flatMap((c) => {
        const source = resolved.get(c.reference);
        const canvas = layout.id;
        return source?.kind === "app"
          ? [{ canvas, key: appKey(canvas, c.id), kind: "app" as const }]
          : [];
      }),
    );
    // A web page opens only when someone asks, and stays open while its widget is on a canvas here.
    const browsers = new Set(
      visited.flatMap(({ layout }) =>
        layout.cards.filter(isBrowserCard).map((c) => appKey(layout.id, c.id)),
      ),
    );
    for (const key of launches.current.keys()) if (!browsers.has(key)) launches.current.delete(key);
    setRunning((before) => {
      const keep = before.filter((v) =>
        v.kind === "browser"
          ? browsers.has(v.key)
          : apps.some((a) => a.key === v.key) ||
            (opening && v.canvas === id && v.key === openingApp?.key),
      );
      // Keep running apps in recency order (LRU first, active canvas last) without evicting on switch.
      const background = keep.filter((v) => v.canvas !== id);
      const foreground = keep.filter((v) => v.canvas === id);
      const ordered = [...background, ...foreground];
      const candidates = apps.filter(
        (a) => a.canvas === id && !pausedPlacements.current.has(a.key),
      );
      const extra = candidates
        .filter((c) => !ordered.some((v) => v.key === c.key))
        .slice(0, Math.max(0, limit - ordered.length));
      const next = [...ordered, ...extra];
      return next.length === before.length && next.every((v, i) => v.key === before[i]?.key)
        ? before
        : next;
    });
  }, [resolved, records, id, limit]);
  function startRunning(target: View) {
    const inUse = active && target.canvas === id ? appKey(target.canvas, active) : null;
    setRunning((before) => startView(before, target, limit, inUse));
  }
  const [openingApp, setOpeningApp] = useState<OpenAppRequest>();
  const openRequest = useRef(0);
  // App access can take over before the Library has even resolved the widget reference.
  const cancelAppOpen = useCallback(() => {
    openRequest.current++;
    setOpeningApp(undefined);
  }, []);
  useLayoutEffect(cancelAppOpen, [id, cancelAppOpen]);
  function showAppAccess(root: string, versionId?: string) {
    cancelAppOpen();
    close();
    setAppAccess({ root, versionId });
  }
  // A review belongs to the version it opened in.
  useEffect(() => setAppAccess(null), [openId]);
  useLayoutEffect(() => {
    if (!openingApp) return;
    const card = current?.layout.cards.find(
      (c) => appKey(current.layout.id, c.id) === openingApp.key,
    );
    const source = card && sourceFor(card);
    // A widget placed while a new home is recorded opens once it can be looked up.
    const waits = card && !source && opening;
    if (
      !canAskFor(current) ||
      !(waits || (source?.kind === "app" && source.path === openingApp.root)) ||
      !running.some((v) => v.key === openingApp.key) ||
      (expanded && expanded !== card?.id)
    ) {
      cancelAppOpen();
    }
  });
  // Shows a widget placed just now before the next lookup answers. An app waits
  // for its own lookup, which says which version's app it is.
  async function keepSource(reference: string, source: Source) {
    let here: Source | undefined = source;
    if (source.kind === "app")
      here = (await resolveCardsReporting(workspaceId, [reference]).catch(() => null))?.sources.get(
        reference,
      );
    if (here && sourcesIn.current === openId) sources.current.set(reference, here);
  }
  function openApp(canvas: string, card: string, root: string, direct: boolean) {
    if (!limit || selected.current !== canvas) return;
    const key = appKey(canvas, card);
    pausedPlacements.current.delete(key);
    startRunning({ key, canvas, kind: "app" });
    if (!direct) return;
    const request = ++openRequest.current;
    const active = () => live.current && request === openRequest.current;
    let consumed = false;
    setOpeningApp({
      key,
      root,
      consume(start) {
        if (consumed || !active()) return;
        consumed = true;
        if (!start) {
          setOpeningApp(undefined);
          return;
        }
        void start(active)
          .catch((error) => {
            if (active()) report("Could not open this version. Check App access.", error, null);
          })
          .finally(() => {
            if (active()) setOpeningApp(undefined);
          });
      },
    });
  }
  // A widget's file rereads once the lookup says where the file is now, and
  // only while the file is still there, so a widget whose file moved shows
  // Unavailable without a read error first: the lookup can still name a file
  // the engine has not seen move. The held and checked paths outlive the
  // effect, which restarts when the widgets change.
  const held = useRef<string[]>([]);
  // An agent opens a page as a new browser widget or reopens a paused one, on a canvas it brings into view. It acts
  // only on a page the person can see, and pauses the page when done.
  const hostEvent = useEffectEvent(async (event: BrowserViewEvent) => {
    if (event.kind === "host-close" && event.workspaceId === workspaceId) {
      const key = appKey(event.canvasId, event.placementId);
      launches.current.delete(key);
      return setRunning((all) => all.filter((v) => v.key !== key));
    }
    if (event.kind !== "host-open" && event.kind !== "host-focus") return;
    const { requestId, canvasId } = event;
    const ack = (answer: { placementId: string } | { error: string }) =>
      void bridge()
        .browserView({ workspaceId, action: "hostAck", requestId, ...answer })
        .catch(() => undefined);
    if (event.workspaceId !== workspaceId)
      return ack({ error: "This workspace is not open here." });
    if (event.kind === "host-focus") {
      const view = document.querySelector<HTMLElement>(
        `webview[data-cv-view="${CSS.escape(event.viewId)}"]`,
      );
      if (canvasId !== id || !view?.checkVisibility())
        return ack({ error: "Switch to this canvas before automating its browser." });
      const box = view.getBoundingClientRect();
      const area = view.closest(".cv-stage")?.getBoundingClientRect();
      if (
        !area ||
        box.width <= 0 ||
        box.height <= 0 ||
        box.right <= area.left ||
        box.left >= area.right ||
        box.bottom <= area.top ||
        box.top >= area.bottom
      )
        return ack({ error: "Bring this browser into view before automating it." });
      // Keys an agent sends reach the page, never a field in dohc the person was typing in.
      if (event.focus && document.activeElement !== view) view.focus();
      return ack({ placementId: event.placementId });
    }
    const record = records.find((r) => r.layout.id === canvasId);
    const url = cleanStartPageUrl(event.url);
    const profile = event.profile;
    if (!record || unavailableIds.includes(canvasId))
      return ack({ error: "This canvas is not open in dohc." });
    if (!url || limit <= 0) return ack({ error: `dohc can’t open this web address. ${LIMIT}` });
    let placementId = event.placementId;
    let placedBounds: Bounds | undefined;
    const source = { kind: "browser", url, profile } as const;
    if (placementId) {
      if (!record.layout.cards.some((c) => c.id === placementId && isBrowserCard(c)))
        return ack({ error: "No matching canvas browser is open." });
    } else {
      const threads = await threadsToClear(canvasId);
      const { center, size } = viewOf(canvasId);
      let placed: string | undefined;
      const added = edit(canvasId, (now) => {
        const { focus } = placeCards(now, [{ source, reference: "browser" }], center, size, center);
        if (!focus) return now;
        placed = focus.id;
        const others = [...now.cards.filter((c) => !isBrowserCard(c)), ...threads];
        const view = { x: center.x - size.width / 2, y: center.y - size.height / 2, ...size };
        placedBounds =
          onNewestPage(now.cards, others, focus.bounds, view) ??
          freeSpace([...now.cards, ...threads], focus.bounds, center, size);
        return { ...now, cards: [...now.cards, { ...focus, bounds: placedBounds }] };
      });
      placementId = added ? placed : undefined;
    }
    if (!placementId) return ack({ error: "Couldn’t add this web page to the canvas." });
    const key = appKey(canvasId, placementId);
    const wasRunning = running.some((v) => v.key === key);
    // Confirm the request is still live before switching canvases or starting a guest.
    const confirmed = await bridge()
      .browserView({ workspaceId, action: "hostAck", requestId, placementId })
      .then(
        (result) => result.kind === "done" && result.viewId === requestId,
        () => false,
      );
    if (!confirmed || !live.current) return;
    // The canvas is on screen before the guest mounts, so the agent's next request finds it visible.
    if (selected.current !== canvasId) flushSync(() => select(canvasId));
    // A new browser keeps clear of the other widgets and can land past the window's edge.
    // Bring it into view, as placing one from Add does, so the person sees what the agent drives.
    if (placedBounds) stage.current?.reveal(placedBounds);
    if (!wasRunning) launches.current.set(key, event.url);
    startRunning({ key, canvas: canvasId, kind: "browser" });
  });
  useEffect(() => bridge().onBrowserViewEvent((event) => void hostEvent(event)), []);
  const checking = useRef<string[]>([]);
  const present = useWorkspaceQuery(session, {
    key: "present",
    manual: true,
    load: async () => {
      const paths = [...new Set(checking.current)];
      const found = await Promise.all(
        paths.map((filePath) =>
          bridge()
            .listWorkspaceFiles({ workspaceId, filePath })
            .then(
              (listing) => listing.files.some((file) => file.path === filePath),
              () => true,
            ),
        ),
      );
      return { paths, found };
    },
  });
  useEffect(() => {
    if (!present.value) return;
    const { paths, found } = present.value;
    checking.current = checking.current.filter((p) => !paths.includes(p));
    bump(
      setChangedFiles,
      paths.filter((_, i) => found[i]),
    );
    bump(
      setGoneFiles,
      paths.filter((_, i) => !found[i]),
    );
  }, [present.value]);
  const openRoom = useRef<string>(undefined);
  openRoom.current = current?.channel.id;
  // Heard here, as a Room behind an expanded widget isn't drawn.
  useEffect(
    () =>
      bridge().onAgentRunFinished((e) => {
        if (e.workspaceId === workspaceId && e.channelId === openRoom.current) playSound("done");
      }),
    [workspaceId],
  );
  // A new set of widget references must not cancel a pending visibility check.
  const listing = useMemo(
    () =>
      createActivityCoalescer(() => {
        setSourcesChanging(false);
        void refresh();
      }),
    [refresh],
  );
  useEffect(() => () => listing.cancel(), [listing]);
  useEffect(() => {
    const reread = (paths: readonly string[]) => bump(setChangedFiles, paths);
    const changesLists = (path: string) =>
      isDatasetDescriptor(path) || isWorkspaceVisibilityPolicyPath(path, bridge().platform);
    const refs = createActivityCoalescer(() => {
      const due = held.current;
      held.current = [];
      void lookup.retry().then(() => {
        checking.current.push(...due);
        if (checking.current.length) return present.retry();
      });
    });
    if (held.current.length || checking.current.length) refs.schedule();
    const stop = bridge().onWorkspaceActivity((e) => {
      if (e.workspaceId && e.workspaceId !== workspaceId) return;
      if (e.chatChanged || !e.paths) setRevision((r) => r + 1);
      // A sync pass can bring what a widget points to without writing a file.
      if (e.chatChanged) {
        if (waitingForSource.current) refs.schedule();
        else statusChanged.current = true;
      }
      if (!activityAffectsFiles(e)) return;
      if (!e.paths) setAnyFile((n) => n + 1);
      refreshLayouts(e.paths);
      const paths = e.paths?.filter((p) => !markerId(p));
      const shown = new Set<string>();
      for (const s of sources.current.values()) if (s.kind === "file") shown.add(s.path);
      // Activity without paths, such as an oversized burst or a resync, may have
      // changed any file, so every widget's file waits to reread like a named one.
      if (!paths) held.current.push(...shown);
      // A sync notice in the same batch as a save leaves the save's paths in namedPaths.
      const named = paths ?? e.namedPaths?.filter((p) => !markerId(p));
      if (named?.length) {
        if (home !== null) {
          for (const path of named)
            if (fileKindForPath(path).displayKind === "markdown") pageChecks.paths.add(path);
          if (pageChecks.paths.size) pageUpdates.schedule();
        }
        reread(named.filter((p) => !shown.has(p)));
        if (paths) held.current.push(...named.filter((p) => shown.has(p)));
      }
      if (!paths || e.pathSetChanged || paths.length) listing.schedule();
      if (!paths || e.pathSetChanged || paths.some(changesLists)) setSourcesChanging(true);
      if (
        activityMovesSources(
          { ...e, ...(paths ? { paths } : {}) },
          sources.current,
          bridge().platform,
        )
      )
        refs.schedule();
    });
    return () => {
      stop();
      refs.cancel();
    };
  }, [
    workspaceId,
    listing,
    refreshLayouts,
    lookup.retry,
    present.retry,
    home,
    pageChecks,
    pageUpdates,
  ]);
  useEffect(() => {
    try {
      localStorage.setItem(localKey, JSON.stringify(prefs));
    } catch (cause) {
      report("Could not save your canvas list on this device.", cause);
    }
  }, [localKey, prefs, report]);
  useLayoutEffect(() => {
    if (!id) return;
    const key = localKey + ":" + id;
    // Fit on arrival unless the user chose a specific part of the canvas to return to.
    position.current = readLocal(key, CameraState) ?? null;
    const restore = () => stage.current?.restore(position.current);
    restore();
    const save = () => {
      try {
        if (position.current) localStorage.setItem(key, JSON.stringify(position.current));
        else localStorage.removeItem(key);
      } catch (cause) {
        report("Couldn’t save the canvas position on this computer.", cause);
      }
    };
    window.addEventListener("resize", restore);
    window.addEventListener("pagehide", save);
    return () => {
      save();
      window.removeEventListener("resize", restore);
      window.removeEventListener("pagehide", save);
    };
  }, [id, localKey, report]);
  function close() {
    navigateOnCreate.current = false;
    setQuick(undefined);
    setPublishRoot(undefined);
    setSyncedPublishRoot(null);
    setAppAccess(null);
    backToSettings();
    setRecordsFor(undefined);
    setSheet(null);
    setMenu(false);
    setList(false);
    setArchive(null);
    setFile("");
    setEarlierTarget(null);
    setRelink(null);
    setAgentFocus(null);
  }
  function openFolder(next: WorkspaceSummary | null) {
    if (!next || !live.current) return;
    void bridge()
      .openWorkspaceWindow({ workspaceId: next.workspaceId })
      .catch((cause) => report("Couldn’t open this folder.", cause, () => openFolder(next)));
  }
  function browseFiles() {
    close();
    runtime.openHomeFiles();
  }
  function showAllChanges() {
    close();
    runtime.openHomeHistory();
  }
  function show(next: Sheet) {
    close();
    departures.current += 1;
    // A new table must not take focus after this closes. A new note keeps the typing it holds.
    if (!focusHold.current) setFocusFile(undefined);
    setSheetOwner(selected.current);
    if (next === "history") {
      void refresh();
      void lookup.retry();
    }
    setSheet(next);
  }
  function showPublish(path: string) {
    if (!deliveryEnabled) {
      close();
      setSyncedPublishRoot(path);
      return;
    }
    show("publish");
    setPublishRoot(path);
  }
  function openSettingsSection(page?: "automations") {
    show("settings");
    if (page) setSettingsPage(page);
  }
  function openAgentSettings(agentId?: string) {
    show("agents");
    if (agentId) setAgentFocus({ agentId });
  }
  const picker = useRef<HTMLDivElement>(null);
  const pickerButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (list)
      (picker.current?.querySelector("input") ?? picker.current)?.focus({ preventScroll: true });
  }, [list, archive]);
  useDismiss({
    open: list,
    container: picker,
    trigger: pickerButton,
    onClose: () => setList(false),
  });
  // Search, from ⌘K or Edit > Find, while no dialog is open.
  function openSearch() {
    if (sheet || hasBlockingModal()) return;
    if (id) show("find");
    else runtime.openHomeFiles();
  }
  function closeTop() {
    if (!expanded) return false;
    setExpanded(null);
    return true;
  }
  function openCanvasNumber(number: number) {
    // A list's filter or another small dialog holds unfinished input too, even
    // with focus out of it.
    const dialogs = [...document.querySelectorAll(`[role="dialog"]${NOT_COLOR_ROW}`)];
    if (sheet || hasBlockingModal()) return;
    if (dialogs.some((dialog) => dialog.checkVisibility({ visibilityProperty: true }))) return;
    const tab = tabs[number - 1];
    if (!tab) return;
    if (tab.id === id && !list) return setExpanded(null);
    // What a press on the tab does before it switches: menus close, typing held
    // for a new note ends, and focus leaves the note, app or page it was in.
    closeTopMenu();
    endTypeAhead();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    selectTab(tab.id);
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || sheet || hasBlockingModal()) return;
      if (e.key === "Escape" && !e.isComposing && !e.repeat) {
        if (!list && !menu) {
          if (expanded) setExpanded(null);
          else setFocusMode(false);
        }
        setList(false);
        setMenu(false);
      }
      if (e.ctrlKey || e.metaKey) {
        if (!e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
          e.preventDefault();
          openSearch();
        }
        if (e.key === ",") {
          e.preventDefault();
          show("settings");
        }
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
    };
  }, [sheet, confirm, id, list, menu, expanded]);
  // Heard on the way down, since some fields in a note, such as a callout's
  // title, keep their keys from the window.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        mapShortcut &&
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "m" &&
        !e.isComposing &&
        !e.repeat &&
        !e.defaultPrevented &&
        !sheet &&
        !list &&
        !menu &&
        !hasBlockingModal() &&
        !stage.current?.moving() &&
        !isTypingAhead()
      ) {
        e.preventDefault();
        e.stopPropagation();
        show("map");
        return;
      }
      const number = canvasNumberKey(e, bridge().platform);
      if (number === null || e.defaultPrevented || sheet || hasBlockingModal()) return;
      e.preventDefault();
      deskCallbackRef.current.openCanvasNumber(number);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [sheet, mapShortcut, list, menu]);
  // Background changes belong to the Room that asked. Reveal a new widget
  // when that canvas is visible, keeping the composer and its focus intact.
  const knownCards = useRef(
    new Map(
      initial.records.map(({ layout }) => [layout.id, new Set(layout.cards.map((c) => c.id))]),
    ),
  );
  const placedHere = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (!current || expanded) return;
    const { id, cards } = current.layout;
    const before = knownCards.current.get(id);
    knownCards.current.set(id, new Set(cards.map((card) => card.id)));
    const added = cards.filter(
      (c) =>
        !placedHere.current.delete(c.id) &&
        before &&
        !before.has(c.id) &&
        isKnownCard(c) &&
        c.reference !== "room",
    );
    const last = added.at(-1);
    if (!last || !stage.current) return;
    const { bounds: b } = last;
    // A browser dragged here belongs in view even when the Room is far away.
    if (isBrowserCard(last)) return stage.current.reveal(b);
    const room = cards.find((c) => c.reference === "room")?.bounds ?? b;
    stage.current.reveal(b, enclosingBounds([room, b]));
  }, [current, expanded]);
  // A Room opened at a message comes into view once its canvas has restored its own view.
  const [questionFocus, setQuestionFocus] = useState<QuestionFocus | null>(null);
  const [roomReveal, setRoomReveal] = useState<{ canvas: string; card: string } | null>(null);
  useLayoutEffect(() => {
    if (!roomReveal) return;
    setRoomReveal(null);
    const card = current?.layout.cards.find((c) => c.id === roomReveal.card);
    if (roomReveal.canvas === id && card && expanded !== card.id)
      stage.current?.reveal(card.bounds, "read");
  }, [roomReveal, id, current]);

  // A thread widget opened from elsewhere comes into view once its canvas has read its threads.
  const [threadReveal, setThreadReveal] = useState<{ canvas: string; link: string } | null>(null);
  useLayoutEffect(() => {
    const reading = threads.pending || (localThreads === undefined && !threads.error);
    if (!threadReveal || (threadReveal.canvas === id && reading)) return;
    setThreadReveal(null);
    const link = localThreads?.find((each) => each.id === threadReveal.link);
    if (threadReveal.canvas !== id) return;
    if (!link) {
      notice("Couldn't find the thread here. Use Needs you on All canvases to review it.");
      return;
    }
    setActive("thread:" + link.id);
    if (expanded !== "thread:" + link.id) stage.current?.reveal(link.bounds, "read");
  }, [threadReveal, id, localThreads, threads.pending, threads.error]);

  // Wait for the destination (possibly just created or restored) and for the
  // picker's focus return. Even where typing is off, paper can receive a paste.
  const focusBlank = useRef<string | null>(null);
  useLayoutEffect(() => {
    const canvas = focusBlank.current;
    focusBlank.current = null;
    if (!canvas || canvas !== id || current?.layout.cards.length) return;
    if (
      expanded &&
      (!expanded.startsWith("thread:") || localThreads?.length || !opensDirectly(current))
    )
      return;
    if (!hasBlockingModal()) stage.current?.focusStage();
  });
  function openCanvas(canvas: string, resume: string | null = null) {
    focusBlank.current = canvas;
    select(canvas, resume);
  }
  // Tab switches and Back resume the expanded view. Links and search take you to their own target.
  function selectTab(canvas: string) {
    const saved = canvas === id ? undefined : expandedTabs.current.get(canvas);
    const record = records.find((r) => r.layout.id === canvas);
    openCanvas(canvas, resumeWidget(record?.layout, saved));
  }
  // Only `reopen` takes a canvas out of Settled. Looking at one, or editing it, leaves it there.
  function select(canvas: string, resume: string | null = null) {
    if (!live.current) return;
    setReturnTo(undefined);
    if (selected.current && selected.current !== canvas) previous.current = selected.current;
    if (id && id === selected.current && id !== canvas && !lookingAtSettled && expanded) {
      const saved = saveWidget(expanded);
      if (saved) expandedTabs.current.set(id, saved);
    }
    setQuestionFocus(null);
    setRoomFocus(null);
    setThreadReveal(null);
    setPrefs((p) => ({ ...p, current: canvas }));
    setActive(resume);
    setFocusFile(undefined);
    setLanding(null);
    setFocusRoom(undefined);
    setExpanded(resume);
    close();
  }
  // The latest settle of each canvas whose Room hasn't said yet what waits in it.
  const settling = useRef(new Map<string, symbol>());
  function reopen(canvas: string) {
    settling.current.delete(canvas);
    setPrefs((p) => ({ ...p, settled: p.settled.filter((i) => i !== canvas) }));
  }
  function copyAppearance({ plan, sourceId }: Creation) {
    if (!sourceId) return;
    const background = backgroundOf(sourceId);
    if (background && !backgroundOf(plan.id))
      void copyCanvasBackground(workspaceId, background, canvasFolder(plan.id)).catch((cause) => {
        if (live.current) report("Couldn’t copy the background to " + plan.title + ".", cause);
      });
    setPrefs((p) => {
      const style = p.styles?.[sourceId];
      return {
        ...p,
        styles: style ? { ...p.styles, [plan.id]: style } : p.styles,
        plain:
          p.plain?.includes(sourceId) && !p.plain.includes(plan.id)
            ? [...p.plain, plan.id]
            : p.plain,
      };
    });
  }
  function pauseSelectedApps({ plan, sourceId }: Creation) {
    if (sourceId) return;
    for (const card of plan.cards) {
      if (!isWorkCard(card) || card.reference === "room") continue;
      const source = sourceFor(card);
      if (!source || source.kind === "app") pausedPlacements.current.add(appKey(plan.id, card.id));
    }
  }
  function createFromSelection(canvas: string, ids: readonly string[]) {
    if (
      !current ||
      current.layout.id !== canvas ||
      selected.current !== canvas ||
      creatingPlan.current
    )
      return;
    // Only take saved placements from this canvas. A live placement may carry a
    // private thread, a temporary z-order or a browser's live title and address.
    const wanted = new Set(ids);
    const cards: Card[] = [];
    for (const card of current.layout.cards) {
      if (!wanted.has(card.id) || !sourceFor(card)) continue;
      if (!isKnownCard(card)) continue;
      const place = {
        id: crypto.randomUUID(),
        bounds: card.bounds,
        z: card.z,
        sticky: card.sticky,
      };
      if (isBrowserCard(card)) {
        const url = cleanStartPageUrl(card.browser.url);
        if (url)
          cards.push({
            ...place,
            reference: "browser",
            browser: { url, profile: card.browser.profile },
          });
      } else if (isWorkCard(card)) {
        cards.push({ ...place, reference: card.reference, view: card.view });
      }
    }
    if (cards.length !== ids.length || !cards.some((card) => card.reference !== "room")) return;
    void create({ cards });
  }
  async function create({
    source,
    cards,
    paths,
    sets,
    round,
  }: {
    source?: Layout;
    cards?: Card[];
    paths?: readonly string[];
    sets?: FileSets;
    round?: Round;
  } = {}) {
    if (
      round &&
      (!canStartRound ||
        selected.current !== id ||
        creatingPlan.current ||
        inFlight.current ||
        !live.current)
    )
      throw Error("This canvas is no longer ready for a new round.");
    if (inFlight.current || !live.current || (paths && (selected.current || creatingPlan.current)))
      return;
    inFlight.current = true;
    setCreating(true);
    navigateOnCreate.current = true;
    const creation: Creation = creatingPlan.current ?? {
      plan: round
        ? newCanvas(round.title)
        : cards
          ? { ...starterLayout(allRecords), cards }
          : starterLayout(allRecords, source),
      ...(source ? { sourceId: source.id } : {}),
    };
    const { plan, sourceId } = creation;
    try {
      if (paths) {
        // Resolve before persisting the plan. A refused file must never leave
        // an empty canvas behind, and a retry must keep the original reference.
        const items: { source: Source; reference: string }[] = [];
        for (let i = 0; i < paths.length; i += 16) {
          const batch = paths.slice(i, i + 16).map(async (path) => {
            const source = { kind: "file" as const, path };
            return { source, reference: await referenceFor(workspaceId, source) };
          });
          items.push(...(await Promise.all(batch)));
          if (!live.current) return;
        }
        const { center, size } = viewOf(plan.id);
        plan.cards = placeCards(plan, items, center, size).layout.cards;
        if (plan.cards.length > 1) plan.cards = tidyCards(plan.cards, size);
      }
      function remember() {
        creatingPlan.current = creation;
        pauseSelectedApps(creation);
        localStorage.setItem(
          pendingKey,
          JSON.stringify(sourceId || creation.remaining ? creation : plan),
        );
      }
      // Checkpoint only approved links and confirmed copies. Never store
      // preview text or substitute the original for an interrupted copy.
      if (!round) remember();
      const result = await createCanvas(
        workspaceId,
        plan,
        versionId,
        round &&
          ((folder) =>
            round.prepare(folder, (cards, remaining) => {
              plan.cards = cards;
              creation.remaining = remaining;
              remember();
            })),
      );
      if (!live.current) return;
      const room = result.layout.cards.find((card) => card.reference === "room");
      localStorage.removeItem(pendingKey);
      creatingPlan.current = null;
      setPending(undefined);
      insert(result);
      if (paths) rememberFileView(plan.id, { picked: sets });
      copyAppearance(creation);
      if (creation.remaining) {
        const count = creation.remaining;
        notice(
          `Recovered “${plan.title}” with the finished widgets. ${count} ${count === 1 ? "copy was" : "copies were"} interrupted. Check Files and the Library for saved work.`,
          undefined,
          { warning: true, identity: "partial-round-" + plan.id },
        );
      }
      setPrefs((p) => ({ ...p, order: [...(p.order ?? []), plan.id] }));
      if (navigateOnCreate.current) {
        openCanvas(plan.id);
        if (room) {
          setActive(room.id);
          setFocusRoom(plan.id);
        }
      }
      void refresh();
    } catch (cause) {
      if (!live.current) return;
      if (creatingPlan.current !== creation) {
        if (round) throw cause;
        report(
          paths && paths.length > 1
            ? "Couldn’t start a canvas with these files."
            : "Couldn’t start a canvas with this file.",
          cause,
        );
        return;
      }
      if (cause instanceof OccupiedFolder) {
        creatingPlan.current = null;
        setPending(undefined);
        localStorage.removeItem(pendingKey);
        report(
          paths
            ? "Couldn’t use this folder. Open the file and try again."
            : "Couldn’t use this folder. Try New canvas again.",
          cause,
        );
      } else {
        setPending(creation);
        report(
          creation.remaining
            ? `Stopped creating “${plan.title}”. Recover the partial canvas to open the finished widgets. Check Files and the Library for any other notes or incomplete lists.`
            : "Couldn’t create " + plan.title + ".",
          cause,
          () => {
            if (creatingPlan.current === creation) void create();
          },
        );
      }
    } finally {
      inFlight.current = false;
      if (live.current) setCreating(false);
    }
  }
  // Where to land after the canvas being put away: the one visited before, or the tab beside it.
  function replacementFor(canvas: string) {
    if (previous.current === canvas) previous.current = null;
    const back = previous.current;
    if (back && tabs.some((tab) => tab.id === back)) return back;
    const index = tabs.findIndex((tab) => tab.id === canvas);
    return (index === -1 ? undefined : (tabs[index + 1] ?? tabs[index - 1]))?.id;
  }
  function settle(record: CanvasRecord) {
    const canvas = record.layout.id;
    expandedTabs.current.delete(canvas);
    const { working, waiting } = agentWatch.doing(canvas, record.channel.id);
    setRunning((all) => all.filter((v) => v.canvas !== canvas));
    const next = deskCallbackRef.current.replacementFor(canvas);
    setPrefs((p) => ({
      ...p,
      current: selected.current === canvas ? next : p.current,
      settled: [canvas, ...p.settled],
    }));
    if (id === canvas) {
      setActive(null);
      setExpanded(null);
    }
    close();
    const say = (waits: boolean, quiet = false) =>
      notice(
        settledWords({ working, waiting: waits }),
        () => {
          reopen(canvas);
          if (id === canvas) openCanvas(canvas);
        },
        {
          identity: "settled:" + canvas,
          quiet,
          onDismiss: () => void settling.current.delete(canvas),
        },
      );
    say(waiting);
    if (waiting) return;
    // A shared Room can answer late, so Undo doesn't wait for it.
    const settled = Symbol();
    settling.current.set(canvas, settled);
    const wanted = () => live.current && settling.current.get(canvas) === settled;
    void agentAsksInRoom(workspaceId, record.channel.id, wanted).then(
      (asks) => {
        if (asks && wanted()) say(true, true);
      },
      // The settle still holds. Only what waits in the Room stays unsaid.
      () => undefined,
    );
  }
  async function changeDeletion(record: CanvasRecord, deleting: boolean) {
    const { id: canvas, title } = record.layout;
    try {
      const saved = await setDeleted(record, deleting);
      if (!saved || !live.current) return;
      if (deleting) {
        expandedTabs.current.delete(canvas);
        settling.current.delete(canvas);
        if (selected.current === canvas) {
          setActive(null);
          setExpanded(null);
        }
        const next = deskCallbackRef.current.replacementFor(canvas);
        setRunning((all) => all.filter((v) => v.canvas !== canvas));
        setPrefs((p) => ({
          ...p,
          current: p.current === canvas ? next : p.current,
        }));
        notice(`Moved “${title}” to Deleted.`, () =>
          deskCallbackRef.current.retryDeletion(canvas, false),
        );
      } else openCanvas(canvas);
    } catch (cause) {
      if (!live.current) return;
      report(`Couldn’t ${deleting ? "delete" : "restore"} “${title}”.`, cause, () =>
        deskCallbackRef.current.retryDeletion(canvas, deleting),
      );
    }
  }
  function retryDeletion(canvas: string, deleting: boolean) {
    const target = allRecords.find((r) => r.layout.id === canvas);
    if (!live.current || !target || !!target.layout.deleted === deleting) return;
    void changeDeletion(target, deleting);
  }
  function deleteCanvas(record: CanvasRecord) {
    close();
    void changeDeletion(record, true);
  }
  function openGroup(name: typeof archive) {
    setArchive(name);
    setList(true);
    setListOpenKey((n) => n + 1);
  }
  function pin(canvas: string) {
    setPrefs((p) => ({ ...p, pinned: toggle(p.pinned, canvas) }));
  }
  function threadBounds(layout: Layout) {
    const { center, size } = viewOf(layout.id);
    return freeSpace(
      [...layout.cards, ...(localThreads ?? [])],
      {
        x: 0,
        y: 0,
        width: Math.min(440, Math.max(320, size.width)),
        height: Math.min(610, Math.max(300, size.height)),
      },
      center,
      size,
    );
  }
  function tidy(canvas: string, ids?: readonly string[]) {
    if (selected.current !== canvas || (ids && ids.length < 2)) return;
    close();
    const area = viewport({ width: window.innerWidth, height: window.innerHeight });
    // Two or more selected widgets are tidied where they are, clear of the rest.
    const picked = ids && new Set(ids);
    const threads: ThreadChange[] = [];
    const { step, saving } = flushSync(() =>
      change(
        canvas,
        (layout) => {
          if (layout.cards.some((c) => !desktopCard(c))) return layout;
          const all = [
            ...layout.cards,
            ...(localThreads ?? []).map(({ id, bounds }) => ({ id: "thread:" + id, bounds })),
          ];
          if (picked && all.filter((c) => picked.has(c.id)).length !== picked.size) return layout;
          const places = new Map(
            (picked ? tidySome(all, picked, area) : tidyCards(all, area)).map((c) => [
              c.id,
              c.bounds,
            ]),
          );
          for (const { id: linkId, bounds: before } of localThreads ?? []) {
            const after = places.get("thread:" + linkId);
            if (after && !sameBounds(before, after)) threads.push({ linkId, before, after });
          }
          const cards = layout.cards.map((card) => ({
            ...card,
            bounds: places.get(card.id) ?? card.bounds,
          }));
          return cards.every((card, i) => sameBounds(card.bounds, layout.cards[i]!.bounds))
            ? layout
            : { ...layout, cards };
        },
        picked ? { threads } : { threads, view: position.current },
      ),
    );
    if (!step.cards.length && !threads.length) return;
    const look = () => {
      if (live.current && selected.current === canvas) showStep(canvas, step, "after");
    };
    if (saving) void saving.then(look);
    else look();
    announce("Tidied the widgets.", canvas, step);
  }
  const roundActions: MenuEntry[] = canStartRound
    ? [
        {
          id: "rehearse",
          label: "Rehearse changes…",
          description: "Save current edits and preview separate copies of notes and lists.",
          icon: <GitFork size={15} />,
          disabled: creating || !!pendingPlan,
          onSelect: () => show("rehearse"),
        },
        {
          id: "next-round",
          label: "Next round…",
          description: "Start fresh notes and keep the widgets you still need.",
          icon: <ArrowRightFromLine size={15} />,
          disabled: creating || !!pendingPlan,
          onSelect: () => show("next-round"),
        },
      ]
    : [];
  function canvasActions(record: CanvasRecord, inTab = true): MenuEntry[] {
    const canvas = record.layout.id;
    const pinned = pinnedSet.has(canvas);
    const settled = settledSet.has(canvas);
    return [
      {
        id: "pin",
        label: pinned ? "Unpin" : "Pin",
        icon: pinned ? <PinOff size={15} /> : <Pin size={15} />,
        onSelect: () => {
          close();
          pin(canvas);
        },
      },
      {
        id: "rename",
        label: "Rename",
        icon: <PenLine size={15} />,
        onSelect: () => show({ action: "rename", canvas }),
      },
      {
        id: "duplicate",
        label: "Duplicate layout",
        description: "Keep widgets linked to their sources and start a new Room.",
        icon: <Copy size={15} />,
        disabled: creating || !!pendingPlan,
        onSelect: () => void create({ source: record.layout }),
      },
      ...(inTab && canvas === id ? roundActions : []),
      ...(canvas === id &&
      !expanded &&
      record.layout.cards.length + (localThreads?.length ?? 0) > 1 &&
      record.layout.cards.every(desktopCard)
        ? [
            {
              id: "tidy",
              label: "Tidy all widgets",
              description: "Line up widgets without resizing them.",
              icon: <LayoutGrid size={15} />,
              onSelect: () => tidy(canvas),
            },
          ]
        : []),
      {
        id: "style",
        label: "Canvas style",
        icon: <Palette size={15} />,
        onSelect: () => show({ action: "style", canvas }),
      },
      {
        id: "share",
        label: "Share canvas…",
        icon: <UserPlus size={15} />,
        onSelect: () => {
          close();
          runtime.openShareTarget({
            kind: "paths",
            paths: [canvasFolder(canvas)],
            label: record.layout.title,
            canvas: { id: canvas },
          });
        },
      },
      "separator",
      settled
        ? {
            id: "reopen",
            label: "Reopen canvas",
            icon: <ArchiveRestore size={15} />,
            onSelect: () => {
              close();
              reopen(canvas);
            },
          }
        : {
            id: "settle",
            label: "Settle canvas",
            icon: <Archive size={15} />,
            onSelect: () => settle(record),
          },
      {
        id: "delete",
        label: "Delete canvas",
        danger: true,
        icon: <Trash2 size={15} />,
        onSelect: () => deleteCanvas(record),
      },
    ];
  }
  const settledCount = records.filter((r) => settledSet.has(r.layout.id)).length;
  const positions = new Map(prefs.order?.map((canvas, i) => [canvas, i]));
  // A tab's swatch, its paper and the style picker all read the same answer.
  const styleFor = (canvas: string) => prefs.styles?.[canvas] ?? "Paper";
  const exportPolicy = useMemo(() => {
    const policy = listed.visibility;
    if (policy?.status !== "ready") return null;
    return policy.rules.length
      ? prepareVisibilityPolicy(policy.rules, policy.ignoresCase)
      : unrestricted;
  }, [listed.visibility]);
  const filePaths = useMemo(
    () => new Set(files.flatMap((f) => (f.kind === "file" ? [f.path] : []))),
    [files],
  );
  const backgroundOf = (canvas: string) => canvasBackground(canvasFolder(canvas), filePaths);
  const fileRevision = useCallback(
    (path: string) => [runtime.versionEpoch, anyFile, changedFiles[path] ?? 0].join("."),
    [runtime.versionEpoch, anyFile, changedFiles],
  );
  const backgroundPicture = (canvas: string) => {
    const picture = backgroundOf(canvas)?.picture;
    return picture && backgroundPictureUrl(workspaceId, picture, fileRevision(picture));
  };
  // A canvas's own background, unless this person chose a style over it.
  const shownBackground = (canvas: string) =>
    prefs.plain?.includes(canvas) ? undefined : backgroundOf(canvas);
  const backdropKind = (canvas: string) => {
    const background = shownBackground(canvas);
    return background && (background.page ? "live" : "still");
  };
  const ordered = allRecords
    .map((record) => ({
      record,
      id: record.layout.id,
      title: record.layout.title,
      activity:
        seenIn !== null && !record.layout.deleted
          ? {
              watch: agentOff(record.channel) ? undefined : agentWatch,
              canvas: record.layout.id,
              room: record.channel.id,
              unread: !!runs.get(record.channel.id)?.unreadCount,
              seen:
                home !== null && !settledSet.has(record.layout.id)
                  ? seenCanvas(home, record.layout.id)
                  : undefined,
            }
          : undefined,
      actions: () => canvasActions(record),
      archive: record.layout.deleted
        ? "Deleted"
        : settledSet.has(record.layout.id)
          ? "Settled"
          : null,
      pinned: pinnedSet.has(record.layout.id),
      style: shownBackground(record.layout.id) ? ("Custom" as const) : styleFor(record.layout.id),
    }))
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        (positions.get(a.id) ?? -1) - (positions.get(b.id) ?? -1),
    );
  const tabs = ordered.filter((tab) => !tab.archive);
  const mapKey = mapShortcut ? (bridge().platform === "darwin" ? "  ⇧⌘M" : "  Ctrl+Shift+M") : "";
  const mapButton = canMap && records.length > 0 && (
    <button
      className={current ? "cv-icon cv-btn" : "cv-btn"}
      style={current ? { padding: 0 } : undefined}
      aria-label="Home map"
      aria-keyshortcuts={
        mapShortcut
          ? bridge().platform === "darwin"
            ? "Meta+Shift+M"
            : "Control+Shift+M"
          : undefined
      }
      title={"Home map · Jump to a canvas or widget" + mapKey}
      aria-haspopup="dialog"
      onPointerEnter={() => void LazyHomeMap.preload()}
      onFocus={() => void LazyHomeMap.preload()}
      onClick={() => show("map")}
    >
      <MapIcon size={17} />
      {!current && "Home map"}
    </button>
  );
  // Compare the links already in the layouts. Opening Connections shouldn't
  // open or resolve the widgets on every other canvas in the home.
  function otherPlacements(layout: Layout, only?: string) {
    type Destination = { id: string; label: string; onSelect: () => void };
    const alsoOn = new Map<string, { name: string; list: boolean; canvases: Destination[] }>();
    for (const card of layout.cards) {
      if (only && only !== card.id) continue;
      const source = sourceFor(card);
      if (!source || source.kind === "room" || source.kind === "browser") continue;
      const key = appKey(layout.id, card.id);
      const name = cardHeading(
        source,
        key,
        source.kind === "app" && running.some((v) => v.key === key),
        names,
      );
      if (name)
        alsoOn.set(card.reference, {
          name,
          list: source.kind === "table" && source.recordId === undefined,
          canvases: [],
        });
    }
    if (!alsoOn.size) return [];
    for (const tab of ordered) {
      if (tab.id === layout.id || tab.archive === "Deleted" || unavailableIds.includes(tab.id))
        continue;
      for (const card of tab.record.layout.cards) {
        const item = alsoOn.get(card.reference);
        if (!item || !isWorkCard(card)) continue;
        const kind = card.view?.kind ?? "table";
        const view = item.list ? " · " + kind[0]!.toUpperCase() + kind.slice(1) : "";
        const label = tab.title + view + (tab.archive ? " (settled)" : "");
        item.canvases.push({
          id: appKey(tab.id, card.id),
          label,
          onSelect: () =>
            layerDeskRef.current.jump({ canvas: tab.id, card: card.id, reference: card.reference }),
        });
      }
    }
    for (const { canvases } of alsoOn.values()) {
      const counts = new Map<string, number>();
      for (const place of canvases) {
        const n = (counts.get(place.label) ?? 0) + 1;
        counts.set(place.label, n);
        if (n > 1) place.label += " (" + n + ")";
      }
    }
    return [...alsoOn].filter(([, item]) => item.canvases.length);
  }
  function jump(
    { canvas, card, reference }: { canvas: string; card: string; reference: string },
    match?: ScrollTarget,
  ) {
    const target = records
      .find((r) => r.layout.id === canvas)
      ?.layout.cards.find((c) => c.id === card && c.reference === reference);
    if (!target || unavailableIds.includes(canvas)) {
      notice("That widget is no longer on the canvas.");
      return;
    }
    flushSync(() => {
      select(canvas);
      rememberJump(canvas);
      setActive(card);
      if (match) setLanding({ card, match });
    });
    stage.current?.reveal(target.bounds, "read");
  }
  const multiple = tabs.length > 1;
  // Without an open canvas the list moves from the tab strip to the top bar.
  const hasCanvas = !!current;
  useEffect(() => setList(false), [hasCanvas]);
  if (!current && menu) setMenu(false);
  const createLabel = pending?.remaining
    ? "Recover partial canvas · " + pending.plan.title
    : pendingPlan
      ? "Resume creating " + pendingPlan.title
      : "New canvas";
  const starting = !current && (creating || activation?.target === "first-canvas");
  const firstCanvas = !allRecords.length && !unavailableIds.length;
  const canStartWithFiles =
    drawHere &&
    !openVersion &&
    !pendingPlan &&
    !versionMoves &&
    (firstCanvas || (!!current && !current.layout.cards.length && canLinkInRoom(current.channel)));
  const starterFiles = useMemo(
    () =>
      canStartWithFiles
        ? files.filter((f) => startingFile(f) && !insideFolders(deletedFolders, f.path))
        : [],
    [canStartWithFiles, files, deletedFolders],
  );
  const hasFiles = files.some((entry) => !entry.path.endsWith("/canvas.dohc.json"));
  const group = archive ? ordered.filter((tab) => tab.archive === archive) : tabs;
  function moveCanvas(from: string, to: string) {
    const order = ordered.map((tab) => tab.id);
    const fromIndex = order.indexOf(from);
    const target = order.indexOf(to);
    if (fromIndex === -1 || target === -1) return;
    order.splice(fromIndex, 1);
    order.splice(target, 0, from);
    setPrefs((p) => ({ ...p, order }));
  }
  function context(record: CanvasRecord): CanvasContext {
    const { layout, channel } = record;
    const canvas = layout.id;
    const open = async (
      input: Source | Source[],
      at?: Point,
      intent?: Parameters<CanvasContext["open"]>[2],
      hold?: TypeAheadHold,
      heading?: HeadingTarget,
      scrollTarget?: ScrollTarget,
    ) => {
      // A new note that ends up with no editor to wait for lets go of typing.
      try {
        await place(input, at, intent, hold, heading, scrollTarget);
      } finally {
        if (focusHold.current !== hold && !hold?.refused) hold?.end();
      }
    };
    const place = async (
      input: Source | Source[],
      at: Point | undefined,
      intent: Parameters<CanvasContext["open"]>[2],
      hold: TypeAheadHold | undefined,
      heading?: HeadingTarget,
      scrollTarget?: ScrollTarget,
    ) => {
      const fullUrls: string[] = [];
      const visit = intent === "openApp" ? ++openRequest.current : undefined;
      const departuresBefore = departures.current;
      const alongside =
        typeof intent === "object" && "beside" in intent ? intent.beside : undefined;
      const original =
        typeof intent === "object" && "original" in intent ? intent.original : undefined;
      const retained = alongside
        ? layout.cards.find((card) => card.id === alongside)?.reference
        : original;
      if (alongside && !retained) return;
      const board = typeof intent === "object" && "board" in intent ? intent.board : undefined;
      const paired = !!board || !!alongside;
      if (visit !== undefined) setOpeningApp(undefined);
      const pending = (Array.isArray(input) ? input : [input]).flatMap((source): Source[] => {
        if (source.kind !== "browser") return [source];
        const url = cleanStartPageUrl(source.url);
        if (!url) {
          refuseOn(canvas, []);
          report(`dohc can’t place this web address. ${LIMIT}`);
        } else fullUrls.push(source.url);
        return url ? [{ ...source, url }] : [];
      });
      // A finished list whose canvas is gone, or being deleted, is still in the Library.
      const unplaced = () => {
        const list =
          (intent === "background" || board) && pending.find(({ kind }) => kind === "table");
        if (list && appEdits.live.current)
          notice(`${sourceName(list)} is ready. Add it to a canvas from the Library.`);
      };
      const { center, size } = viewOf(canvas);
      // A new home records its files first, which can hold an item back.
      const waiting = "canvas-adding:" + crypto.randomUUID();
      let slow = false;
      const timer = setTimeout(() => {
        if (!live.current || !pending.length) return;
        slow = true;
        const what = pending.length === 1 ? sourceName(pending[0]!) : pending.length + " items";
        notice(`Adding ${what} to ${layout.title}…`, undefined, { identity: waiting });
      }, SLOW_PLACE_MS);
      const threads = await threadsToClear(canvas);
      const items: { source: Source; reference: string }[] = [];
      for (let i = 0; i < pending.length; i += 16) {
        const batch = pending.slice(i, i + 16);
        const results = await Promise.allSettled(
          batch.map(async (source) => {
            const reference = await referenceFor(workspaceId, source, retained);
            await keepSource(reference, source);
            return reference;
          }),
        );
        if (!live.current) break;
        for (const [j, result] of results.entries()) {
          const source = batch[j]!;
          const identity = addNoticeIdentity(canvas, source);
          if (result.status === "rejected") {
            // Trying again repeats the refusal, so there is no Try again.
            const refused = isWorkFileRefused(result.reason);
            if (hold) refuseTypeAhead(hold);
            if (!isUnanswered(result.reason)) refuseOn(canvas, []);
            report(
              refused
                ? (readError(result.reason).words ?? "")
                : "Couldn’t add " + sourceName(source) + " to " + layout.title + ".",
              result.reason,
              refused || retained
                ? null
                : () =>
                    void (intent === "background" && source.kind === "table"
                      ? placeLater(source)
                      : open(
                          source,
                          at,
                          intent === "openApp" ? undefined : intent,
                          hold && live.current ? holdTypeAhead(hold.note) : undefined,
                        )),
              identity,
            );
            continue;
          }
          clearReport(identity);
          items.push({ source, reference: result.value });
        }
      }
      clearTimeout(timer);
      clearReport(waiting);
      if (!live.current) return unplaced();
      const pages: View[] = [];
      let appCard: string | undefined;
      let alreadyPlaced = false;
      let reached = false;
      // What took this long doesn't take someone from what they do now.
      const inFront =
        intent !== "background" &&
        (visit === undefined || visit === openRequest.current) &&
        !(slow && departures.current !== departuresBefore);
      if (
        (paired || original) &&
        (!inFront ||
          selected.current !== canvas ||
          sourcesIn.current !== openId ||
          lastVersionEpochRef.current !== runtime.versionEpoch)
      )
        return unplaced();
      const prior = paired ? { view: position.current } : {};
      const placeHere = (now: Layout) => {
        reached = true;
        const match = intent === "reference" || original ? "reference" : "view";
        const anchor = alongside
          ? now.cards.find(
              (card) => card.id === alongside && card.reference === items[0]?.reference,
            )
          : undefined;
        if (alongside && !anchor) return now;
        // A single new card gets its own free space below. Don't shrink it to fit a stack.
        const single = selected.current === canvas && inFront && items.length === 1;
        const placed = placeCards(
          now,
          items,
          center,
          size,
          at ?? (single ? center : undefined),
          match,
        );
        for (const added of placed.layout.cards.slice(now.cards.length)) {
          placedHere.current.add(added.id);
          if (isBrowserCard(added)) {
            const key = appKey(canvas, added.id);
            pages.push({ key, canvas, kind: "browser" });
          }
        }
        const focus = placed.focus;
        if (focus && selected.current === canvas && inFront) {
          // A newer note took over, and its editor takes focus.
          if (!hold?.replaced) setActive(focus.id);
          const left = !hold && departures.current !== departuresBefore;
          if (intent === "edit" && placed.layout !== now && !hold?.replaced && !left) {
            // Library returns focus to Add. Space must not reopen it while the editor loads.
            // Someone who stopped typing for the note keeps the focus they chose.
            const target = document.activeElement;
            if (
              (!hold || isTypingAhead()) &&
              target instanceof HTMLElement &&
              target.matches(".cv-add-button, .cv-stage")
            )
              target.blur();
            setFocusFile(focus.id);
            focusHold.current = hold;
          }
          if (focus.reference === "room") setFocusRoom(canvas);
          setLanding(
            heading || scrollTarget
              ? {
                  card: focus.id,
                  ...(heading ? { heading } : {}),
                  ...(scrollTarget ? { match: scrollTarget } : {}),
                }
              : null,
          );
          setExpanded(null);
          const existing = placed.layout === now;
          if (anchor) {
            if (existing) {
              stage.current?.frameWith(focus.bounds, [anchor]);
              return now;
            }
            const { x, y, width } = anchor.bounds;
            const bounds = freeSpace([...now.cards, ...threads], focus.bounds, center, size, {
              x: x + width + 20,
              y,
            });
            stage.current?.frameWith(bounds, [anchor]);
            return { ...now, cards: [...now.cards, { ...focus, bounds }] };
          }
          if (intent === "openApp" && focus.reference === items[0]?.reference) {
            appCard = focus.id;
            alreadyPlaced = existing;
          }
          if (
            !existing &&
            !at &&
            !position.current &&
            items.length === 1 &&
            !threads.length &&
            now.cards.length === 1
          ) {
            const bounds = beside(now.cards[0]!.bounds, focus.bounds, size);
            if (bounds) {
              frameNewWidgets.current = canvas;
              return { ...now, cards: [...now.cards, { ...focus, bounds }] };
            }
          }
          if (!existing && items.length === 1) {
            const bounds = freeSpace([...now.cards, ...threads], focus.bounds, center, size, at);
            if (board) stage.current?.frameWith(bounds, now.cards);
            else stage.current?.reveal(bounds, "nearest");
            return { ...now, cards: [...now.cards, { ...focus, bounds }] };
          }
          // Fill an empty paper in pick order. Stacking photos under one another
          // would hide the next grip as soon as the first photo is selected.
          if (
            !at &&
            !now.cards.length &&
            !threads.length &&
            placed.layout.cards.length > 1 &&
            items.every(({ source }) => source.kind === "file")
          ) {
            frameNewWidgets.current = canvas;
            return { ...now, cards: tidyCards(placed.layout.cards, size, center) };
          }
          const view = { x: center.x - size.width / 2, y: center.y - size.height / 2, ...size };
          const added = placed.layout.cards.slice(now.cards.length);
          const offscreenBatch =
            added.length > 0 && added.every(({ bounds }) => !overlaps(bounds, view));
          if (offscreenBatch) stage.current?.centerOn(added[0]!.bounds);
          else if (existing) stage.current?.reveal(focus.bounds, original ? "read" : undefined);
        }
        return placed.layout;
      };
      const { changed: placedAll, step } = change(canvas, placeHere, {
        ...prior,
        ...(board?.list && { list: board.list }),
      });
      if (placedAll && hold && passageHolds.has(hold))
        announce("Copied text to a new note. Undo removes it from the canvas.", canvas, step);
      if (placedAll && board)
        announce(
          board.message,
          canvas,
          step,
          board.change && {
            or: {
              label: "Change…",
              run: () => {
                select(canvas);
                setDrawing(undefined);
                if (board.list) board.list.startOver = board.change;
                undo.run(canvas, "before", step);
              },
            },
          },
        );
      if (placedAll && alongside)
        announce("Both views use the same list. Undo removes the new view.", canvas, step);
      if (items.length && !reached) unplaced();
      if (appCard && (placedAll || alreadyPlaced) && !Array.isArray(input) && input.kind === "app")
        openApp(canvas, appCard, input.path, opensDirectly(record));
      // A web page someone just placed opens right away.
      if (placedAll && limit > 0)
        pages.forEach((page, i) => {
          launches.current.set(page.key, fullUrls[i]!);
          startRunning(page);
        });
    };
    const latest: CanvasActions = {
      open,
      openSettings: (action) => {
        if (action === "automations") {
          openSettingsSection(action);
        } else if (action === "add") {
          show("add-agent");
        } else {
          openAgentSettings(action && typeof action === "object" ? action.agentId : undefined);
        }
      },
      openChat: (target) => openChatTarget(target),
      refuseAdd: () => refuseOn(canvas, []),
      changeView: (key, view, defer) => {
        if (defer) return deferCalendarDate(defer, layout, key, edit);
        edit(canvas, (v) => changeView(v, key, view));
      },
    };
    const stable = stableActionsFor(canvas);
    actionsFor.current.get(canvas)!.latest = latest;
    const placeLater = async (source: Source) => {
      // A deleted canvas has no latest actions. This open says where the list is.
      const here = layerDeskRef.current.recordsById.has(canvas);
      await (here ? stable.open : open)(source, undefined, "background");
      if (!appEdits.live.current) reportLeftBehind(sourceName(source), layout.title);
    };
    return {
      ...stable,
      ...homeContext,
      channel,
      folder: canvasFolder(canvas),
      title: layout.title,
      placeLater,
      directOpen: opensDirectly(record),
    };
  }
  const canvasTitles = useMemo(
    () => new Map(allRecords.map((r) => [canvasFolder(r.layout.id), r.layout.title])),
    [allRecords],
  );
  const homeContext = useMemo<HomeContext>(
    () => ({
      canvasTitles,
      workspaceId,
      files,
      folders,
      settings,
      revision,
      report,
      notice,
      refresh,
      appEdits,
      sharePath: runtime.openSharePath,
      openToEditFor: runtime.openToEditFor,
      undoAgentRun: runtime.undoAgentRun,
      mountContentEpoch: runtime.mountContentEpoch,
      versionEpoch: runtime.versionEpoch,
      openVersion,
    }),
    [
      canvasTitles,
      workspaceId,
      files,
      folders,
      settings,
      revision,
      report,
      notice,
      refresh,
      appEdits,
      runtime.openSharePath,
      runtime.openToEditFor,
      runtime.undoAgentRun,
      runtime.mountContentEpoch,
      runtime.versionEpoch,
      openVersion,
    ],
  );
  const ctx = current && context(current);
  const needsYouStore = useNeedsYouStore(workspaceId, report);
  const recordsById = useMemo(() => new Map(records.map((r) => [r.layout.id, r])), [records]);
  const recordsByRoom = useMemo(() => new Map(records.map((r) => [r.channel.id, r])), [records]);
  const canvasOf = useCallback<NeedsYouHome["canvasOf"]>(
    (place) => {
      const record =
        "canvasId" in place
          ? recordsById.get(place.canvasId)
          : place.channelId && recordsByRoom.get(place.channelId);
      return record ? record.layout : null;
    },
    [recordsById, recordsByRoom],
  );
  const dismissReview = useRef<(() => void) | null>(null);
  function showComparison(canvas: string, card: string, question?: WaitingQuestion) {
    select(canvas, canvas === id && expanded === card ? card : null);
    setActive(card);
    setDrawing(undefined);
    setRoomReveal({ canvas, card });
    if (question) setQuestionFocus({ canvas, card, question: { ...question } });
  }
  function guide(questions: readonly WaitingQuestion[]) {
    const question = nextQuestion(questions, questionFocus?.question.id);
    if (!question) return false;
    const source = question.kind === "thread" ? question.source : null;
    if (question.kind === "thread" && source?.from === "widget") {
      const card = "thread:" + source.linkId;
      if (openThreadWidget({ canvas: source.canvasId, link: source.linkId })) return false;
      setQuestionFocus({
        canvas: source.canvasId,
        card,
        question,
        thread: {
          id: question.id,
          childId: source.childId,
          title: question.title,
          requestId: question.requestId,
        },
      });
    } else {
      const channelId =
        question.kind === "chat"
          ? question.channelId
          : source?.from === "room"
            ? source.channelId
            : null;
      const room = channelId ? recordsByRoom.get(channelId) : undefined;
      if (room && question.kind === "chat" && !question.post && !agentOff(room.channel)) {
        const target = decisionOn(room.layout.cards, question);
        if (target) {
          showComparison(room.layout.id, target.id, question);
          return true;
        }
      }
      if (!room?.layout.cards.some((c) => c.reference === "room")) return false;
      const inline =
        question.kind === "thread" ||
        needsYouStore.drafts.hasChatDraft(question.id) ||
        needsYouStore.sends.of(question.id).sending ||
        needsYouStore.sends.of(question.id).failure !== null;
      const card = openChatTarget({
        channelId,
        ...(!inline && question.kind === "chat"
          ? { threadId: question.threadId, messageId: question.messageId }
          : {}),
      });
      if (!card) return false;
      // Visiting the very same question again should restore the keyboard, too.
      setQuestionFocus({
        canvas: room.layout.id,
        card: card.id,
        question: { ...question },
        inline,
      });
    }
    setDrawing(undefined);
    return true;
  }
  const needsYou = {
    dismiss: dismissReview,
    store: needsYouStore,
    behind: list,
    home: {
      workspaceId,
      report,
      notice,
      canvasOf,
      guide,
      onReview: () => setQuestionFocus(null),
      openChat: openChatTarget,
      openWidget: ({ canvasId, linkId }) => openThreadWidget({ canvas: canvasId, link: linkId }),
      openPath: (file) => runtime.openHomeFile(file),
    } satisfies NeedsYouHome,
  };
  // Points an unavailable widget at the source chosen in its place, such as
  // a file renamed or moved outside dohc. The widget keeps its spot and view.
  async function pointWidgetAt(target: { canvas: string; card: string }, chosen: Source) {
    let reference: string;
    try {
      reference = await referenceFor(workspaceId, chosen);
    } catch (cause) {
      if (!isUnanswered(cause)) refuseOn(target.canvas, [target.card]);
      report("Couldn’t point the widget at " + sourceName(chosen) + ".", cause, () =>
        pointWidgetAt(target, chosen),
      );
      return;
    }
    if (!live.current) return;
    await keepSource(reference, chosen);
    // The widget shows another source and view. Its place and size stay as they are.
    let found = false;
    const { changed, step } = change(target.canvas, (now) => ({
      ...now,
      cards: now.cards.map((card) => {
        if (card.id !== target.card || !isWorkCard(card)) return card;
        found = true;
        const { view: _view, ...rest } = card;
        const view =
          chosen.kind === "table" && chosen.recordId === undefined ? chosen.view : undefined;
        return { ...rest, reference, ...(view ? { view } : {}) };
      }),
    }));
    if (!found || !changed) return;
    seenOrStandIn(standIn, seenIn, target.canvas).restart(
      seenAs(target.card, chosen, initial.version.id),
    );
    announce("Changed the widget to " + sourceName(chosen) + ".", target.canvas, step);
  }
  const section = sheet === "settings" ? (runtime.syncSettings ? "sync" : settingsPage) : sheet;
  const showingAgents = section === "agents" || section === "add-agent";
  const sectionTitle =
    section === "earlier"
      ? "Earlier chats"
      : section === "publish" && publishRoot && deliveryEnabled
        ? "Publish app"
        : (SETTINGS_ROWS.find(({ page }) => page === (section === "add-agent" ? "agents" : section))
            ?.label ?? null);
  const inSettings = sheet === "settings" && sectionTitle !== null;
  function backToSettings() {
    deskCallbackRef.current.closeSync?.();
    setSettingsPage(null);
  }
  function openThreadWidget(target: { canvas: string; link: string }) {
    if (!records.some((record) => record.layout.id === target.canvas))
      return unavailableIds.includes(target.canvas)
        ? "dohc can't read this thread's canvas right now."
        : "This thread's canvas is no longer on this computer.";
    const card = "thread:" + target.link;
    select(target.canvas, id === target.canvas && expanded === card ? card : null);
    setThreadReveal({ canvas: target.canvas, link: target.link });
    return null;
  }
  function openChatTarget(target: {
    channelId?: string | null;
    threadId?: string;
    messageId?: string;
  }) {
    const { channelId, threadId, messageId } = target;
    const roomCanvas = channelId
      ? records.find((record) => record.channel.id === channelId)
      : undefined;
    const roomCard = roomCanvas?.layout.cards.find((card) => card.reference === "room");
    if (roomCanvas && roomCard) {
      select(
        roomCanvas.layout.id,
        roomCanvas.layout.id === id && expanded === roomCard.id ? roomCard.id : null,
      );
      setActive(roomCard.id);
      setRoomReveal({ canvas: roomCanvas.layout.id, card: roomCard.id });
      setRoomFocus(
        messageId || threadId
          ? {
              canvasId: roomCanvas.layout.id,
              ...(threadId ? { threadId } : {}),
              ...(messageId ? { messageId } : {}),
            }
          : null,
      );
      return roomCard;
    }
    show("earlier");
    setEarlierTarget({
      source: channelId ? `chat:${channelId}` : threadId ? `file:${threadId}` : "",
      thread: channelId && threadId ? threadId : "",
      ...(messageId ? { messageId } : {}),
    });
  }
  const listTitle =
    archive === "Settled" && !settledCount
      ? "Unavailable canvases"
      : (archive ?? "All") + " canvases";
  const mac = bridge().platform === "darwin";
  // Numbers follow the strip, even when only one filtered row remains.
  const numbered = list && !archive ? tabs.slice(0, 9) : [];
  const canvasList = list && (
    <div
      className="cv-pop cv-glass"
      ref={picker}
      tabIndex={-1}
      role="group"
      aria-label={listTitle}
      onKeyDown={canvasListKey}
    >
      <div className="cv-list-heading">
        {archive && current && (
          <button
            className="cv-icon"
            aria-label="Back to open canvases"
            onClick={() => openGroup(null)}
          >
            <ChevronLeft size={15} />
          </button>
        )}
        {listTitle}
      </div>
      {/* Each opening starts unfiltered, and typing re-renders only the list. */}
      <CanvasListFilter key={`${archive ?? "all"}:${listOpenKey}`} group={group}>
        {({ record: r, pinned, activity }) => {
          const { layout } = r;
          if (layout.deleted)
            return (
              <div key={layout.id} className="cv-option">
                <button
                  className="cv-row"
                  aria-label={`Restore ${layout.title}`}
                  onClick={() => {
                    // Undo puts a deleted canvas back as it was. Restore asks for it back.
                    reopen(layout.id);
                    void changeDeletion(r, false);
                  }}
                >
                  <RotateCcw size={15} />
                  <span>{layout.title}</span>
                  <small>Restore</small>
                </button>
              </div>
            );
          const slot = numbered.findIndex((tab) => tab.id === layout.id);
          return (
            <div key={layout.id} className="cv-option" data-active={layout.id === id}>
              <button
                className="cv-row"
                data-cv-open=""
                aria-keyshortcuts={slot < 0 ? undefined : (mac ? "Meta+" : "Control+") + (slot + 1)}
                onClick={() => selectTab(layout.id)}
              >
                {pinned ? <Pin size={14} /> : <span className="cv-disc" />}
                <span className="cv-canvas-name">
                  {layout.title}
                  <CanvasActivity activity={activity} />
                </span>
                {id === layout.id && <Check size={14} />}
                {slot >= 0 && <kbd aria-hidden>{(mac ? "⌘" : "Ctrl+") + (slot + 1)}</kbd>}
              </button>
              {archive ? (
                <button
                  className="cv-icon"
                  aria-label={`Delete ${layout.title}`}
                  onClick={() => deleteCanvas(r)}
                >
                  <Trash2 size={14} />
                </button>
              ) : (
                <button
                  className="cv-icon"
                  aria-label={pinned ? "Unpin" : "Pin"}
                  onClick={() => pin(layout.id)}
                >
                  {pinned ? <PinOff size={14} /> : <Pin size={14} />}
                </button>
              )}
            </div>
          );
        }}
      </CanvasListFilter>
      {!archive && settledCount > 0 && (
        <button className="cv-row" onClick={() => openGroup("Settled")}>
          <Archive size={15} />
          Settled <small>{settledCount}</small>
        </button>
      )}
      {!archive && deleted.length > 0 && (
        <button className="cv-row" onClick={() => openGroup("Deleted")}>
          <Trash2 size={15} />
          Deleted <small>{deleted.length}</small>
        </button>
      )}
      {unavailableIds.length > 0 && (
        <div>
          <p>
            Can’t open {unavailableIds.length} {unavailableIds.length === 1 ? "canvas" : "canvases"}
            . Check that each folder contains its original canvas.dohc.json and belongs to the same
            Room. If you moved a folder, put it back under its original name.
          </p>
          {unavailableIds.map((value) => (
            <p className="select-text break-all" key={value}>
              {canvasFolder(value)}
            </p>
          ))}
          <button className="cv-btn" onClick={() => refreshLayouts()}>
            Try again
          </button>
        </div>
      )}
    </div>
  );
  const workspaceActions: MenuEntry[] = [
    {
      id: "new",
      label: createLabel,
      icon: <Plus size={15} />,
      disabled: creating,
      onSelect: () => void create(),
    },
    ...roundActions,
    ...(!multiple && (settledCount || unavailableIds.length)
      ? [
          {
            id: "settled",
            label: settledCount ? "Settled canvases" : "Unavailable canvases",
            icon: <Archive size={15} />,
            onSelect: () => openGroup("Settled"),
          },
        ]
      : []),
    ...(!multiple && deleted.length
      ? [
          {
            id: "deleted",
            label: "Deleted canvases",
            icon: <Trash2 size={15} />,
            onSelect: () => openGroup("Deleted"),
          },
        ]
      : []),
    "separator",
    {
      id: "settings",
      label: "Settings",
      icon: <Settings2 size={15} />,
      onSelect: () => show("settings"),
    },
  ];
  // A settled canvas has no tab to hold its menu.
  if (current && (!multiple || lookingAtSettled))
    workspaceActions.push(
      "separator",
      { section: current.layout.title },
      ...canvasActions(current, false),
    );
  const lastVersionEpochRef = useRef(runtime.versionEpoch);
  useEffect(() => {
    if (lastVersionEpochRef.current === runtime.versionEpoch) return;
    lastVersionEpochRef.current = runtime.versionEpoch;
    refreshLayouts();
    void refresh();
    void lookup.retry();
  }, [runtime.versionEpoch, refreshLayouts, refresh, lookup.retry]);
  const stableRunningKeys = useRef(new Map<string, ReadonlySet<string>>());
  const stableCanvasNames = useRef(new Map<string, Readonly<Record<string, string>>>());
  const stableCanvasChangedFiles = useRef(new Map<string, Readonly<Record<string, number>>>());
  function stableActionsFor(canvas: string): CanvasActions {
    let entry = actionsFor.current.get(canvas);
    if (!entry) {
      const refreshLatest = (): CanvasActions | null => {
        const rec = layerDeskRef.current.recordsById.get(canvas);
        if (!rec) return null;
        layerDeskRef.current.context(rec);
        return actionsFor.current.get(canvas)?.latest ?? null;
      };
      const stable: CanvasActions = {
        open: (...args) => refreshLatest()?.open(...args) ?? Promise.resolve(),
        refuseAdd: () => refreshLatest()?.refuseAdd(),
        openSettings: (action) => refreshLatest()?.openSettings(action),
        openChat: (target) => refreshLatest()?.openChat?.(target),
        changeView: (key, view, defer) => {
          if (defer) return refreshLatest()?.changeView(key, view, defer);
          layerDeskRef.current.edit(canvas, (v) => changeView(v, key, view));
        },
      };
      entry = { latest: null, stable };
      actionsFor.current.set(canvas, entry);
    }
    return entry.stable;
  }
  const runningKeysForCanvas = (canvas: string): ReadonlySet<string> => {
    const nextKeys: string[] = [];
    for (const v of running) if (v.canvas === canvas) nextKeys.push(v.key);
    const prev = stableRunningKeys.current.get(canvas);
    if (prev && prev.size === nextKeys.length && nextKeys.every((k) => prev.has(k))) return prev;
    const next = new Set(nextKeys);
    stableRunningKeys.current.set(canvas, next);
    return next;
  };
  const namesForCanvas = (canvas: string): Readonly<Record<string, string>> => {
    const prefix = canvas + "/";
    const prev = stableCanvasNames.current.get(canvas);
    let same = prev !== undefined;
    let count = 0;
    for (const key in names) {
      if (!key.startsWith(prefix)) continue;
      count += 1;
      if (same && prev![key] !== names[key]) same = false;
    }
    if (same && prev && Object.keys(prev).length === count) return prev;
    const next: Record<string, string> = {};
    for (const key in names) {
      if (key.startsWith(prefix)) next[key] = names[key]!;
    }
    stableCanvasNames.current.set(canvas, next);
    return next;
  };
  const changedFilesForCanvas = (record: CanvasRecord): Readonly<Record<string, number>> => {
    const canvas = record.layout.id;
    const prev = stableCanvasChangedFiles.current.get(canvas);
    const next: Record<string, number> = {};
    let same = prev !== undefined;
    let count = 0;
    for (const card of record.layout.cards) {
      if (!isKnownCard(card)) continue;
      const src = sourceFor(card);
      if (src?.kind !== "file") continue;
      const rev = changedFiles[src.path];
      if (rev !== undefined && !(src.path in next)) {
        next[src.path] = rev;
        count += 1;
        if (same && prev![src.path] !== rev) same = false;
      }
    }
    if (same && prev && Object.keys(prev).length === count) return prev;
    stableCanvasChangedFiles.current.set(canvas, next);
    return next;
  };

  const layerDesk: LayerDeskBridge = {
    questionStore: needsYouStore,
    questionHome: needsYou.home,
    visit: (questions) => {
      if (guide(questions)) dismissReview.current?.();
    },
    compare: (canvas, decision, inRoom) => {
      const record = recordsById.get(canvas);
      if (!record || selected.current !== canvas || agentOff(record.channel)) return;
      const existing = decisionOn(record.layout.cards, decision);
      const question = needsYouStore.stack
        .view()
        .pending.find(
          (q) =>
            q.kind === "chat" &&
            !q.post &&
            q.threadId === decision.threadId &&
            q.messageId === decision.messageId &&
            q.channelId === record.channel.id,
        );
      if (inRoom) {
        const card = record.layout.cards.find((c) => c.reference === "room");
        if (card && question)
          setQuestionFocus({ canvas, card: card.id, question: { ...question }, inline: true });
        else notice("This question is no longer waiting here. Check the latest reply in Room.");
        return;
      }
      if (existing) return showComparison(canvas, existing.id, question);
      if (!question) {
        notice("This question is no longer waiting here. Check the latest reply in Room.");
        return;
      }
      let card: string | undefined;
      const { changed, step } = change(canvas, (layout) => {
        const arrived = decisionOn(layout.cards, decision);
        if (arrived) {
          card = arrived.id;
          return layout;
        }
        const placed = placeDecision(layout, decision);
        card = placed.card.id;
        placedHere.current.add(card);
        return placed.layout;
      });
      if (changed) announce("Added comparison to canvas.", canvas, step);
      if (card) showComparison(canvas, card, question);
    },
    closeQuestion: () => setQuestionFocus(null),
    recordsById,
    createFromSelection,
    jump,
    rememberJump,
    alsoOn: (card: string) =>
      current && !unreadable ? (otherPlacements(current.layout, card)[0]?.[1].canvases ?? []) : [],
    tidy,
    context,
    edit,
    show,
    setActive,
    setExpanded,
    setRunning,
    setDrawing,
    setFocusMode,
    setRecordsFor,
    setQuick,
    setRelink,
    setRoomFocus,
    cameras,
    position,
    tabs,
    notice,
    report,
    viewOf,
    threadsToClear,
    change,
    refuseOn,
    announce,
    removeWidgets,
    isOpen,
    startRunning,
    openApp,
    showAppAccess,
    showPublish,
    retryThreads: readThreads,
    retryLookup: async () => {
      await Promise.all([lookup.retry(), large.retry()]);
    },
    matchLanded,
    focusCreatedFile,
    claimCreatedList,
    focused,
    cancelAppOpen,
    openRequest,
    namesFor,
    launches,
    threadDrafts,
    roomReads,
    workspaceSync: !!workspace.sync,
    stage,
    setNames,
    setBoardAgain,
  };
  const layerDeskRef = useRef<LayerDeskBridge>(layerDesk);
  layerDeskRef.current = layerDesk;
  const undoKey = useEffectEvent((command: EditHistoryCommand) => {
    if (!id || sheet || expanded || drawing) return false;
    if (
      !canvasHears(document.activeElement) &&
      !document.activeElement?.closest(".cv-file-sets, .cv-set-slot")
    )
      return false;
    if (hasBlockingModal() || stage.current?.moving() || isTypingAhead()) return false;
    return undo.run(id, command === "undo" ? "before" : "after");
  });
  useEffect(() => onEditHistory(document.body, undoKey), []);
  // Warm the hot Library / Ctrl+K modal chunk after initial paint settles so
  // first open stays immediate while keeping startup JS small.
  useEffect(() => {
    let idleId: number | null = null;
    const timer = setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(() => {
          idleId = null;
          void LazyCanvasAdd.preload();
        });
      } else {
        void LazyCanvasAdd.preload();
      }
    }, 2000);
    return () => {
      clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, []);
  const deskCallbacks = {
    refresh,
    ctx,
    show,
    openSettingsSection,
    openAgentSettings,
    showAppAccess,
    showPublish,
    close,
    openChatTarget,
    openThreadWidget,
    retryDeletion,
    replacementFor,
    closeSync: runtime.syncSettings?.close,
    openSearch,
    closeTop,
    openCanvasNumber,
    create,
  };
  const deskCallbackRef = useRef(deskCallbacks);
  deskCallbackRef.current = deskCallbacks;
  const { registerDesk, openHomeFiles } = runtime;
  useEffect(() => {
    registerDesk({
      files,
      folders,
      canvasTitles,
      filePlacement: current ? "add" : creating || pendingPlan || versionMoves ? null : "start",
      refreshFiles: () => deskCallbackRef.current.refresh(),
      openCanvasSettings: (page) => deskCallbackRef.current.openSettingsSection(page),
      openAgentSettings: (agentId) => deskCallbackRef.current.openAgentSettings(agentId),
      showAppAccess: (...app) => deskCallbackRef.current.showAppAccess(...app),
      showPublish: (appRoot) => deskCallbackRef.current.showPublish(appRoot),
      openCanvasHistory: () => deskCallbackRef.current.show("history"),
      placeFileOnCanvas: (path) => {
        const desk = deskCallbackRef.current;
        if (current) desk.ctx?.open({ kind: "file", path });
        else {
          desk.close();
          void desk.create({ paths: [path] });
        }
      },
      importFiles: () => {
        const activeCtx = deskCallbackRef.current.ctx;
        if (!activeCtx) {
          openHomeFiles();
          return;
        }
        void importCanvasFiles(activeCtx);
      },
      openSearch: () => deskCallbackRef.current.openSearch(),
      closeTop: () => deskCallbackRef.current.closeTop(),
      openCanvasNumber: (number) => deskCallbackRef.current.openCanvasNumber(number),
      closeSheets: () => {
        deskCallbackRef.current.close();
      },
      openChat: (target) => deskCallbackRef.current.openChatTarget(target),
      openThreadWidget: (target) => deskCallbackRef.current.openThreadWidget(target),
    });
    return () => registerDesk(null);
  }, [
    registerDesk,
    openHomeFiles,
    files,
    folders,
    canvasTitles,
    current,
    creating,
    pendingPlan,
    versionMoves,
  ]);

  const startFirstCanvas = useEffectEvent(() => {
    if (!workspace.sync && !allRecords.length && !unavailableIds.length && !pendingPlan)
      void create();
  });
  useEffect(() => {
    if (runtime.workspaceStopped || !activation || handledActivationRef.current === activation.id)
      return;
    handledActivationRef.current = activation.id;
    if (activation.target === "first-canvas") startFirstCanvas();
    else runtime.openNoticeTarget(activation.target);
    onActivationHandled?.(activation.id);
  }, [activation, onActivationHandled, runtime]);
  return (
    <div
      className="cv-desk"
      onPointerDownCapture={(event) => {
        departures.current += 1;
        if (focusFile) setFocusFile(undefined);
        if (!(event.target as Element).closest("button:disabled")) navigateOnCreate.current = false;
      }}
      onKeyDownCapture={() => {
        navigateOnCreate.current = false;
      }}
      data-cv-focus={id && focusMode ? "" : undefined}
      data-cv-paper={id && styleFor(id)}
      data-cv-backdrop={id && backdropKind(id)}
    >
      <IntakeDeliveryMonitor
        workspace={workspace}
        retryRef={deliveryRetryRef}
        onProblem={setDeliveryProblem}
      />
      <PendingSendNotices />
      <CanvasFileRevision.Provider value={fileRevision}>
        {visited.map((record) => {
          const canvas = record.layout.id;
          const fileView = fileViews.get(canvas);
          const visible = canvas === id;
          const warmHere = visible || warmCanvases.includes(canvas) || unsavedInk.includes(canvas);
          const inkHere = filePaths.has(inkPath(canvasFolder(canvas)));
          const openingAppHere =
            openingApp && openingApp.key.startsWith(canvas + "/") ? openingApp : undefined;
          const background = shownBackground(canvas);
          return (
            <CanvasLayer
              key={canvas}
              record={record}
              seenIn={seenIn}
              standIn={standIn}
              versionId={initial.version.id}
              local={!workspace.sync}
              visible={visible}
              warmHere={warmHere}
              onUnsavedInk={onUnsavedInk}
              style={styleFor(canvas)}
              backgroundPage={background?.page}
              backgroundPageRevision={background?.page ? fileRevision(background.page) : ""}
              backgroundPicture={background && backgroundPicture(canvas)}
              camera={cameraFor(canvas)}
              wheelZoom={prefs.wheelZoom}
              activeId={visible ? active : null}
              offerHistory={visible && sheet === "history" ? offerHistory : undefined}
              expandedId={visible ? expanded : null}
              drawingHere={visible && drawing === canvas}
              drawHere={drawHere}
              inkHere={inkHere}
              canAsk={canAskFor(record)}
              canExitFocus={visible && focusMode && !list && !menu}
              agentLights={agentWatch.lights}
              localThreads={visible ? (localThreads ?? undefined) : undefined}
              loading={visible && localThreads === undefined && threads.error === null}
              threadsPending={visible ? threads.pending : false}
              threadsError={visible ? threads.error !== null : false}
              typingPaused={visible && (versionMoves || !!recovery?.active || unreadable)}
              offerThreads={visible ? Boolean(offerThreads) : false}
              pendingPlanMatches={pendingPlan?.id === canvas}
              canCreate={visible && !creating && !pendingPlan}
              offerFiles={visible && starterFiles.length > 0}
              fileView={fileView?.epoch === runtime.versionEpoch ? fileView.view : undefined}
              rememberFileView={rememberFileView}
              focusRoomHere={visible && focusRoom === canvas}
              roomFocusHere={visible && roomFocus?.canvasId === canvas ? roomFocus : null}
              questionHere={visible && questionFocus?.canvas === canvas ? questionFocus : null}
              roomRunning={Boolean(runFor(record))}
              focusFileHere={visible ? focusFile : undefined}
              sheetOpenHere={visible ? !!sheet : false}
              landingHere={visible ? landing : null}
              boardAgain={visible && boardAgain?.canvas === canvas ? boardAgain.files : undefined}
              opening={opening}
              lookupError={lookup.error !== null}
              lookupUnread={lookup.value?.unread}
              resolved={resolved}
              sourcesRef={sources}
              runningKeys={runningKeysForCanvas(canvas)}
              canvasNames={namesForCanvas(canvas)}
              canvasChangedFiles={changedFilesForCanvas(record)}
              filePaths={filePaths}
              deletedFolders={deletedFolders}
              exportPolicy={exportPolicy}
              largeFiles={largeFiles}
              missingFiles={missingFiles}
              homeContext={homeContext}
              openingAppHere={openingAppHere}
              stageRef={visible ? stage : null}
              updateSlot={visible ? updateSlot : null}
              zoomLabel={visible ? zoomLabel : undefined}
              actions={stableActionsFor(record.layout.id)}
              deskRef={layerDeskRef}
            />
          );
        })}
      </CanvasFileRevision.Provider>
      {starting && (
        <div className="cv-empty" role="status">
          Creating canvas…
        </div>
      )}
      {!current && !starting && (
        <div className="cv-empty cv-start">
          <h1>{firstCanvas ? "No canvases here yet" : "Ready for another canvas?"}</h1>
          {firstCanvas && hasFiles && <p>Your work is still here. Make a canvas to put it on.</p>}
          <button className="cv-primary" disabled={creating} onClick={() => void create()}>
            <Plus size={16} />
            {createLabel}
          </button>
          {firstCanvas && starterFiles.length > 0 && (
            <button className="cv-btn" onClick={() => show("start-with-files")}>
              <Layers size={16} /> Start with files
            </button>
          )}
          {hasFiles && (
            <button
              className="cv-btn"
              data-testid="canvas-home-browse-files"
              onClick={() => runtime.openHomeFiles()}
            >
              <Files size={15} />
              Browse files
            </button>
          )}
          {firstCanvas && (
            <EarlierChatsButton
              workspaceId={workspaceId}
              revision={revision}
              open={() => show("earlier")}
            />
          )}
          {!settledCount && unavailableIds.length > 0 && (
            <button className="cv-btn" onClick={() => openGroup("Settled")}>
              Unavailable canvases
            </button>
          )}
          {mapButton}
          {(["Settled", "Deleted"] as const).map(
            (name) =>
              (name === "Settled" ? settledCount : deleted.length) > 0 && (
                <button key={name} className="cv-btn" onClick={() => openGroup(name)}>
                  {name} canvases
                </button>
              ),
          )}
        </div>
      )}
      <div className="cv-top">
        <div className="cv-bar">
          {returnTo && origin && returnTo.to === id && (
            <button
              type="button"
              className="cv-icon"
              aria-label={"Back to " + origin.layout.title}
              title={"Back to " + origin.layout.title}
              onClick={returnFromJump}
            >
              <ArrowLeft size={18} />
            </button>
          )}
          {current ? (
            <Menu
              label="Workspace menu"
              topLayer
              align="start"
              width={245}
              open={menu}
              onOpenChange={setMenu}
              items={workspaceActions}
              trigger={(trigger) => (
                <button {...trigger} className="cv-brand" aria-label="Workspace menu">
                  <DohcMark size={23} title="" />
                  dohc
                  <ChevronDown size={14} />
                </button>
              )}
            />
          ) : (
            <span className="cv-brand">
              <DohcMark size={23} title="" />
              dohc
            </span>
          )}
        </div>
        {!current && canvasList}
        {runtime.openVersion && (
          <div
            className="cv-version"
            role="status"
            aria-label="Open version"
            title={runtime.openVersion.name}
          >
            <Layers size={15} aria-hidden />
            <span>
              {runtime.openVersion.name ? `Version: ${runtime.openVersion.name}` : "Not Main"}
            </span>
            <button
              className="cv-btn"
              disabled={runtime.openVersion.switching}
              onClick={runtime.openVersion.backToMain}
            >
              Back to Main
            </button>
          </div>
        )}
        {draftHere && !lookingAtSettled && (
          <div className="cv-version" aria-label="Rehearsal" role="group">
            <GitFork size={15} aria-hidden />
            <span title={outsideDraft ? "Other widgets may edit originals" : undefined}>
              {outsideDraft
                ? `Draft · ${outsideDraft} other ${outsideDraft === 1 ? "widget" : "widgets"}`
                : "Draft"}
            </span>
            {original ? (
              <>
                <button
                  className="cv-btn"
                  disabled={!canCompare}
                  title={
                    canCompare ? "Compare copied notes and lists" : "Both canvases must be private"
                  }
                  onClick={() => show("review-rehearsal")}
                >
                  Compare
                </button>
                <button
                  className="cv-btn"
                  title={original.layout.title}
                  onClick={() => selectTab(original.layout.id)}
                >
                  <ArrowLeft size={14} aria-hidden /> Original
                </button>
              </>
            ) : (
              <span>Original unavailable</span>
            )}
          </div>
        )}
        {lookingAtSettled && current && (
          <div
            className="cv-version"
            role="status"
            aria-label="Settled canvas"
            title={current.layout.title}
          >
            <Archive size={15} aria-hidden />
            <span>Settled: {current.layout.title}</span>
            <button
              className="cv-btn"
              onClick={() => {
                flushSync(() => reopen(current.layout.id));
                // This button is gone, so focus goes to the tab that came back.
                document.querySelector<HTMLElement>("[data-cv-tab][aria-current]")?.focus();
              }}
            >
              Reopen
            </button>
          </div>
        )}
        <span className="cv-saving" role="status">
          {creating ? "Creating…" : saving ? "Saving…" : ""}
          {recovery && later === review && (
            <button className="cv-btn" onClick={() => setLater(undefined)}>
              Review changes
            </button>
          )}
        </span>
        <div className="cv-tools">
          <span className="cv-update-slot" ref={setUpdateSlot} />
          {runtime.statusBar}
          {!(ctx && id) && <NeedsYou {...needsYou} />}
          {!id && (
            <button
              className="cv-icon"
              title="Settings"
              aria-label="Settings"
              onClick={() => show("settings")}
            >
              <Settings size={18} />
            </button>
          )}
          {id && (
            <>
              <button
                className="cv-icon"
                title={mac ? "Search  ⌘K" : "Search  Ctrl+K"}
                aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
                aria-label="Search"
                onPointerEnter={() => void LazyCanvasAdd.preload()}
                onFocus={() => void LazyCanvasAdd.preload()}
                onClick={() => show("find")}
              >
                <Search size={17} />
              </button>
              <button
                className="cv-icon"
                title="Show connections"
                aria-label="Show connections"
                onClick={() => show("connections")}
              >
                <Waypoints size={17} />
              </button>
              <button
                className="cv-icon"
                title="Canvas style"
                aria-label="Canvas style"
                onClick={() => show({ action: "style", canvas: id })}
              >
                <Palette size={17} />
              </button>
              <button
                className="cv-icon"
                title="History"
                aria-label="History"
                onClick={() => show("history")}
              >
                <History size={17} />
              </button>
            </>
          )}
        </div>
      </div>
      {ctx && id && (
        <NeedsYou {...needsYou}>
          {(controls) => (
            <CanvasFooter
              ctx={ctx}
              id={id}
              select={selectTab}
              expanded={!!expanded}
              focusMode={focusMode}
              toggleFocus={() => setFocusMode((v) => !v)}
              needsYou={controls}
              tabs={tabs}
              moveCanvas={moveCanvas}
              picker={
                <>
                  <button
                    className="cv-icon cv-all"
                    aria-label="All canvases"
                    title="All canvases"
                    ref={pickerButton}
                    aria-expanded={list}
                    onClick={() => (list ? setList(false) : openGroup(null))}
                  >
                    <MenuIcon size={17} />
                  </button>
                  {mapButton}
                  {canvasList}
                </>
              }
              create={() => void create()}
              createLabel={createLabel}
              creating={creating}
              add={(section) => {
                show("add");
                setQuick(section);
              }}
            >
              {drawHere && (
                <button
                  className="cv-icon"
                  aria-label="Draw on canvas"
                  title="Draw on canvas"
                  aria-pressed={drawing === id}
                  onClick={() => setDrawing(drawing === id ? undefined : id)}
                >
                  <PenLine size={16} />
                </button>
              )}
              <CanvasZoom stage={stage} label={zoomLabel} zoom={camera.zoom} />
            </CanvasFooter>
          )}
        </NeedsYou>
      )}
      {!runtime.workspaceStopped && (
        <>
          {sheet === "map" && canMap && (
            <LazyHomeMap
              workspaceId={workspaceId}
              current={id}
              active={active}
              camera={expanded ? undefined : camera}
              files={files}
              revision={revision}
              canvases={ordered
                .filter((tab) => tab.archive !== "Deleted" && !unavailableIds.includes(tab.id))
                .map((tab) => ({
                  layout: tab.record.layout,
                  style: tab.style,
                  pinned: tab.pinned,
                  settled: tab.archive === "Settled",
                  drawing:
                    filePaths.has(inkPath(canvasFolder(tab.id))) || unsavedInk.includes(tab.id),
                  activity: tab.activity,
                }))}
              unavailable={unavailableIds.length}
              refresh={() => refreshLayouts()}
              close={close}
              onWidget={jump}
              onCanvas={(canvas) => {
                if (canvas === id) return close();
                if (!records.some((r) => r.layout.id === canvas) || unavailableIds.includes(canvas))
                  return notice("That canvas is no longer available.");
                select(canvas);
                rememberJump(canvas);
              }}
            />
          )}
          {sheet === "start-with-files" && sheetOwner === id && canStartWithFiles && (
            <Panel title="Start with files" close={close} wide>
              <StartWithFiles
                files={starterFiles}
                titles={canvasTitles}
                offerSets={
                  extraTools &&
                  !workspace.sync &&
                  isMain(versionId) &&
                  (!current || canAskFor(current))
                }
                start={(paths, sets) => {
                  close();
                  if (ctx && id) {
                    rememberFileView(id, { picked: sets });
                    ctx.open(paths.map((path) => ({ kind: "file", path })));
                  } else void create({ paths, sets });
                }}
              />
            </Panel>
          )}
          {sheet === "rehearse" && sheetOwner === id && canStartRound && current && ctx && (
            <LazyCanvasRehearsal
              key={ctx.versionEpoch}
              ctx={ctx}
              layout={current.layout}
              visibility={listed.visibility}
              deletedFolders={deletedFolders}
              create={(round) => create({ round })}
              close={close}
            />
          )}
          {sheet === "review-rehearsal" &&
            sheetOwner === id &&
            current &&
            ctx &&
            draftHere &&
            canCompare &&
            original && (
              <LazyRehearsalReview
                key={ctx.versionEpoch}
                ctx={ctx}
                layout={current.layout}
                visibility={listed.visibility}
                deletedFolders={deletedFolders}
                book={draftHere}
                original={original}
                go={select}
                close={close}
              />
            )}
          {sheet === "next-round" && sheetOwner === id && canStartRound && current && ctx && (
            <LazyCanvasNextRound
              key={ctx.versionEpoch}
              ctx={ctx}
              layout={current.layout}
              names={namesForCanvas(current.layout.id)}
              visibility={listed.visibility}
              deletedFolders={deletedFolders}
              create={(round) => create({ round })}
              close={close}
            />
          )}
          {targeted?.action === "paste" &&
            targeted.canvas === id &&
            ctx &&
            (targeted.table ? (
              <LazyCanvasTablePaste
                ctx={ctx}
                text={targeted.text}
                at={targeted.table.at}
                synced={!!workspace.sync}
                close={close}
                pasteText={() => {
                  if (roomUse({ drawHere, sync: !!workspace.sync }, ctx.channel).confirmPaste)
                    show({
                      action: "paste",
                      canvas: targeted.canvas,
                      text: targeted.text,
                      files: [],
                    });
                  else {
                    close();
                    void pasteOnCanvas(ctx, targeted.text, []);
                  }
                }}
              />
            ) : (
              <CanvasPaste ctx={ctx} text={targeted.text} files={targeted.files} close={close} />
            ))}
          {targeted?.action === "style" && targetLayout && (
            <Panel title="Canvas style" close={close}>
              <CanvasStyle
                current={shownBackground(targetLayout.id) ? "Custom" : styleFor(targetLayout.id)}
                custom={
                  backgroundOf(targetLayout.id) && { picture: backgroundPicture(targetLayout.id) }
                }
                change={(style) => {
                  const canvas = targetLayout.id;
                  const custom = !!backgroundOf(canvas);
                  setPrefs((before) => {
                    const plain = before.plain?.filter((other) => other !== canvas);
                    return style === "Custom"
                      ? { ...before, plain }
                      : {
                          ...before,
                          styles: { ...before.styles, [canvas]: style },
                          plain: custom ? [...(plain ?? []), canvas] : plain,
                        };
                  });
                  close();
                }}
              />
            </Panel>
          )}
          {(sheet === "records" || sheet === "connections") && ctx && current && (
            <Panel title={sheet === "records" ? "Connected lists" : "Connections"} close={close}>
              <LazyCanvasData
                ctx={ctx}
                alsoOn={
                  sheet === "connections" && !unreadable ? otherPlacements(current.layout) : []
                }
                connections={sheet === "connections"}
                sources={current.layout.cards.flatMap((c) =>
                  sheet === "connections" || c.id === recordsFor ? (sourceFor(c) ?? []) : [],
                )}
                open={(source) => {
                  close();
                  const card = current.layout.cards.find((c) => {
                    const s = sourceFor(c);
                    return (
                      isWorkCard(c) &&
                      s?.kind === "table" &&
                      s.recordId === undefined &&
                      s.datasetId === source.datasetId &&
                      s.tableId === source.tableId &&
                      (!c.view || c.view.kind === "table")
                    );
                  });
                  if (card) setExpanded(card.id);
                  else ctx.open(source);
                }}
              />
            </Panel>
          )}
          {targeted?.action === "rename" && targetLayout && (
            <Panel title="Rename canvas" close={close}>
              <form
                className="cv-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const title = String(new FormData(e.currentTarget).get("title")).trim();
                  if (!title) return;
                  edit(targetLayout.id, (v) => ({ ...v, title, autoTitle: undefined }));
                  close();
                }}
              >
                <input
                  name="title"
                  autoFocus
                  required
                  onInvalid={(e) => refuse(e.currentTarget)}
                  pattern=".*\S.*"
                  title="Enter a name."
                  maxLength={64}
                  aria-label="Canvas name"
                  placeholder="Canvas name"
                  defaultValue={targetLayout.title}
                />
                <button className="cv-primary">Save</button>
              </form>
            </Panel>
          )}
          {current && id && (sheet === "new-thread" || sheet === "link-thread") && (
            <Panel
              busy={placingThread}
              title={sheet === "new-thread" ? "New T3 Code thread" : "Link T3 Code thread"}
              close={close}
            >
              <CanvasThreadPicker
                key={id + sheet}
                create={sheet === "new-thread"}
                busy={placingThread}
                setBusy={setPlacingThread}
                workspaceId={workspaceId}
                canvasId={id}
                bounds={threadBounds(current.layout)}
                placed={(link) => {
                  close();
                  setExpanded(null);
                  void readThreads().then(() => {
                    if (!live.current || selected.current !== id) return;
                    setActive("thread:" + link.id);
                    stage.current?.reveal(link.bounds, "nearest");
                  });
                }}
              />
            </Panel>
          )}
          {ctx && (sheet === "add" || sheet === "find" || sheet === "file") && (
            <LazyCanvasAdd
              onThread={relink || !localThreads ? undefined : show}
              ctx={
                relink
                  ? {
                      ...ctx,
                      // The first source chosen replaces the widget. Any more,
                      // such as other files copied from the device, are placed.
                      open: (chosen, at, intent) => {
                        const [one, ...rest] = Array.isArray(chosen) ? chosen : [chosen];
                        close();
                        if (one) void pointWidgetAt(relink, one);
                        if (rest.length) ctx.open(rest, at, intent);
                      },
                    }
                  : ctx
              }
              relink={!!relink}
              close={close}
              initialSection={quick}
              search={sheet === "find"}
              findCanvases={findCanvases}
              onOpenConversation={({ thread, message, room }) => {
                if (!room) {
                  runtime.openNoticeTarget({ to: "chat", thread, message });
                  return;
                }
                const record = records.find((r) => r.layout.roomId === room);
                if (!record) return ctx.notice("This Room is no longer available.");
                openChatTarget({
                  channelId: record.channel.id,
                  threadId: thread,
                  messageId: message,
                });
              }}
              onOpenWidget={jump}
              deletedFolders={deletedFolders}
              onOpenCanvas={(folder) => openCanvas(folder.slice("canvas-".length))}
              {...(relink ? {} : { onBrowseFiles: browseFiles })}
              filePath={file || undefined}
              preview={(path, match, landed) => (
                <CanvasFile
                  ctx={ctx}
                  path={path}
                  {...(match ? { scrollTarget: match } : {})}
                  {...(landed ? { onScrollConsumed: landed } : {})}
                  revision={anyFile + (changedFiles[path] ?? 0) + (goneFiles[path] ?? 0)}
                />
              )}
            />
          )}
          {sheet === "history" && ctx && (
            <LazyCanvasHistory
              close={close}
              openHomeHistory={showAllChanges}
              addToDraft={(answer) => {
                close();
                addAnswerToRoom(ctx, answer);
              }}
              listsPending={existing.pending || lookup.pending}
              lists={
                current &&
                !unreadable &&
                lookup.value &&
                !sourcesChanging &&
                !lookup.error &&
                !existing.error
                  ? listHistoryCards(
                      current.layout.cards,
                      lookup.value,
                      listed.visibility,
                      filePaths,
                      deletedFolders,
                      histories,
                    ).map((list) => ({
                      ...list,
                      open: () => {
                        close();
                        setExpanded(list.id);
                        list.open();
                      },
                    }))
                  : []
              }
              ctx={{
                ...ctx,
                open: (source) => {
                  if (!Array.isArray(source) && source.kind === "file") {
                    show("file");
                    setFile(source.path);
                  }
                },
              }}
            />
          )}
          {(sheet === "settings" || sectionTitle) && (
            <Panel
              title={sectionTitle ?? "Settings"}
              back={inSettings}
              wide={sectionTitle !== null && section !== "publish"}
              close={inSettings ? backToSettings : close}
            >
              {sheet === "settings" && (
                <div className="cv-prefs" hidden={inSettings}>
                  {!id && (
                    <>
                      <button className="cv-row" onClick={() => runtime.openHomeFiles()}>
                        <Files size={16} />
                        Files
                      </button>
                      <button className="cv-row" onClick={() => runtime.openHomeHistory()}>
                        <History size={16} />
                        History
                      </button>
                    </>
                  )}
                  <div className="cv-choice">
                    <span>Appearance</span>
                    {(["system", "light", "dark"] as const).map((themeMode, i) => {
                      const Icon = [Monitor, Sun, Moon][i]!;
                      return (
                        <button
                          className="cv-icon"
                          key={themeMode}
                          aria-label={themeMode}
                          title={themeMode}
                          aria-pressed={settings?.settings.appearance.themeMode === themeMode}
                          onClick={() => {
                            if (settings) {
                              const base = settings.settings;
                              void bridge()
                                .setUserSettings({
                                  base,
                                  settings: {
                                    ...base,
                                    appearance: { ...base.appearance, themeMode },
                                  },
                                })
                                .catch((cause) => report("Couldn’t change appearance.", cause));
                            }
                          }}
                        >
                          <Icon size={16} />
                        </button>
                      );
                    })}
                  </div>
                  <label className="cv-choice">
                    <span>Scroll wheel zoom</span>
                    <input
                      type="checkbox"
                      checked={prefs.wheelZoom ?? true}
                      onChange={(event) => {
                        const wheelZoom = event.currentTarget.checked;
                        setPrefs((p) => ({ ...p, wheelZoom }));
                      }}
                    />
                  </label>
                  <SoundChoice />
                  <ExtraToolsChoice />
                  {SETTINGS_ROWS.map(({ page, label, Icon }) => (
                    <button
                      key={page}
                      className="cv-row"
                      data-testid={`canvas-settings-${page}`}
                      onClick={
                        page === "sync" ? runtime.openSyncSettings : () => setSettingsPage(page)
                      }
                    >
                      <Icon size={16} />
                      {label}
                      {page === "publish" && deliveryProblem && <small>Check delivery</small>}
                      <ChevronRight size={15} />
                    </button>
                  ))}
                  <button
                    className="cv-row"
                    data-testid="canvas-settings-manage"
                    onClick={runtime.manageWorkspaces}
                  >
                    <LayoutGrid size={16} />
                    Manage workspaces
                  </button>
                  <button className="cv-row" onClick={() => setSettingsPage("earlier")}>
                    <History size={16} />
                    Earlier chats
                    <ChevronRight size={15} />
                  </button>
                  <button
                    className="cv-row"
                    onClick={() =>
                      void openExistingFolder((cause) =>
                        report("Couldn’t open this folder.", cause),
                      ).then(openFolder)
                    }
                  >
                    <FolderOpen size={16} />
                    Open folder
                  </button>
                  {workspaces
                    .filter((w) => w.workspaceId !== workspaceId && !w.shareView)
                    .map((w) => (
                      <button
                        key={w.workspaceId}
                        className="cv-row"
                        title={w.rootPath}
                        onClick={() => openFolder(w)}
                      >
                        <FolderOpen size={16} />
                        {basenameOf(w.rootPath)}
                      </button>
                    ))}
                  {runtime.update.step ? (
                    <button
                      className="cv-row"
                      data-testid="canvas-settings-update"
                      disabled={runtime.update.step.action === null}
                      onClick={() => {
                        const action = runtime.update.step?.action;
                        if (action) void runtime.update.run(action);
                      }}
                    >
                      <ArrowUpRight size={16} />
                      {runtime.update.step.label}
                    </button>
                  ) : null}
                  <button
                    className="cv-row"
                    onClick={() =>
                      void bridge()
                        .openUserSettingsFile()
                        .catch((cause) => report("Couldn’t open settings.", cause))
                    }
                  >
                    <ArrowUpRight size={16} />
                    Open settings file
                  </button>
                </div>
              )}
              {section === "publish" &&
                (deliveryEnabled ? (
                  <LazyCanvasPublish
                    workspaceId={workspaceId}
                    appRoot={publishRoot}
                    receive={async () => deliveryRetryRef.current?.()}
                    onOpenSync={() => {
                      show("settings");
                      runtime.openSyncSettings();
                    }}
                  />
                ) : (
                  <LazyCanvasSyncedPublishedApps
                    workspaceId={workspaceId}
                    onSelect={(root) => {
                      close();
                      setSyncedPublishRoot(root);
                    }}
                    onOpenSync={runtime.openSyncSettings}
                    receive={
                      workspace.sync === "paused"
                        ? undefined
                        : async () => deliveryRetryRef.current?.()
                    }
                  />
                ))}
              {showingAgents && (
                <LazyCanvasAgents
                  key={sheet === "add-agent" ? "add" : "agents"}
                  workspaceId={workspaceId}
                  settings={settings}
                  report={report}
                  notice={notice}
                  name={workspaceName(workspace)}
                  onBackToRoom={
                    sheet === "add-agent"
                      ? (added) => {
                          close();
                          if (added && id) setFocusRoom(id);
                        }
                      : undefined
                  }
                  openAgent={agentFocus ?? undefined}
                />
              )}
              {section === "automations" && (
                <div
                  className="flex flex-col gap-6"
                  data-testid="canvas-settings-automations-panel"
                >
                  <LazyScheduleHostRow workspaceId={workspaceId} onError={report} />
                  <LazyWorkspaceWebhooksSettings workspaceId={workspaceId} onError={report} />
                </div>
              )}
              {section === "secrets" && (
                <LazyWorkspaceSecretsSettings workspaceId={workspaceId} onError={report} />
              )}
              {section === "sync" && runtime.syncSettings?.content}
              {section === "privacy" && (
                <LazyReportsPrivacyContent {...runtime.notices.privacySettings} />
              )}
              {section === "earlier" && (
                <EarlierChats
                  workspaceId={workspaceId}
                  report={report}
                  canvasTitles={canvasTitles}
                  initialSource={earlierTarget?.source}
                  initialThread={earlierTarget?.thread}
                  initialMessage={earlierTarget?.messageId}
                />
              )}
            </Panel>
          )}
          {recovery && restored && review !== later && current && (
            <Panel
              title={recovery.active ? "Review layout changes" : "Recover unsaved changes?"}
              close={() => setLater(review)}
            >
              <p>
                {recovery.disk.layout.deleted ? (
                  "This canvas was deleted on another device or in another window. Restoring your draft brings it back. Keep saved to accept the deletion."
                ) : (
                  <>
                    Saved “{recovery.disk.layout.title}” has {widgetCount(recovery.disk.layout)}.
                    Restoring gives you “{restored.title}” with {widgetCount(restored)}.{" "}
                    {merged
                      ? "Restoring combines your edits with the saved layout."
                      : "Restoring replaces the saved layout and title."}{" "}
                    Keeping the saved layout discards your version. Files, data and messages stay
                    the same.
                  </>
                )}
              </p>
              {unreadable && (
                <p>
                  Can’t read the saved layout. It may need a newer dohc. If dohc is up to date,
                  repair the canvas file and its Room to continue.
                </p>
              )}
              {running.some((v) => v.canvas === id) && (
                <p>
                  Save unfinished forms before changing layouts. Apps and web pages removed from the
                  canvas will close.
                </p>
              )}
              <footer>
                <button
                  className="cv-btn"
                  disabled={!!saving || unreadable}
                  onClick={() => resolveDraft(recovery, "discard")}
                >
                  Keep saved
                </button>
                <button
                  className="cv-primary"
                  disabled={!!saving || unreadable}
                  onClick={() => resolveDraft(recovery, "restore")}
                >
                  Restore draft
                </button>
              </footer>
            </Panel>
          )}
          {appAccess && (
            <LazyOwnerAppReviewDialog
              workspaceId={workspaceId}
              appRoot={appAccess.root}
              version={appVersion(appAccess.versionId, openVersion)}
              title={basenameOf(appAccess.root)}
              reportError={report}
              onCollectionsChange={refresh}
              visible
              onClose={() => setAppAccess(null)}
              onReopen={() => showAppAccess(appAccess.root, appAccess.versionId)}
            />
          )}
          {syncedPublishRoot && (
            <LazyOwnerAppReviewDialog
              workspaceId={workspaceId}
              appRoot={syncedPublishRoot}
              title={basenameOf(syncedPublishRoot)}
              publishOnly
              access={{
                context: runtime.accessContext,
                server: runtime.accessContext.server ?? null,
              }}
              reportError={report}
              onCollectionsChange={refresh}
              visible
              onClose={() => setSyncedPublishRoot(null)}
              onReopen={() => setSyncedPublishRoot(syncedPublishRoot)}
            />
          )}
        </>
      )}
    </div>
  );
}

type QuestionFocus = {
  canvas: string;
  card: string;
  question: WaitingQuestion;
  inline?: boolean;
  thread?: { id: string; childId?: string; title: string; requestId: string | null };
};
interface LayerDeskBridge {
  questionStore: NeedsYouStore;
  questionHome: NeedsYouHome;
  visit: Visit;
  compare: (canvas: string, decision: DecisionCard["decision"], inRoom?: boolean) => void;
  closeQuestion: () => void;
  recordsById: Map<string, CanvasRecord>;
  jump: (place: { canvas: string; card: string; reference: string }) => void;
  rememberJump: (canvas: string) => void;
  alsoOn: (card: string) => { id: string; label: string; onSelect: () => void }[];
  tidy: (canvas: string, ids: readonly string[]) => void;
  createFromSelection: (canvas: string, ids: readonly string[]) => void;
  context: (record: CanvasRecord) => CanvasContext;
  edit: (canvas: string, update: (layout: Layout) => Layout) => boolean;
  show: (next: Sheet) => void;
  setActive: Dispatch<SetStateAction<string | null>>;
  setExpanded: Dispatch<SetStateAction<string | null>>;
  setRunning: Dispatch<SetStateAction<View[]>>;
  setDrawing: Dispatch<SetStateAction<string | undefined>>;
  setFocusMode: Dispatch<SetStateAction<boolean>>;
  setRecordsFor: Dispatch<SetStateAction<string | undefined>>;
  setQuick: Dispatch<SetStateAction<QuickSection | { address: string } | undefined>>;
  setRelink: Dispatch<SetStateAction<{ canvas: string; card: string } | null>>;
  setRoomFocus: Dispatch<
    SetStateAction<{ canvasId: string; threadId?: string; messageId?: string } | null>
  >;
  cameras: RefObject<Record<string, Camera>>;
  position: RefObject<CanvasPosition | null>;
  tabs: ReadonlyArray<{ id: string; title: string }>;
  notice: CanvasContext["notice"];
  report: CanvasContext["report"];
  viewOf: (canvas: string) => { center: Point; size: Pick<Bounds, "width" | "height"> };
  threadsToClear: (canvas: string) => Promise<readonly CanvasThreadLink[]>;
  change: (
    canvas: string,
    update: (layout: Layout) => Layout,
    more?: Partial<Omit<Step, "cards">>,
  ) => { changed: boolean; step: Step; saving: Promise<unknown> | undefined };
  refuseOn: (canvas: string, ids: readonly string[]) => void;
  announce: (message: string, canvas: string, step: Step) => void;
  isOpen: (canvas: string, card: string) => boolean;
  removeWidgets: (canvas: string, cards: readonly Card[], threads: ThreadChange[]) => void;
  startRunning: (target: View) => void;
  openApp: (canvas: string, card: string, root: string, direct: boolean) => void;
  showAppAccess: (root: string, versionId?: string) => void;
  showPublish: (path: string) => void;
  retryThreads: () => Promise<void>;
  retryLookup: () => Promise<void>;
  matchLanded: (nonce: number) => void;
  focusCreatedFile: (page: PageEditor | null) => void;
  claimCreatedList: () => boolean;
  focused: () => void;
  cancelAppOpen: () => void;
  openRequest: RefObject<number>;
  namesFor: RefObject<Map<string, (title: string) => void>>;
  launches: RefObject<Map<string, string>>;
  threadDrafts: RefObject<ThreadDrafts>;
  roomReads: ChatThreadReads;
  workspaceSync: boolean;
  stage: RefObject<CanvasStageHandle | null>;
  setNames: Dispatch<SetStateAction<Record<string, string>>>;
  // Opens a board's choices once its canvas is ready for them.
  setBoardAgain: (again: { canvas: string; files: readonly PlacedFile[] } | null) => void;
}

type CanvasLayerProps = {
  record: CanvasRecord;
  visible: boolean;
  warmHere: boolean;
  // What this person has seen here is kept under this. Null until it is known who they are.
  seenIn: string | null;
  standIn: string;
  // The version this canvas was read in.
  versionId: string;
  // Its Collections are this computer's own.
  local: boolean;
  onUnsavedInk: (canvas: string, unsaved: boolean) => void;
  style: string;
  backgroundPage: string | undefined;
  backgroundPageRevision: string;
  backgroundPicture: string | undefined;
  camera: Camera;
  wheelZoom: boolean | undefined;
  activeId: string | null;
  offerHistory?: (id: string, name: string, open: () => void) => () => void;
  expandedId: string | null;
  drawingHere: boolean;
  drawHere: boolean;
  inkHere: boolean;
  canAsk: boolean;
  canExitFocus: boolean;
  agentLights: AgentLights;
  localThreads: readonly CanvasThreadLink[] | undefined;
  loading: boolean;
  threadsPending: boolean;
  threadsError: boolean;
  typingPaused: boolean;
  offerThreads: boolean;
  pendingPlanMatches: boolean;
  canCreate: boolean;
  offerFiles: boolean;
  fileView?: FileSetView;
  rememberFileView: (canvas: string, view: FileSetView) => void;
  focusRoomHere: boolean;
  roomFocusHere: { canvasId: string; threadId?: string; messageId?: string } | null;
  questionHere: QuestionFocus | null;
  roomRunning: boolean;
  focusFileHere: string | undefined;
  sheetOpenHere: boolean;
  landingHere: { card: string; heading?: HeadingTarget; match?: ScrollTarget } | null;
  boardAgain: readonly PlacedFile[] | undefined;
  opening: boolean;
  lookupError: boolean;
  lookupUnread: ReadonlySet<string> | undefined;
  resolved: ReadonlyMap<string, Source> | undefined;
  sourcesRef: RefObject<Map<string, Source>>;
  runningKeys: ReadonlySet<string>;
  canvasNames: Readonly<Record<string, string>>;
  canvasChangedFiles: Readonly<Record<string, number>>;
  filePaths: ReadonlySet<string>;
  deletedFolders: ReadonlySet<string>;
  exportPolicy: ReturnType<typeof prepareVisibilityPolicy> | null;
  largeFiles: ReadonlyMap<string, LargeFileSync>;
  missingFiles: ReadonlyMap<string, LargeFileSync>;
  homeContext: HomeContext;
  openingAppHere: OpenAppRequest | undefined;
  stageRef: RefObject<CanvasStageHandle | null> | null;
  updateSlot: HTMLSpanElement | null;
  zoomLabel: RefObject<HTMLButtonElement | null> | undefined;
  actions: CanvasActions;
  deskRef: RefObject<LayerDeskBridge>;
};

const CanvasLayer = memo(function CanvasLayer({
  record,
  visible,
  warmHere,
  seenIn,
  standIn,
  versionId,
  local,
  onUnsavedInk,
  style,
  backgroundPage,
  backgroundPageRevision,
  backgroundPicture,
  camera,
  wheelZoom,
  offerHistory,
  activeId,
  expandedId,
  drawingHere,
  drawHere,
  inkHere,
  canAsk,
  canExitFocus,
  agentLights,
  localThreads,
  loading,
  threadsPending,
  threadsError,
  typingPaused,
  offerThreads,
  pendingPlanMatches,
  canCreate,
  offerFiles,
  fileView,
  rememberFileView,
  focusRoomHere,
  roomFocusHere,
  questionHere,
  roomRunning,
  focusFileHere,
  sheetOpenHere,
  landingHere,
  boardAgain,
  opening,
  lookupError,
  lookupUnread,
  resolved,
  sourcesRef,
  runningKeys,
  canvasNames,
  canvasChangedFiles,
  filePaths,
  deletedFolders,
  exportPolicy,
  largeFiles,
  missingFiles,
  homeContext,
  openingAppHere,
  stageRef,
  updateSlot,
  zoomLabel,
  actions,
  deskRef,
}: CanvasLayerProps) {
  const canvas = record.layout.id;
  const folder = canvasFolder(canvas);
  const { workspaceId, openVersion, report } = homeContext;
  const contextForCard = useMemo<CanvasContext>(
    () => ({
      ...actions,
      ...homeContext,
      channel: record.channel,
      folder,
      title: record.layout.title,
      directOpen: canAsk && !openVersion,
    }),
    [actions, homeContext, record.channel, folder, record.layout.title, canAsk, openVersion],
  );
  const sourceFor = useCallback(
    (card: Card) => cardSource(card, resolved ?? sourcesRef.current),
    [resolved, sourcesRef],
  );
  const cards = useMemo(() => record.layout.cards.filter(desktopCard), [record.layout.cards]);
  const fileLabels = useMemo(
    () =>
      fileDetails(
        cards.flatMap((card) => {
          const source = sourceFor(card);
          return source?.kind === "file" ? [source.path] : [];
        }),
        contextForCard.canvasTitles,
      ),
    [cards, sourceFor, contextForCard.canvasTitles],
  );
  const comparisons = useMemo(() => cards.filter(isDecisionCard), [cards]);
  const compare = useCallback(
    (decision: DecisionCard["decision"], inRoom?: boolean) =>
      deskRef.current.compare(canvas, decision, inRoom),
    [canvas, deskRef],
  );
  const privateRoom = !agentOff(record.channel);
  const seen = useSeenCanvas(standIn, seenIn, canvas, local);
  useEffect(() => {
    // Threads load on their own, and only for the canvas on screen.
    if (visible && !loading && !threadsError)
      seen.keep(
        new Set([
          ...record.layout.cards.map((card) => seenAs(card.id, undefined, versionId)),
          ...(localThreads ?? []).map((link) => "thread:" + link.id),
        ]),
        versionId,
      );
  }, [seen, record.layout.cards, localThreads, visible, loading, threadsError, versionId]);
  const placements = useMemo<Placement[]>(() => {
    const front = nextZ(record.layout.cards);
    const next: Placement[] = cards.map((c) => ({
      ...(isDecisionCard(c)
        ? {
            id: c.id,
            bounds: c.bounds,
            source: null,
            decision: privateRoom ? c.decision : undefined,
          }
        : placement(c, sourceFor(c))),
      z: visible && c.id === activeId ? front : c.z,
      seenAs: seenAs(c.id, sourceFor(c), versionId),
    }));
    for (const link of localThreads ?? []) {
      const key = "thread:" + link.id;
      next.push({
        id: key,
        bounds: link.bounds,
        source: null,
        privateThread: true,
        z: key === activeId ? front + 1 : front - 1,
      });
    }
    return next;
  }, [
    record.layout.cards,
    cards,
    sourceFor,
    visible,
    activeId,
    localThreads,
    versionId,
    privateRoom,
  ]);
  useEffect(() => {
    if (visible && !loading && isMain(versionId) && resolved) seen.rememberPages(placements);
  }, [visible, loading, versionId, resolved, seen, placements]);
  const root = useRef<HTMLDivElement>(null);
  useSparks(root, seen, workspaceId, placements, visible);
  const visit = useCallback<Visit>((questions) => deskRef.current.visit(questions), [deskRef]);
  const roomId = record.channel.id;
  const answers = useMemo(
    () => roomAnswers({ workspaceId, channel: record.channel, report }),
    [workspaceId, record.channel, report],
  );
  const lightsHere = useMemo(
    () => ({ lights: agentLights, canvasId: canvas, roomId }),
    [agentLights, canvas, roomId],
  );
  const threadsByKey = useMemo(() => {
    if (!localThreads?.length) return null;
    const map = new Map<string, CanvasThreadLink>();
    for (const link of localThreads) map.set("thread:" + link.id, link);
    return map;
  }, [localThreads]);
  // Once Draw has opened here, the drawing stays: its first file may still be on the way.
  const [drew, setDrew] = useState(drawingHere);
  if (drawingHere && !drew) setDrew(true);
  const [edges, setEdges] = useState<readonly PlayEdge[]>([]);
  type Tool =
    | "play"
    | "lens"
    | "story"
    | readonly Placement[]
    | { action: "board" | "copy"; files: readonly PlacedFile[]; choose?: boolean };
  const [opened, setOpened] = useState<{ tool: Tool; epoch?: number } | null>(null);
  const [story, setStory] = useState<{ paths: string[]; endings: boolean; epoch?: number }>();
  const tool = opened?.tool;
  const paperHere =
    visible && drawHere && isMain(versionId) && !openVersion && !drawingHere && !pendingPlanMatches;
  const toolsHere = paperHere && !expandedId && !loading;
  // While a remembered thread is loading, hold keystrokes but leave the
  // stage expanded. Paste, drops and double-click must not create files.
  const blankPaper =
    paperHere &&
    (!expandedId || expandedId.startsWith("thread:")) &&
    !typingPaused &&
    !sheetOpenHere &&
    canAsk &&
    !inkHere &&
    !threadsError &&
    !placements.length;
  const canType = blankPaper && !expandedId && !loading && !threadsPending;
  const offerStory = canType && canLinkInRoom(record.channel);
  // An optional shortcut through the five files we just placed. Leave no
  // marker or lesson state behind in the canvas or in the files.
  const storyHere = story && visible && canAsk && story.epoch === contextForCard.versionEpoch;
  if (story && !storyHere) setStory(undefined);
  const pair =
    storyHere && toolsHere && !tool && !sheetOpenHere && placements.length === story.paths.length
      ? (story.endings ? story.paths.slice(3) : story.paths.slice(1, 3)).flatMap((path) =>
          placements.filter((p) => p.source?.kind === "file" && p.source.path === path),
        )
      : [];
  // The thread query belongs to the visible canvas. Let its committed answer
  // decide whether to create a note, with the same editor hold as a ready canvas.
  const waiting = blankPaper && !tool && !canType;
  const takeWords = useRef<(() => string) | null>(null);
  useLayoutEffect(() => {
    return () => {
      takeWords.current?.();
      takeWords.current = null;
    };
  }, [contextForCard.versionEpoch]);
  const firstLetter = useCallback(
    (text: string) => {
      if (waiting) takeWords.current = holdFirstWords(text);
      else void createMarkdown(contextForCard, { firstLetter: text });
    },
    [contextForCard, waiting],
  );
  useLayoutEffect(() => {
    if (waiting || !takeWords.current) return;
    const text = takeWords.current();
    takeWords.current = null;
    if (!canType || tool || !text.trim() || !root.current) return;
    if (!root.current.closest("[inert], [hidden]")) firstLetter(text);
  }, [waiting, canType, tool, firstLetter]);
  // A sleeping layer stays mounted. Never resume its dialog or a draft for a replaced file.
  const canLink = visible && drawHere && !pendingPlanMatches && canLinkInRoom(record.channel);
  const canUseFiles = toolsHere && canAsk && canLink && !storyHere && !lookupError;
  const batch = tool && typeof tool !== "string" && "action" in tool ? tool : null;
  const selectedFiles = tool && typeof tool !== "string" && !("action" in tool) ? tool : null;
  const requiredFiles = batch?.files ?? selectedFiles;
  const sameFiles = useMemo(() => {
    if (!requiredFiles) return true;
    const byId = new Map(placements.map((p) => [p.id, p]));
    return requiredFiles.every((file) => {
      const p = byId.get(file.id);
      return (
        p &&
        p.reference === file.reference &&
        p.source?.kind === "file" &&
        file.source?.kind === "file" &&
        p.source.path === file.source.path
      );
    });
  }, [placements, requiredFiles]);
  const images = selectedFiles && canCompareImages(selectedFiles);
  const picture =
    selectedFiles?.length === 1 && isWallPicture(selectedFiles[0]) ? selectedFiles[0] : null;
  const canTryPicture =
    local && toolsHere && !!seenIn && !lookupError && canLinkInRoom(record.channel);
  const available =
    toolsHere &&
    !sheetOpenHere &&
    opened?.epoch === contextForCard.versionEpoch &&
    (tool !== "story" || offerStory) &&
    (!picture || canTryPicture) &&
    (!batch || canUseFiles) &&
    sameFiles;
  if (tool && !available) setOpened(null);
  const playing = available && tool === "play";
  const setTool = useCallback(
    (tool: Tool) => setOpened({ tool, epoch: contextForCard.versionEpoch }),
    [contextForCard.versionEpoch],
  );
  const tryNote = useCallback((p: Placement) => setTool([p]), [setTool]);
  const chooseFiles = useCallback(
    (action: "board" | "copy", files: readonly PlacedFile[]) => setTool({ action, files }),
    [setTool],
  );
  const closeTool = useCallback(() => setOpened(null), []);
  useEffect(() => {
    if (!boardAgain || !canUseFiles || sheetOpenHere) return;
    setTool({ action: "board", files: boardAgain, choose: true });
    deskRef.current.setBoardAgain(null);
  }, [boardAgain, canUseFiles, sheetOpenHere, setTool, deskRef]);
  const ink = useMemo(
    () =>
      warmHere && drawHere && (inkHere || drew)
        ? {
            ctx: contextForCard,
            active: drawingHere && !expandedId,
            exists: inkHere,
            onEdges: setEdges,
            canAsk,
            dark: style === "Dusk",
            onReady: () => {
              const d = deskRef.current;
              if (visible && !playing && !d.position.current && !expandedId)
                d.stage.current?.restore(null);
            },
            close: () => deskRef.current.setDrawing(undefined),
            onUnsaved: (unsaved: boolean) => onUnsavedInk(record.layout.id, unsaved),
            cards,
          }
        : undefined,
    [
      warmHere,
      drawHere,
      inkHere,
      drew,
      playing,
      drawingHere,
      contextForCard,
      expandedId,
      canAsk,
      style,
      visible,
      cards,
      deskRef,
      onUnsavedInk,
      record.layout.id,
    ],
  );
  const onExitFocus = useMemo(
    () => (canExitFocus ? () => deskRef.current.setFocusMode(false) : undefined),
    [canExitFocus, deskRef],
  );
  const onCamera = useCallback(
    (next: Camera, chosen: CanvasPosition | null) => {
      const d = deskRef.current;
      d.cameras.current[canvas] = next;
      // A tour borrows the camera. Keep the person's reading position for the next visit.
      if (visible && !playing) d.position.current = chosen;
    },
    [canvas, visible, playing, deskRef],
  );
  const onFocus = useCallback(
    (key: string) => {
      if (!visible) return;
      const d = deskRef.current;
      d.setActive(key);
      const focusedAppKey = appKey(canvas, key);
      d.setRunning((before) => {
        const index = before.findIndex((v) => v.key === focusedAppKey);
        if (index === -1 || index === before.length - 1) return before;
        const entry = before[index]!;
        return [...before.slice(0, index), ...before.slice(index + 1), entry];
      });
    },
    [canvas, visible, deskRef],
  );
  const onMove = useCallback(
    (moves: readonly Move[], input: MoveInput) => {
      const places = new Map(moves.map(({ id, to }) => [id, to]));
      const threads = moves.flatMap(({ id, from, to }) => {
        const link = threadsByKey?.get(id);
        return link && !sameBounds(from, to) ? [{ linkId: link.id, before: from, after: to }] : [];
      });
      return deskRef.current.change(canvas, (v) => moveCards(v, places), {
        threads,
        nudge: input === "key",
      }).saving;
    },
    [canvas, threadsByKey, deskRef],
  );
  const alsoOn = useCallback((card: string) => deskRef.current.alsoOn(card), [deskRef]);
  const onPeekJump = useCallback(() => deskRef.current.rememberJump(canvas), [deskRef, canvas]);
  const onTidy = useCallback(
    (ids: readonly string[]) => deskRef.current.tidy(canvas, ids),
    [deskRef, canvas],
  );
  const onNewCanvas = useCallback(
    (ids: readonly string[]) => deskRef.current.createFromSelection(canvas, ids),
    [canvas, deskRef],
  );
  const onAskInRoom = useCallback(
    (references: readonly string[], passage?: string) => {
      deskRef.current.closeQuestion();
      appendWorkToRoom(contextForCard, references, passage);
    },
    [contextForCard, deskRef],
  );
  const onReuse = useCallback(
    async (key: string, target: string) => {
      const d = deskRef.current;
      const tab = d.tabs.find((t) => t.id === target);
      if (!visible || !tab || target === canvas) return;
      const refused = (why?: string) => {
        d.refuseOn(canvas, [key]);
        if (why) d.notice(why);
      };
      const card = cards.find((c) => c.id === key);
      const source = card && sourceFor(card);
      if (!card || !source)
        return refused("Open this widget’s source before adding it to another canvas.");
      if (source.kind === "room") return refused("Each canvas has its own Room.");
      const copyId = crypto.randomUUID();
      const threads = await d.threadsToClear(target);
      const { center, size } = d.viewOf(target);
      let present = false;
      const { changed, step } = d.change(target, (layout) => {
        const bounds = freeSpace([...layout.cards, ...threads], card.bounds, center, size);
        const next = restoreCard(layout, {
          ...card,
          id: copyId,
          bounds,
          z: nextZ(layout.cards),
        });
        present = next === layout;
        return next;
      });
      if (present) return refused("This widget is already on " + tab.title + ".");
      if (!changed) return refused();
      d.announce("Added to " + tab.title + ". The original stayed here.", target, step);
      return true;
    },
    [canvas, visible, cards, sourceFor, deskRef],
  );
  const onExpand = useCallback(
    (key: string) => deskRef.current.setExpanded((old) => (old === key ? null : key)),
    [deskRef],
  );
  const onRemove = useCallback(
    (all: readonly string[], input?: "key") => {
      const d = deskRef.current;
      // A key gives no warning, so an app or web page in use stays.
      const ids = input ? all.filter((id) => !d.isOpen(canvas, id)) : all;
      const kept = all.filter((id) => !ids.includes(id));
      if (kept.length) d.refuseOn(canvas, kept);
      if (!ids.length) return;
      d.removeWidgets(
        canvas,
        cards.filter((c) => ids.includes(c.id)),
        ids.flatMap((id) => {
          const link = threadsByKey?.get(id);
          return link ? [{ linkId: link.id, before: link.bounds, after: null }] : [];
        }),
      );
    },
    [canvas, cards, threadsByKey, deskRef],
  );
  const onAppAccess = useCallback(
    (root: string, versionId?: string) => deskRef.current.showAppAccess(root, versionId),
    [deskRef],
  );
  const onPublish = useCallback((path: string) => deskRef.current.showPublish(path), [deskRef]);
  const onShowRecords = useCallback(
    (key: string) => {
      deskRef.current.show("records");
      deskRef.current.setRecordsFor(key);
    },
    [deskRef],
  );
  const onDropFiles = useCallback(
    (dropped: File[], at: Point) => void importCanvasFiles(contextForCard, dropped, at),
    [contextForCard],
  );
  const onNewNote = useCallback(
    (at: Point) => void createMarkdown(contextForCard, { at }),
    [contextForCard],
  );
  const onPaste = useCallback(
    (text: string, pastedFiles: File[], spreadsheet: boolean, at?: Point) => {
      const d = deskRef.current;
      // Trimming a range around a single URL would discard its blank cells.
      if (!openVersion && looksLikeCells(text, pastedFiles, spreadsheet)) {
        d.show({
          action: "paste",
          canvas,
          text,
          files: [],
          table: { at, versionEpoch: contextForCard.versionEpoch },
        });
      } else if (!pastedFiles.length && /^(?:https?:\/\/|localhost:)\S+$/i.test(text.trim())) {
        d.show("add");
        d.setQuick({ address: text.trim() });
      } else if (roomUse({ drawHere, sync: d.workspaceSync }, record.channel).confirmPaste) {
        d.show({ action: "paste", canvas, text, files: pastedFiles });
      } else void pasteOnCanvas(contextForCard, text, pastedFiles);
    },
    [canvas, drawHere, record.channel, contextForCard, deskRef, openVersion],
  );
  const renderTitle = useCallback(
    (p: Placement) => {
      const thread = threadsByKey?.get(p.id);
      if (thread)
        return (
          <span className="cv-heading">
            <LockKeyhole size={15} />
            <span>{thread.title}</span>
            <small>T3 Code</small>
          </span>
        );
      if (p.decision || cards.some((c) => c.id === p.id && isDecisionCard(c)))
        return (
          <span className="cv-heading">
            <Images size={15} />
            <span>Comparison</span>
          </span>
        );
      const { source } = p;
      if (!source) {
        const card = cards.find((c) => c.id === p.id);
        const status =
          card && !lookupError && !lookupUnread?.has(card.reference)
            ? missingFiles.get(card.reference)?.state
            : undefined;
        const arriving = status === "sent" || status === "moving";
        return (
          <span className="cv-heading">
            <FileQuestion size={16} />
            <span>
              {opening
                ? "Opening…"
                : arriving
                  ? "Syncing…"
                  : status === "waiting"
                    ? "Waiting to sync"
                    : "Unavailable"}
            </span>
          </span>
        );
      }
      const Icon =
        source.kind === "room"
          ? MessageCircle
          : source.kind === "app"
            ? AppWindow
            : source.kind === "browser"
              ? Globe
              : source.kind === "table" && source.recordId !== undefined
                ? Rows2
                : Table2;
      const key = appKey(canvas, p.id);
      const name = cardHeading(source, key, runningKeys.has(key), canvasNames);
      const detail = source.kind === "file" && fileLabels.get(source.path);
      return (
        <span
          className="cv-heading"
          title={
            source.kind === "file" && (detail || name !== fileDisplayName(source.path))
              ? source.path
              : undefined
          }
        >
          {source.kind === "file" ? <CanvasFileIcon path={source.path} /> : <Icon size={16} />}
          <span>{name}</span>
          {detail && <small className="cv-file-detail">{detail}</small>}
          {source.kind === "room" && roomRunning && <small>Running</small>}
        </span>
      );
    },
    [
      canvas,
      threadsByKey,
      opening,
      runningKeys,
      canvasNames,
      roomRunning,
      fileLabels,
      cards,
      missingFiles,
      lookupError,
      lookupUnread,
    ],
  );
  const renderBody = useCallback(
    (p: Placement) => {
      const d = deskRef.current;
      const thread = threadsByKey?.get(p.id);
      if (thread)
        return (
          <CanvasThread
            key={thread.id}
            workspaceId={workspaceId}
            canvasId={canvas}
            link={thread}
            drafts={d.threadDrafts.current}
            questionFocus={questionHere?.card === p.id ? questionHere.thread : null}
            questionStore={d.questionStore}
          />
        );
      if (p.decision)
        return visible && (!expandedId || expandedId === p.id) ? (
          <DecisionWidget
            key={JSON.stringify(p.decision)}
            decision={p.decision}
            answers={answers}
            channelId={roomId}
            store={d.questionStore}
            home={d.questionHome}
            revision={contextForCard.revision}
            focus={questionHere?.card === p.id ? questionHere.question : undefined}
          />
        ) : null;
      const { source } = p;
      if (!source) {
        const card = cards.find((c) => c.id === p.id);
        if (card && isDecisionCard(card))
          return <div className="cv-empty">This comparison belongs to a private Room.</div>;
        const unread = lookupError || (card && lookupUnread?.has(card.reference));
        const arriving = card && missingFiles.get(card.reference);
        return (
          <div className="cv-empty" data-cv-waiting={opening ? "" : undefined}>
            {opening ? (
              "Opening…"
            ) : (
              <>
                {!unread && <SeenGone />}
                <FileQuestion />
                <p>
                  {unread
                    ? "Couldn’t check this widget’s source. Try again to reload it."
                    : arriving
                      ? missingFileNote(arriving)
                      : openVersion
                        ? openVersion.name
                          ? `Not in the version “${openVersion.name}”.`
                          : "Not in this version."
                        : "This item is unavailable. A file over 10 MB may still be on the computer that added it. If you moved or renamed this item, choose it again in the Library."}
                </p>
                <button className="cv-btn" onClick={() => void deskRef.current.retryLookup()}>
                  Try again
                </button>
                <button
                  className="cv-btn"
                  onClick={() => {
                    deskRef.current.show("add");
                    deskRef.current.setRelink({ canvas, card: p.id });
                  }}
                >
                  Choose again
                </button>
              </>
            )}
          </div>
        );
      }
      const key = appKey(canvas, p.id);
      if (source.kind === "app" && !runningKeys.has(key)) {
        const direct =
          canAsk &&
          isMain(source.versionId) &&
          !filePaths.has(source.path + "/app.publish.json") &&
          filePaths.has(source.path + "/index.html");
        return (
          <div className="cv-empty">
            <p>App paused</p>
            {direct && <p>This app can use the internet.</p>}
            <button
              className="cv-btn"
              onClick={() => deskRef.current.openApp(canvas, p.id, source.path, direct)}
            >
              Open
            </button>
          </div>
        );
      }
      if (
        source.kind === "room" &&
        questionHere?.card === p.id &&
        questionHere.inline &&
        (!expandedId || expandedId === p.id)
      )
        return (
          <RoomAnswer
            key={questionHere.question.id}
            question={questionHere.question}
            revision={contextForCard.revision}
            store={d.questionStore}
            home={d.questionHome}
            close={d.closeQuestion}
          />
        );
      if (source.kind === "room")
        return visible && !pendingPlanMatches && (!expandedId || expandedId === p.id) ? (
          <CanvasRoom
            ctx={contextForCard}
            reads={d.roomReads}
            comparisons={comparisons}
            compare={compare}
            questionStore={d.questionStore}
            focusComposer={focusRoomHere ? d.focused : undefined}
            focusMessageId={roomFocusHere?.messageId}
            focusThreadId={roomFocusHere?.threadId}
            onFocusLanded={(landedId) =>
              deskRef.current.setRoomFocus((cur) =>
                cur && cur.canvasId === canvas && cur.messageId === landedId ? null : cur,
              )
            }
          />
        ) : null;
      const nameFor = (key: string) => {
        let name = d.namesFor.current.get(key);
        if (!name) {
          name = (title) =>
            deskRef.current.setNames((old) =>
              (old[key] ?? "") === title ? old : { ...old, [key]: title },
            );
          d.namesFor.current.set(key, name);
        }
        return name;
      };
      if (source.kind === "file") {
        // A hidden canvas keeps no HTML running: its scripts and timers stop.
        if (!warmHere || (!visible && isHtmlPath(source.path))) return null;
        const filePath = source.path;
        const ref = p.reference;
        const policy = canAsk && canLink && !openVersion ? exportPolicy?.(filePath) : null;
        return (
          <AskInRoom
            value={canLink && ref && !openVersion ? (text) => onAskInRoom([ref], text) : null}
          >
            <CopyForProject
              ctx={contextForCard}
              path={filePath}
              reference={canLink && (!expandedId || expandedId === p.id) ? ref : undefined}
            >
              <div
                className="cv-file"
                data-cv-markdown={
                  fileKindForPath(filePath).displayKind === "markdown" ? "" : undefined
                }
              >
                <FileWidget
                  ctx={contextForCard}
                  path={filePath}
                  onTryPicture={
                    canTryPicture &&
                    isWallPicture(p) &&
                    !lookupUnread?.has(p.reference) &&
                    filePaths.has(filePath) &&
                    !insideFolders(deletedFolders, filePath)
                      ? () => setTool([p])
                      : undefined
                  }
                  paper={
                    policy?.visibility === "visible" &&
                    policy.export === "included" &&
                    filePaths.has(filePath) &&
                    !lookupError &&
                    ref &&
                    !lookupUnread?.has(ref) &&
                    ownedPage(filePath) &&
                    canPack(p)
                      ? {
                          workspaceId,
                          path: filePath,
                          channelId: roomId,
                          folder: contextForCard.folder,
                          check: async (signal, objectId, markdown) => {
                            const { paperRevision } = await import("./prepareStory");
                            return paperRevision(contextForCard, p, signal, objectId, markdown);
                          },
                        }
                      : undefined
                  }
                  inUse={activeId === p.id || expandedId === p.id}
                  showing={visible && !expandedId}
                  sync={largeFiles.get(filePath)}
                  onNoteName={
                    isUntitledPage(filePath) ? nameFor(noteKey(key, filePath)) : undefined
                  }
                  revision={canvasChangedFiles[filePath] ?? 0}
                  {...(landingHere?.card === p.id && landingHere.heading
                    ? { headingTarget: landingHere.heading }
                    : {})}
                  {...(landingHere?.card === p.id && landingHere.match
                    ? { scrollTarget: landingHere.match, onScrollConsumed: d.matchLanded }
                    : {})}
                  onEditorReady={
                    visible && focusFileHere === p.id && activeId === p.id && !sheetOpenHere
                      ? d.focusCreatedFile
                      : undefined
                  }
                />
              </div>
            </CopyForProject>
          </AskInRoom>
        );
      }
      if (source.kind === "browser")
        return (
          <CanvasBrowser
            ctx={contextForCard}
            canvasId={canvas}
            placement={p}
            source={source}
            running={runningKeys.has(key)}
            onOpen={() =>
              deskRef.current.startRunning({
                key,
                canvas,
                kind: "browser",
              })
            }
            onPause={() => deskRef.current.setRunning((all) => all.filter((v) => v.key !== key))}
            onSaveStart={(raw, title) => {
              const url = cleanStartPageUrl(raw);
              const start = (c: Card) =>
                url && c.id === p.id && isBrowserCard(c)
                  ? { ...c, browser: { ...c.browser, url, title: title || undefined } }
                  : c;
              const saved =
                !!url &&
                !!deskRef.current.edit(canvas, (v) => ({ ...v, cards: v.cards.map(start) }));
              if (!saved) {
                deskRef.current.refuseOn(canvas, [p.id]);
                deskRef.current.report(
                  url
                    ? "Couldn’t update the start page."
                    : `dohc can’t save this start page. ${LIMIT}`,
                );
              }
              return saved;
            }}
            onTitle={nameFor(key)}
            takeLaunch={() => {
              const full = deskRef.current.launches.current.get(key);
              deskRef.current.launches.current.delete(key);
              return full;
            }}
          />
        );
      return (
        <CanvasLive
          ctx={contextForCard}
          openingApp={openingAppHere?.key === key ? openingAppHere : undefined}
          openRequest={d.openRequest}
          cancelAppOpen={d.cancelAppOpen}
          placement={p}
          offerHistory={offerHistory}
          expanded={expandedId === p.id}
          focused={visible && activeId === p.id}
          visible={visible && (!expandedId || expandedId === p.id)}
          onTitle={nameFor(key)}
          claimFirstRow={
            visible && focusFileHere === p.id && activeId === p.id && !sheetOpenHere
              ? d.claimCreatedList
              : undefined
          }
        />
      );
    },
    [
      canvas,
      workspaceId,
      threadsByKey,
      cards,
      lookupError,
      lookupUnread,
      openVersion,
      opening,
      runningKeys,
      canAsk,
      filePaths,
      exportPolicy,
      largeFiles,
      missingFiles,
      visible,
      pendingPlanMatches,
      canLink,
      canTryPicture,
      deletedFolders,
      setTool,
      onAskInRoom,
      offerHistory,
      expandedId,
      contextForCard,
      focusRoomHere,
      comparisons,
      compare,
      answers,
      roomId,
      roomFocusHere,
      questionHere,
      warmHere,
      canvasChangedFiles,
      landingHere,
      focusFileHere,
      activeId,
      sheetOpenHere,
      openingAppHere,
      deskRef,
    ],
  );
  const background = useMemo(
    () =>
      backgroundPage || backgroundPicture ? (
        <CanvasBackground
          workspaceId={workspaceId}
          picture={backgroundPicture}
          page={backgroundPage}
          pageRevision={backgroundPageRevision}
          play
          onScreen={visible && !expandedId}
          report={report}
        />
      ) : undefined,
    [
      workspaceId,
      backgroundPicture,
      backgroundPage,
      backgroundPageRevision,
      visible,
      expandedId,
      report,
    ],
  );
  const titleOf = (p: Placement) => {
    const key = appKey(canvas, p.id);
    if (!p.source) return threadsByKey?.get(p.id)?.title ?? "Widget";
    const name = cardHeading(p.source, key, runningKeys.has(key), canvasNames);
    const detail = p.source.kind === "file" && fileLabels.get(p.source.path);
    return detail ? name + " · " + detail : name;
  };
  const focusCard = (id: string | null) =>
    id === null ? deskRef.current.setActive(null) : onFocus(id);
  const toolKey = JSON.stringify([workspaceId, canvas, contextForCard.versionEpoch]);
  return (
    <div
      ref={root}
      hidden={!visible}
      inert={!visible}
      data-paper={style}
      data-cv-backdrop={background && (backgroundPage ? "live" : "still")}
      role="region"
      aria-label={record.layout.title}
      data-current-canvas={visible ? canvas : undefined}
    >
      {toolsHere &&
        updateSlot &&
        createPortal(
          <>
            {placements.some(isPlayable) && (
              <button
                type="button"
                className="cv-icon"
                aria-label="Play canvas"
                title="Play canvas · Follow arrows or move through widgets in order"
                onClick={() => setTool("play")}
              >
                <Play size={17} />
              </button>
            )}
            {placements.some((p) => p.source?.kind === "file" && ownedPage(p.source.path)) && (
              <button
                type="button"
                className="cv-icon"
                aria-label="Time lens"
                title="Time lens · Look through earlier versions of your notes"
                onClick={() => setTool("lens")}
              >
                <ScanSearch size={17} />
              </button>
            )}
          </>,
          updateSlot,
        )}
      {playing && stageRef && (
        <LazyCanvasPlay
          key={toolKey}
          ctx={contextForCard}
          exportFrom={canAsk && canLink && !openVersion ? contextForCard : undefined}
          placements={placements}
          stage={stageRef}
          position={deskRef.current.position}
          active={activeId}
          focus={focusCard}
          title={titleOf}
          edges={ink ? edges : []}
          close={closeTool}
        />
      )}
      {available && tool === "story" && (
        <LazyCanvasStory
          key={toolKey}
          ctx={contextForCard}
          close={closeTool}
          added={(paths) => setStory({ paths, endings: false, epoch: contextForCard.versionEpoch })}
        />
      )}
      {story && pair.length === 2 && (
        <div className="cv-story-suggestion cv-glass">
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => {
              setTool(pair);
              setStory(story.endings ? undefined : { ...story, endings: true });
            }}
          >
            {story.endings ? "Mix the endings" : "Compare the two shifts"}{" "}
            <ChevronRight size={15} />
          </button>
          <button
            type="button"
            aria-label="Dismiss story suggestion"
            onClick={() => setStory(undefined)}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {available && batch?.action === "board" && (
        <LazyCanvasMakeBoard
          key={toolKey}
          ctx={contextForCard}
          files={batch.files}
          choose={batch.choose}
          change={() => deskRef.current.setBoardAgain({ canvas, files: batch.files })}
          close={closeTool}
        />
      )}
      {available && batch?.action === "copy" && (
        <LazyStoryExport
          key={toolKey}
          ctx={contextForCard}
          stops={batch.files}
          edges={ink ? edges : []}
          fromSelection
          close={closeTool}
        />
      )}
      {available && tool === "lens" && (
        <LazyCanvasTimeLens
          key={toolKey}
          ctx={contextForCard}
          placements={placements}
          camera={deskRef.current.cameras.current[canvas] ?? camera}
          title={titleOf}
          activeId={activeId}
          close={closeTool}
        />
      )}
      {available &&
        selectedFiles &&
        (picture ? (
          <LazyCanvasPictureWall
            key={toolKey}
            ctx={contextForCard}
            placements={placements}
            cards={cards}
            start={picture}
            deletedFolders={deletedFolders}
            close={closeTool}
            keep={(target, chosen, reference) => {
              const d = deskRef.current;
              const { changed, step } = d.change(canvas, (now) =>
                replacePicture(now, target, reference),
              );
              if (changed) {
                sourcesRef.current.set(reference, chosen);
                seen.restart(seenAs(target.id, chosen, versionId));
                d.setActive(target.id);
                d.stage.current?.reveal(target.bounds, "nearest");
                d.announce(
                  "Changed the picture. Both files stayed in their folders.",
                  canvas,
                  step,
                );
              }
              return changed;
            }}
          />
        ) : images ? (
          <LazyCanvasImageCompare
            key={toolKey}
            ctx={contextForCard}
            selected={selectedFiles}
            close={closeTool}
          />
        ) : (
          <LazyCanvasTakes
            key={toolKey}
            ctx={contextForCard}
            selected={selectedFiles}
            close={closeTool}
          />
        ))}
      {updateSlot && stageRef && seenIn && (
        <CanvasUpdates
          key={JSON.stringify([seenIn, versionId])}
          slot={updateSlot}
          hidden={!!expandedId || drawingHere}
          seen={seen}
          placements={placements}
          stage={stageRef}
          position={deskRef.current.position}
          active={activeId}
          focus={focusCard}
          title={titleOf}
        />
      )}
      <AgentLightsContext value={lightsHere}>
        <QuestionGuide
          visible={visible}
          stack={deskRef.current.questionStore.stack}
          canvas={canvas}
          channel={roomId}
          placements={placements}
          visit={visit}
          focus={questionHere?.question}
        >
          <CanvasStage
            ref={stageRef}
            background={background}
            visible={visible}
            loading={loading}
            seen={seen}
            placements={placements}
            ink={ink}
            camera={camera}
            wheelZoom={wheelZoom}
            activeId={activeId}
            expandedId={expandedId}
            onExitFocus={onExitFocus}
            zoomLabel={zoomLabel}
            onCamera={onCamera}
            onFocus={onFocus}
            onMove={onMove}
            onTidy={visible && cards.length === record.layout.cards.length ? onTidy : undefined}
            alsoOn={visible ? alsoOn : undefined}
            onPeekJump={visible ? onPeekJump : undefined}
            onReuse={onReuse}
            onNewCanvas={canCreate ? onNewCanvas : undefined}
            onTryNote={toolsHere ? tryNote : undefined}
            boardSlot={canUseFiles ? updateSlot : null}
            onUseFiles={canUseFiles ? chooseFiles : undefined}
            onCompare={toolsHere ? setTool : undefined}
            compareDetails={fileLabels}
            onAskInRoom={canLink ? onAskInRoom : undefined}
            onExpand={onExpand}
            onRemove={onRemove}
            onAppAccess={onAppAccess}
            onPublish={onPublish}
            onShowRecords={onShowRecords}
            onRoomSettings={contextForCard.openSettings}
            onDropFiles={onDropFiles}
            onNewNote={onNewNote}
            passageContext={
              toolsHere && canAsk && canLink && !sheetOpenHere && !tool && !inkHere && !background
                ? contextForCard
                : undefined
            }
            onFirstLetter={blankPaper && !tool ? firstLetter : undefined}
            onPaste={onPaste}
            dropLabel={"Copy to " + record.layout.title}
            renderTitle={renderTitle}
            renderBody={renderBody}
          />
        </QuestionGuide>
      </AgentLightsContext>
      {canAsk &&
        canLink &&
        isMain(versionId) &&
        !openVersion &&
        !storyHere &&
        !inkHere &&
        !localThreads?.length &&
        updateSlot &&
        stageRef &&
        cards.length === record.layout.cards.length && (
          <CanvasFileSets
            key={`sets:${toolKey}`}
            suppressed={
              !toolsHere ||
              sheetOpenHere ||
              !!tool ||
              threadsError ||
              threadsPending ||
              lookupError ||
              cards.some((card) => lookupUnread?.has(card.reference))
            }
            view={fileView}
            remember={(view) => rememberFileView(canvas, view)}
            layout={record.layout}
            root={root}
            sources={resolved}
            slot={updateSlot}
            stage={stageRef}
            ctx={contextForCard}
            deletedFolders={deletedFolders}
            arrange={(plan) => {
              const stage = stageRef.current;
              if (!stage || stage.moving()) return false;
              const d = deskRef.current;
              const { changed, step } = flushSync(() =>
                d.change(canvas, (now) => applyLineUp(now, record.layout, plan), {
                  view: d.position.current,
                }),
              );
              if (!changed) return false;
              stageRef.current?.fit();
              stageRef.current?.focusStage();
              d.announce("Lined up the widgets. Files stayed in their folders.", canvas, step);
              return true;
            }}
          />
        )}
      {visible && threadsError && (
        <button
          className="cv-btn cv-thread-retry"
          onClick={() => void deskRef.current.retryThreads()}
        >
          Retry loading private threads
        </button>
      )}
      {!placements.length && !threadsPending && !drawingHere && (
        <div className="cv-welcome">
          {offerStory && (
            <button
              type="button"
              className="cv-story-start"
              aria-haspopup="dialog"
              onClick={() => setTool("story")}
            >
              <span>
                <BookOpen size={14} />
                Try a story
              </span>
            </button>
          )}
          <h2>{record.layout.title}</h2>
          {!openVersion && (
            <span className="cv-paste-hint">
              {canType
                ? "Start typing a note, drop files or paste a link"
                : "Double-click to write a note, drop files or paste a link"}
            </span>
          )}
          <div className="cv-welcome-actions">
            <button className="cv-btn" onClick={() => void createMarkdown(contextForCard)}>
              <FileText size={15} />
              Note
            </button>
            {offerFiles && (
              <button className="cv-btn" onClick={() => deskRef.current.show("start-with-files")}>
                <Layers size={15} />
                Start with files
              </button>
            )}
            <button className="cv-btn" onClick={() => deskRef.current.show("add")}>
              <Plus size={15} />
              Library
            </button>
            <button className="cv-btn" onClick={() => contextForCard.open({ kind: "room" })}>
              <MessageCircle size={15} />
              Room
            </button>
          </div>
          {offerThreads && (
            <div className="cv-welcome-threads">
              <button className="cv-btn" onClick={() => deskRef.current.show("new-thread")}>
                <SquarePen size={15} />
                New thread
              </button>
              <button className="cv-btn" onClick={() => deskRef.current.show("link-thread")}>
                <Link2 size={15} />
                Link thread
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
