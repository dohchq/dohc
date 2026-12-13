import { ArrowUpRight, Layers } from "lucide-react";
import { createPortal } from "react-dom";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Command } from "../../desktop/src/renderer/CommandPalette";
import { COMMAND_ROWS } from "../../desktop/src/renderer/commands/commandRows";
import {
  admitCollectionChanges,
  openCollectionChangeShell,
} from "../../desktop/src/renderer/collectionChangeShells";
import type { MarkdownEditorHandle } from "../../desktop/src/renderer/editor/MarkdownEditor";
import { DocumentControls, ViewActions } from "../../desktop/src/renderer/fileInspectorUi";
import { PageIdentity } from "../../desktop/src/renderer/PageIdentity";
import { PropertiesPanel } from "../../desktop/src/renderer/PropertiesPanel";
import { Titlebar } from "../../desktop/src/renderer/Titlebar";
import { ActivityBar } from "../../desktop/src/renderer/workbench/ActivityBar";
import { Menu, MENU_SEPARATOR, type MenuEntry } from "../../desktop/src/renderer/ui/Menu";
import {
  applyFrontmatter,
  displayFrontmatterValue,
  orderFrontmatter,
  parseFrontmatter,
} from "../../desktop/src/renderer/markdown/frontmatter";
import type { ChatsNav } from "../../desktop/src/renderer/workbench/ChatsView";
import { EditorTabs } from "../../desktop/src/renderer/workbench/EditorTabs";
import type { HistoryCollections } from "../../desktop/src/renderer/workbench/EngineHistory";
import { EmptyEditorGroup } from "../../desktop/src/renderer/workbench/EmptyEditorGroup";
import { NoticeCenter } from "../../desktop/src/renderer/workbench/NoticeCenter";
import {
  PendingSendNotices,
  PendingSendsProvider,
} from "../../desktop/src/renderer/workbench/pendingSends";
import { EditorGroupFrame } from "../../desktop/src/renderer/workbench/tabRowActions";
import {
  CHATS_TAB_PATH,
  GRAPH_TAB_PATH,
  parseTab,
} from "../../desktop/src/renderer/workbench/workbenchState";
import { WorkspaceSyncStatus } from "../../desktop/src/renderer/workbench/WorkspaceSyncStatus";
import {
  ShellErrorReporter,
  ShellNoticeClear,
  useShellError,
} from "../../desktop/src/renderer/shell/useShellError";
import { WorkspaceSessionProvider } from "../../desktop/src/renderer/workspace/workspaceSession";
import { matchShellShortcut } from "../../desktop/src/shortcuts/shortcutRegistry";
import { DemoChunkBoundary } from "./DemoChunkBoundary";
import { DEMO_EDITOR_GROUP_ID, DemoSidebar, type DemoWorkspaceDocument } from "./DemoSidebar";
import { DemoJob } from "./DemoJob";
import { DemoMarkdownPreview, toggleTaskItemInMarkdown } from "./DemoMarkdownPreview";
import { DemoPhoneBar } from "./DemoPhoneBar";
import { loadDemoAppBundle } from "./demoAppBundles";
import { DEMO_APPS, type DemoApp } from "./demoApps";
import { DEMO_PEOPLE, demoChannelRecords } from "./demoChat";
import { DEMO_COLLECTIONS, type DemoCollection } from "./demoCollection";
import {
  appTab,
  collectionTab,
  DEMO_SYNC_STATUS,
  DEMO_WORKSPACE,
  FIXED_FILES,
  FIXED_PATHS,
  filename,
  filenameStem,
  JOB_GUESTS,
  JOB_PLANNER,
  NO_PATHS,
  TAB_ICONS,
  TAB_LABELS,
  TRIP_STOPS,
  WORKSPACE_ID,
} from "./demoConstants";
import type { DemoEditorFocusTarget, DemoPendingAction } from "./demoEarlyCapture";
import { startDemoMoments } from "./demoScript";
import type { DemoPanelId } from "./demoPanels";
import {
  configureDemoDesktopBridge,
  DEMO_ASSET_PERSISTENCE_EVENT,
  DEMO_ASSETS_HYDRATED_EVENT,
  demoWorkspaceAssetsHydrated,
  demoWorkspaceAssetsPersistAcrossSessions,
  demoUserSettings,
  resolveDemoWorkspaceAssetUrl,
} from "./demoDesktopBridge";
import {
  commitDemo,
  demoStorePersists,
  demoTimeline,
  getDemoState,
  subscribeDemo,
  withFileMoment,
  type DemoState,
} from "./demoStore";
import { DEMO_PAGES, DEMO_PINNED_PAGES } from "./demoWorkspace";
import {
  collectWorkspacePaths,
  isPathAtOrBelow,
  resolveDemoWikilink,
  rewritePathPrefix,
} from "./demoWorkspacePaths";

const loadMarkdownEditor = () => import("./DemoMarkdownEditor");
const loadCollectionView = () => import("./DemoCollectionView");
const loadChatsView = () => import("./DemoChatsView");
const loadGraphView = () => import("./DemoGraphView");
const loadHistoryView = () => import("./DemoHistoryView");
const loadAppFrame = () => import("./DemoAppFrame");
const loadSearchView = () => import("./DemoSearchView");
const loadOverlays = () => import("./DemoOverlays");

const LazyMarkdownEditor = lazy(loadMarkdownEditor);
const LazyCollectionView = lazy(loadCollectionView);
const LazyChatsView = lazy(loadChatsView);
const LazyExplorerChatsSection = lazy(() =>
  loadChatsView().then((module) => ({ default: module.DemoExplorerChatsSection })),
);
const LazyGraphView = lazy(loadGraphView);
const LazyHistoryView = lazy(loadHistoryView);
const LazyDemoAppFrame = lazy(() =>
  loadAppFrame().then((module) => ({ default: module.DemoAppFrame })),
);
const LazyCommandPalette = lazy(() =>
  loadOverlays().then((module) => ({ default: module.CommandPalette })),
);
const LazyQuickOpenPalette = lazy(() =>
  loadOverlays().then((module) => ({ default: module.QuickOpenPalette })),
);
const LazyDeleteCollectionRecordDialog = lazy(() =>
  loadOverlays().then((module) => ({ default: module.DeleteCollectionRecordDialog })),
);

type SaveState = "saved" | "saving";

const PAGE_SETTLE_MS = 800;
const MENTION_CANDIDATES = (["sam", "priya", "jonas", "mei", "sam-agent"] as const).map((id) => ({
  id: `${DEMO_PEOPLE[id].kind === "agent" ? "agent" : "user"}:${id}`,
  kind: DEMO_PEOPLE[id].kind === "agent" ? ("agent" as const) : ("user" as const),
  handle: id,
  label: DEMO_PEOPLE[id].name,
  description: DEMO_PEOPLE[id].name,
}));

type DemoTab =
  | { kind: "page" }
  | { kind: "source"; text: string }
  | { kind: "app"; app: DemoApp }
  | { kind: "collection"; collection: DemoCollection }
  | { kind: "graph" | "chats" };

// What a tab shows, or null for one the demo cannot open.
function demoTab(path: string): DemoTab | null {
  const tab = parseTab(path);
  if (tab.kind === "graph") return { kind: tab.kind };
  if (path === CHATS_TAB_PATH) return { kind: "chats" };
  if (tab.kind === "site") {
    const app = DEMO_APPS.find((each) => each.root === tab.siteRoot);
    return app ? { kind: "app", app } : null;
  }
  if (tab.kind === "transactionalCollection") {
    const collection = DEMO_COLLECTIONS.find(
      (each) => each.path === tab.datasetPath && each.tableId === tab.tableId,
    );
    return collection ? { kind: "collection", collection } : null;
  }
  if (tab.kind !== "file") return null;
  const text = FIXED_FILES.get(path);
  if (text !== undefined) return { kind: "source", text };
  if (path.toLowerCase().endsWith(".md")) return { kind: "page" };
  // A page renamed off .md keeps its text, which the demo shows read-only.
  const stored = getDemoState().pages[path];
  return stored === undefined ? null : { kind: "source", text: stored };
}

// Changes the workspace's empty folders.
function setEmptyFolders(update: (folders: string[]) => string[]): void {
  commitDemo((state) => {
    const folders = update(state.folders);
    return folders === state.folders ? state : { ...state, folders };
  });
}

// Graph reads again when a file, Collection, or chat changes.
function graphKey(state: DemoState): string {
  const last = state.history.at(-1);
  const moment =
    last?.kind === "file"
      ? last.moment.id
      : last?.kind === "collection"
        ? `${last.datasetId}-${last.change.revision}`
        : "";
  return `${state.history.length}:${moment}:${state.chat.messages.length}`;
}

function currentTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

const PHONE_WIDTH = "(max-width: 720px)";

// At phone width the side panel covers the editor and a bottom bar replaces the rail.
function phoneWidth(): boolean {
  return window.matchMedia(PHONE_WIDTH).matches;
}

function subscribePhoneWidth(change: () => void): () => void {
  const query = window.matchMedia(PHONE_WIDTH);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}

// The demo records no versions, so it names Main without the picker's menu.
function DemoVersion() {
  return (
    <span
      title="You're working in the Main version"
      className="flex h-7 min-w-0 items-center gap-1.5 px-2 text-[13px] text-muted"
    >
      <Layers size={12} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">Main</span>
    </span>
  );
}

const SESSION_ONLY_MESSAGES = {
  workspace:
    "This browser does not let the demo store files. Your edits last until you close this tab.",
  assets:
    "This browser does not let the demo store images. Your images last until you close this tab.",
} as const;

function preloadTabView(path: string): void {
  const tab = demoTab(path);
  if (!tab) return;
  if (tab.kind === "app") {
    void loadAppFrame();
    void loadDemoAppBundle(tab.app.root).catch(() => {});
  } else if (tab.kind === "collection") {
    void loadCollectionView();
  } else if (tab.kind === "graph") {
    void loadGraphView();
  } else if (tab.kind === "chats") {
    void loadChatsView();
  }
}

function preloadPanelView(panel: string): void {
  if (panel === "search") void loadSearchView();
  else if (panel === "chats") void loadChatsView();
  else if (panel === "history") void loadHistoryView();
}

function ProductDemoWindow(props: {
  initialActions?: readonly DemoPendingAction[];
  onHydrated?: () => readonly DemoPendingAction[];
}) {
  const jobHost = typeof document !== "undefined" ? document.getElementById("demo-job") : null;
  const tripActions =
    typeof document !== "undefined" ? document.getElementById("trip-actions") : null;
  const {
    shellErrors,
    reportShellFailure,
    hideShellError,
    dismissShellError,
    retryShellError,
    runShellErrorAction,
    clearIdentity,
    showSuccessNotice,
  } = useShellError(WORKSPACE_ID);
  const reportFailureMessage = useCallback(
    (message: string) => reportShellFailure({ message }),
    [reportShellFailure],
  );
  const [theme, setTheme] = useState<"light" | "dark">(currentTheme);
  const demo = useSyncExternalStore(subscribeDemo, getDemoState);
  const userSettings = useMemo(() => demoUserSettings(demo.chat.archived), [demo.chat.archived]);
  const drafts = demo.pages;
  const emptyFolders = demo.folders;
  const phone = useSyncExternalStore(subscribePhoneWidth, phoneWidth);
  const [activePath, setActivePath] = useState(() => Object.keys(drafts)[0] ?? DEMO_PAGES[0].path);
  const [openTabs, setOpenTabs] = useState(() => [
    activePath,
    appTab(DEMO_APPS[0]!),
    collectionTab(DEMO_COLLECTIONS[0]!),
    GRAPH_TAB_PATH,
  ]);
  const [chatsNav, setChatsNav] = useState<{ key: number; nav: ChatsNav | null }>({
    key: 0,
    nav: null,
  });
  const [recentPaths, setRecentPaths] = useState<string[]>([]);
  const [palette, setPalette] = useState<"commands" | "quick-open" | null>(null);
  const [activePanel, setActivePanel] = useState<Exclude<DemoPanelId, "graph">>("explorer");
  const [sidebarVisible, setSidebarVisible] = useState(() => !phoneWidth());
  const [pinnedPages, setPinnedPages] = useState<string[]>(DEMO_PINNED_PAGES);
  const [pinnedApps, setPinnedApps] = useState<string[]>(() => DEMO_APPS.map((app) => app.root));
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [showSource, setShowSource] = useState(false);
  const [editorActivated, setEditorActivated] = useState(false);
  const [editorAutoFocus, setEditorAutoFocus] = useState<DemoEditorFocusTarget | null>(null);
  const [toggleFolders, setToggleFolders] = useState<readonly string[] | null>(null);
  const [assetsHydrated, setAssetsHydrated] = useState(demoWorkspaceAssetsHydrated);
  const [, setAssetVersion] = useState(0);
  const [pendingTitleFocus, setPendingTitleFocus] = useState<{
    path: string;
    title: string;
    selectionStart: number | null;
    selectionEnd: number | null;
  } | null>(null);
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const saveTimer = useRef<number | null>(null);
  const sessionOnly = useRef<keyof typeof SESSION_ONLY_MESSAGES | null>(null);
  const [savedOnlyInTab, setSavedOnlyInTab] = useState(false);

  // One notice says how long this browser keeps the demo. Losing files
  // outranks losing images, so a later image notice never replaces it.
  const reportSessionOnly = useCallback(
    (scope: keyof typeof SESSION_ONLY_MESSAGES) => {
      if (sessionOnly.current === "workspace" || sessionOnly.current === scope) return;
      sessionOnly.current = scope;
      if (scope === "workspace") setSavedOnlyInTab(true);
      reportShellFailure({
        tone: "warning",
        identity: "demo-storage",
        message: SESSION_ONLY_MESSAGES[scope],
      });
    },
    [reportShellFailure],
  );

  const [deletion, setDeletion] = useState<{
    recordId: string | number;
    collectionName: string;
    answer(confirmed: boolean): void;
  } | null>(null);

  // React skips the focusout of a node it removes, so this listens natively.
  const windowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const demo = windowRef.current;
    const root = demo?.getRootNode();
    if (!demo || !root) return;
    let pressedOutside = false;
    const notePress = (event: PointerEvent) => {
      pressedOutside = !event.composedPath().includes(root);
    };
    const keepFocusInside = (event: Event) => {
      const left = event.target;
      if (!(event instanceof FocusEvent) || event.relatedTarget !== null) return;
      if (!(left instanceof Node)) return;
      window.setTimeout(() => {
        if (!pressedOutside && !left.isConnected && document.activeElement === document.body)
          demo.focus({ preventScroll: true });
      });
    };
    const noteFocusInside = () => {
      pressedOutside = false;
    };
    document.addEventListener("pointerdown", notePress, true);
    root.addEventListener("focusout", keepFocusInside);
    root.addEventListener("focusin", noteFocusInside);
    return () => {
      document.removeEventListener("pointerdown", notePress, true);
      root.removeEventListener("focusout", keepFocusInside);
      root.removeEventListener("focusin", noteFocusInside);
    };
  }, []);

  const activeTab = openTabs.includes(activePath) ? activePath : null;
  const activeView = activeTab === null ? null : demoTab(activeTab);
  const pageOpen = activeView?.kind === "page";
  const activeFullText = drafts[activePath] ?? "";
  const activeBody = parseFrontmatter(activeFullText).body;
  const documents = useMemo<DemoWorkspaceDocument[]>(
    () =>
      Object.entries(drafts)
        .map(([path, markdown]) => {
          const parsed = parseFrontmatter(markdown);
          return {
            path,
            title: String(parsed.meta.title ?? filenameStem(path)),
            body: parsed.body,
            ...(typeof parsed.meta.icon === "string" ? { icon: parsed.meta.icon } : {}),
          };
        })
        .sort((left, right) => left.path.localeCompare(right.path)),
    [drafts],
  );
  const knownFiles = useMemo(
    () => documents.map((document) => ({ path: document.path, title: document.title })),
    [documents],
  );
  const workspaceFiles = useMemo(
    () => [...documents, ...FIXED_PATHS.map((path) => ({ path, icon: undefined }))],
    [documents],
  );
  const fileEntries = useMemo(
    () =>
      new Map(
        workspaceFiles.map((file) => [
          file.path,
          {
            path: file.path,
            kind: "file" as const,
            ...("icon" in file && file.icon ? { icon: file.icon } : {}),
          },
        ]),
      ),
    [workspaceFiles],
  );

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(currentTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const checkWorkspace = () => {
      if (!demoStorePersists()) reportSessionOnly("workspace");
    };
    checkWorkspace();
    const stop = subscribeDemo(checkWorkspace);
    if (!demoWorkspaceAssetsPersistAcrossSessions()) reportSessionOnly("assets");
    const markSessionOnly = () => reportSessionOnly("assets");
    window.addEventListener(DEMO_ASSET_PERSISTENCE_EVENT, markSessionOnly);
    return () => {
      stop();
      window.removeEventListener(DEMO_ASSET_PERSISTENCE_EVENT, markSessionOnly);
    };
  }, [reportSessionOnly]);

  useEffect(() => {
    const close = openCollectionChangeShell(WORKSPACE_ID, {
      onError: (fallback, error, retry, identity, quiet, onDismiss) =>
        reportShellFailure({
          message: fallback,
          cause: error,
          retry,
          ...(identity !== undefined ? { identity } : {}),
          ...(quiet ? { quiet } : {}),
          ...(onDismiss ? { onDismiss } : {}),
        }),
      onSettled: clearIdentity,
      onNotice: (message) => reportShellFailure({ tone: "success", message }),
    });
    const end = admitCollectionChanges(WORKSPACE_ID);
    return () => {
      end();
      close();
    };
  }, [clearIdentity, reportShellFailure]);

  useEffect(() => {
    const onAssetsHydrated = () => {
      setAssetsHydrated(demoWorkspaceAssetsHydrated());
      setAssetVersion((v) => v + 1);
    };
    if (demoWorkspaceAssetsHydrated()) onAssetsHydrated();
    window.addEventListener(DEMO_ASSETS_HYDRATED_EVENT, onAssetsHydrated);
    return () => window.removeEventListener(DEMO_ASSETS_HYDRATED_EVENT, onAssetsHydrated);
  }, []);

  // Atomically detach early SSR listeners and drain queued actions on commit,
  // and remove build-time SSR placeholders in the same commit frame that portals
  // mount the live DemoJob and trip action buttons so there is no layout shift.
  const drainedRef = useRef(false);
  const pendingReplayRef = useRef<DemoPendingAction[]>([]);
  useLayoutEffect(() => {
    for (const host of [jobHost, tripActions]) {
      host?.querySelectorAll("[data-demo-ssr]").forEach((node) => node.remove());
    }
    if (!drainedRef.current) {
      drainedRef.current = true;
      const drained = props.onHydrated?.() ?? [];
      pendingReplayRef.current = [...(props.initialActions ?? []), ...drained];
    }
  }, [jobHost, props.initialActions, props.onHydrated, tripActions]);

  const composeCurrentDocument = useCallback(
    (path = activePath, fallback = getDemoState().pages[path] ?? "") => {
      const editorMarkdown = path === activePath ? editorRef.current?.getMarkdown() : null;
      const body = editorMarkdown ?? parseFrontmatter(fallback).body;
      return applyFrontmatter(body, parseFrontmatter(fallback).meta);
    },
    [activePath],
  );

  // A changed page lands with its History moment. An edit to a page another
  // tab moved or deleted is not saved, so it cannot bring the page back.
  const storeDraft = useCallback(
    (path: string, markdown: string, create = false) => {
      let gone = false;
      commitDemo((state) => {
        if (!create && state.pages[path] === undefined) {
          gone = true;
          return state;
        }
        return state.pages[path] === markdown
          ? state
          : withFileMoment(
              { ...state, pages: { ...state.pages, [path]: markdown } },
              path,
              "write",
            );
      });
      if (gone)
        reportFailureMessage(
          `Couldn't save ${filename(path)}. It was moved or deleted in another tab.`,
        );
    },
    [reportFailureMessage],
  );

  const cancelPendingSave = useCallback(() => {
    if (saveTimer.current === null) return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
  }, []);

  // Whether the open editor holds typing not yet stored. Only typing is
  // stored, so an untouched page never overwrites another tab's edit.
  const editorDirty = useRef(false);

  // Stores the open editor's typing before it closes or another document
  // replaces it, so no edit waits on a frame that never comes.
  const flushActiveDraft = useCallback(() => {
    cancelPendingSave();
    if (pageOpen && editorDirty.current) storeDraft(activePath, composeCurrentDocument());
    editorDirty.current = false;
    setSaveState("saved");
  }, [activePath, cancelPendingSave, composeCurrentDocument, pageOpen, storeDraft]);

  // Typing settles into one saved change once it pauses.
  const scheduleSave = useCallback(() => {
    editorDirty.current = true;
    setSaveState("saving");
    cancelPendingSave();
    const path = activePath;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      editorDirty.current = false;
      storeDraft(path, composeCurrentDocument(path));
      setSaveState("saved");
    }, PAGE_SETTLE_MS);
  }, [activePath, cancelPendingSave, composeCurrentDocument, storeDraft]);

  // Leaving the page or closing the demo keeps the last words typed.
  const flushRef = useRef(flushActiveDraft);
  flushRef.current = flushActiveDraft;
  useEffect(() => {
    const flush = () => flushRef.current();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  const shownBody = useRef({ path: activePath, body: activeBody });
  useEffect(() => {
    const was = shownBody.current;
    shownBody.current = { path: activePath, body: activeBody };
    if (!pageOpen || was.path !== activePath || was.body === activeBody) return;
    const editor = editorRef.current;
    const showsSavedPage = composeCurrentDocument() === activeFullText;
    if (!editor || editorDirty.current || showsSavedPage) return;
    editor.replaceMarkdown(activeBody);
  }, [activePath, activeBody, activeFullText, composeCurrentDocument, pageOpen]);

  useEffect(() => {
    const root = windowRef.current;
    if (!root || typeof IntersectionObserver === "undefined") return;
    let visible = false;
    let lastInput = 0;
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
    });
    observer.observe(root);
    const noteInput = () => {
      lastInput = Date.now();
    };
    root.addEventListener("keydown", noteInput, true);
    root.addEventListener("pointerdown", noteInput, true);
    // Key events inside a sandboxed app frame never reach this window, so
    // focus entering the frame holds the moments instead.
    let appFocusAt = 0;
    const noteAppFocus = () => {
      appFocusAt = Date.now();
    };
    window.addEventListener("blur", noteAppFocus);
    const inApp = () =>
      (root.getRootNode() as Document | ShadowRoot).activeElement?.tagName === "IFRAME" &&
      Date.now() - appFocusAt < 15_000;
    const stop = startDemoMoments(
      () =>
        visible &&
        !document.hidden &&
        !editorDirty.current &&
        !inApp() &&
        Date.now() - lastInput > 2_500,
    );
    return () => {
      stop();
      observer.disconnect();
      root.removeEventListener("keydown", noteInput, true);
      root.removeEventListener("pointerdown", noteInput, true);
      window.removeEventListener("blur", noteAppFocus);
    };
  }, []);

  const openTabsRef = useRef(openTabs);
  openTabsRef.current = openTabs;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;

  const showDocument = useCallback((path: string) => {
    if (!openTabsRef.current.includes(path)) {
      openTabsRef.current = [...openTabsRef.current, path];
    }
    setOpenTabs((current) => (current.includes(path) ? current : [...current, path]));
    setRecentPaths((current) => [path, ...current.filter((entry) => entry !== path)].slice(0, 20));
    setShowSource(false);
    activePathRef.current = path;
    setActivePath(path);
    setSaveState("saved");
    // On a phone the side panel covers what just opened.
    if (phoneWidth()) setSidebarVisible(false);
  }, []);

  const showChats = useCallback(
    (nav: ChatsNav | null) => {
      setChatsNav((current) => ({ key: current.key + 1, nav }));
      if (phone) {
        setActivePanel("chats");
        setSidebarVisible(true);
      } else if (activeTab !== CHATS_TAB_PATH) {
        flushActiveDraft();
        showDocument(CHATS_TAB_PATH);
      }
    },
    [activeTab, flushActiveDraft, phone, showDocument],
  );

  const refuseOpen = useCallback(
    () =>
      reportShellFailure({
        tone: "warning",
        identity: "demo-open",
        message: "The demo can't open that. Download dohc to open it.",
      }),
    [reportShellFailure],
  );

  const openDocument = useCallback(
    (path: string) => {
      const collection = DEMO_COLLECTIONS.find((each) => each.path === path);
      const target = collection ? collectionTab(collection) : path;
      const tab = parseTab(target);
      if (tab.kind === "chat" && tab.target.kind === "channel") {
        const id = tab.target.id;
        const channel = demoChannelRecords(getDemoState().chat).find((each) => each.id === id);
        if (channel) showChats({ level: "channel", channel });
        else refuseOpen();
        return;
      }
      if (!demoTab(target)) return refuseOpen();
      if (target === activePathRef.current && openTabsRef.current.includes(target)) {
        if (phoneWidth()) setSidebarVisible(false);
        return;
      }
      flushActiveDraft();
      showDocument(target);
    },
    [flushActiveDraft, refuseOpen, showChats, showDocument],
  );

  const viewError = useCallback(
    (message: string, cause?: unknown, retry?: (() => void) | null) =>
      reportShellFailure({ message, cause, retry: retry ?? null }),
    [reportShellFailure],
  );

  const history = useMemo(() => demoTimeline(demo.history), [demo.history]);
  const historyCollections = useMemo<HistoryCollections>(
    () =>
      new Map(
        DEMO_COLLECTIONS.map((collection) => [
          collection.description.datasetId,
          {
            name: collection.description.name,
            operationLabels: new Map(
              collection.description.operations.map((op) => [op.name, op.label ?? op.name]),
            ),
            openHistory: () => openDocument(collectionTab(collection)),
          },
        ]),
      ),
    [openDocument],
  );

  // Closing the active tab shows its neighbour, as the desktop does; closing
  // the last one leaves the group empty.
  const closeTab = useCallback(
    (path: string) => {
      const current = openTabsRef.current;
      const index = current.indexOf(path);
      if (index < 0) return;
      const remaining = current.filter((tab) => tab !== path);
      openTabsRef.current = remaining;
      if (path === activePathRef.current) {
        flushActiveDraft();
        setShowSource(false);
        const next = remaining[Math.min(index, remaining.length - 1)];
        if (next) {
          activePathRef.current = next;
          setActivePath(next);
        }
      }
      setOpenTabs(remaining);
    },
    [flushActiveDraft],
  );

  const closeOtherTabs = useCallback(
    (path: string) => {
      openDocument(path);
      setOpenTabs([path]);
    },
    [openDocument],
  );

  const [explorerReveal, setExplorerReveal] = useState<readonly string[] | null>(null);
  const clearExplorerReveal = useCallback(() => setExplorerReveal(null), []);
  const showInExplorer = useCallback((path: string) => {
    setActivePanel("explorer");
    setSidebarVisible(true);
    setExplorerReveal([path]);
  }, []);

  const copyPath = useCallback(
    function copy(path: string) {
      const copied = navigator.clipboard?.writeText(path) ?? Promise.reject();
      copied.catch((cause: unknown) =>
        reportShellFailure({
          message: `Couldn't copy ${path}. The browser didn't allow it.`,
          cause,
          retry: () => copy(path),
          identity: "demo-copy-path",
        }),
      );
    },
    [reportShellFailure],
  );

  const tabMenuPoint = useRef({ x: 0, y: 0 });
  const [tabMenu, setTabMenu] = useState<{
    id: number;
    path: string;
    at: { x: number; y: number };
  } | null>(null);
  const tabMenuItems = (path: string): MenuEntry[] => {
    const tab = demoTab(path);
    const filePath = tab?.kind === "page" || tab?.kind === "source" ? path : null;
    const explorerPath =
      tab?.kind === "app"
        ? tab.app.root
        : tab?.kind === "collection"
          ? tab.collection.path
          : filePath;
    const item = (id: string, label: string, run: () => void): MenuEntry => ({
      id,
      label,
      testId: `tab-menu-item-${id}`,
      onSelect: run,
    });
    const entries = [item("close-tab", "Close tab", () => closeTab(path))];
    if (openTabs.length > 1) {
      entries.push(item("close-other-tabs", "Close other tabs", () => closeOtherTabs(path)));
    }
    if (explorerPath) entries.push(MENU_SEPARATOR);
    if (filePath) {
      entries.push(item("copy-path", "Copy path", () => copyPath(filePath)));
    }
    if (explorerPath) {
      entries.push(item("show-in-explorer", "Show in Files", () => showInExplorer(explorerPath)));
    }
    return entries;
  };

  const moveTab = useCallback((path: string, toIndex: number) => {
    setOpenTabs((current) => {
      const next = current.filter((tab) => tab !== path);
      next.splice(toIndex, 0, path);
      return next;
    });
  }, []);

  const openWikilink = useCallback(
    (target: string) => {
      const match = resolveDemoWikilink(
        knownFiles.map((file) => file.path),
        target,
      );
      openDocument(match ?? `${target.trim().replace(/\.md$/i, "")}.md`);
    },
    [knownFiles, openDocument],
  );

  const newPageMarkdown = (title: string) =>
    `---\ntitle: ${title}\nicon: 📝\n---\nStart writing here. Type **/** for commands or **[[** to link another page.\n`;

  const createDocument = useCallback(
    (folder = "") => {
      flushActiveDraft();
      const workspacePaths = new Set(
        collectWorkspacePaths([...Object.keys(getDemoState().pages), ...emptyFolders]),
      );
      const prefix = folder ? `${folder}/` : "";
      let index = 1;
      let path = `${prefix}Untitled.md`;
      while (workspacePaths.has(path)) {
        index += 1;
        path = `${prefix}Untitled ${index}.md`;
      }
      storeDraft(path, newPageMarkdown(filenameStem(path)), true);
      showDocument(path);
      setEditorActivated(true);
      setEditorAutoFocus("start");
    },
    [emptyFolders, flushActiveDraft, showDocument, storeDraft],
  );

  const createDocumentAtPath = useCallback(
    (path: string) => {
      storeDraft(path, newPageMarkdown(filenameStem(path)), true);
      // Explorer calls onOpenFile immediately after the bridge resolves, before
      // React has published the new documents prop. Select it here so the new
      // file still opens in that same interaction.
      showDocument(path);
      setEditorActivated(true);
      setEditorAutoFocus("start");
    },
    [showDocument, storeDraft],
  );

  const moveDraftPath = useCallback((fromPath: string, toPath: string) => {
    commitDemo((state) => {
      let next: DemoState = {
        ...state,
        pages: Object.fromEntries(
          Object.entries(state.pages).map(([path, markdown]) => [
            rewritePathPrefix(path, fromPath, toPath),
            markdown,
          ]),
        ),
        folders: state.folders.map((path) => rewritePathPrefix(path, fromPath, toPath)),
      };
      for (const path of Object.keys(state.pages))
        if (isPathAtOrBelow(path, fromPath))
          next = withFileMoment(next, rewritePathPrefix(path, fromPath, toPath), "rename");
      return next;
    });
    setActivePath((current) => rewritePathPrefix(current, fromPath, toPath));
    setPinnedPages((current) => current.map((path) => rewritePathPrefix(path, fromPath, toPath)));
  }, []);

  const deleteDraftPath = useCallback(
    (path: string) => {
      const deleted = (entry: string) => isPathAtOrBelow(entry, path);
      const before = getDemoState();
      const deletedDrafts = Object.entries(before.pages).filter(([entry]) => deleted(entry));
      const deletedFolders = before.folders.filter(deleted);
      const deletedPins = pinnedPages.filter(deleted);
      const next = commitDemo((state) => {
        let next: DemoState = {
          ...state,
          pages: Object.fromEntries(
            Object.entries(state.pages).filter(([entry]) => !deleted(entry)),
          ),
          folders: state.folders.filter((entry) => !deleted(entry)),
        };
        for (const [entry] of deletedDrafts) next = withFileMoment(next, entry, "delete");
        return next;
      }).pages;
      const remainingTabs = openTabs.filter((tab) => !deleted(tab));
      setOpenTabs(remainingTabs);
      if (deleted(activePath)) {
        // The next open tab takes over, as when the tab closes; with none left
        // the editor group is empty.
        const index = Math.max(0, openTabs.indexOf(activePath));
        setActivePath(
          remainingTabs[Math.min(index, remainingTabs.length - 1)] ??
            Object.keys(next)[0] ??
            DEMO_PAGES[0].path,
        );
        setShowSource(false);
      }
      setPinnedPages((current) => current.filter((entry) => !deleted(entry)));
      return () => {
        commitDemo((state) => {
          let restored: DemoState = {
            ...state,
            pages: { ...state.pages, ...Object.fromEntries(deletedDrafts) },
            folders: [...new Set([...state.folders, ...deletedFolders])],
          };
          for (const [entry] of deletedDrafts) restored = withFileMoment(restored, entry, "write");
          return restored;
        });
        setPinnedPages((current) => [...new Set([...current, ...deletedPins])]);
      };
    },
    [activePath, openTabs, pinnedPages],
  );

  const updateIdentity = useCallback(
    (nextFullText: string) => {
      cancelPendingSave();
      // Untouched text comes from the store, which holds other tabs' edits.
      const body = editorDirty.current
        ? (editorRef.current?.getMarkdown() ?? activeBody)
        : activeBody;
      const next = applyFrontmatter(body, parseFrontmatter(nextFullText).meta);
      editorDirty.current = false;
      storeDraft(activePath, next);
      setSaveState("saving");
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        setSaveState("saved");
        saveTimer.current = null;
      }, 650);
    },
    [activeBody, activePath, cancelPendingSave, storeDraft],
  );

  const toggleSource = useCallback(() => {
    if (!showSource && pageOpen) flushActiveDraft();
    setShowSource((current) => !current);
  }, [flushActiveDraft, pageOpen, showSource]);

  const showFiles = useCallback(() => {
    setActivePanel("explorer");
    setSidebarVisible(true);
  }, []);

  const showSearch = useCallback(() => {
    setActivePanel("search");
    setSidebarVisible(true);
  }, []);

  const showHistory = useCallback(() => {
    setActivePanel("history");
    setSidebarVisible(true);
  }, []);

  const selectPanel = useCallback(
    (next: Exclude<DemoPanelId, "graph">) => {
      if (next === activePanel) {
        setSidebarVisible((current) => !current);
        return;
      }
      setActivePanel(next);
      setSidebarVisible(true);
    },
    [activePanel],
  );

  const toggleSidebar = useCallback(() => setSidebarVisible((current) => !current), []);

  // The Graph tab, or a side panel, from the phone's bottom bar.
  const selectPhoneView = useCallback(
    (view: DemoPanelId) => {
      if (view === "graph") openDocument(GRAPH_TAB_PATH);
      else if (view === "chats" && activePanel !== "chats") showChats(null);
      else selectPanel(view);
    },
    [activePanel, openDocument, selectPanel, showChats],
  );

  const showNeighbourTab = useCallback(
    (step: 1 | -1) => {
      const index = openTabs.indexOf(activePath);
      const next = openTabs[(index + step + openTabs.length) % openTabs.length];
      if (next) openDocument(next);
    },
    [activePath, openDocument, openTabs],
  );

  // The desktop's commands the demo can run, under the desktop's names.
  const commands = useMemo<Command[]>(() => {
    const command = (id: keyof typeof COMMAND_ROWS, run: () => void) => ({
      id,
      label: COMMAND_ROWS[id].label,
      run,
    });
    return [
      command("new-file", createDocument),
      command("quick-open", () => setPalette("quick-open")),
      command("toggle-sidebar", toggleSidebar),
      ...(activeTab !== null ? [command("close-tab", () => closeTab(activeTab))] : []),
      ...(pageOpen ? [command("toggle-markdown-source", toggleSource)] : []),
      ...(openTabs.length > 1
        ? [
            command("next-tab", () => showNeighbourTab(1)),
            command("previous-tab", () => showNeighbourTab(-1)),
          ]
        : []),
      command("show-explorer", showFiles),
      command("show-search", showSearch),
      command("show-chats", () => showChats(null)),
      command("show-graph", () => openDocument(GRAPH_TAB_PATH)),
      command("show-history", showHistory),
    ];
  }, [
    activeTab,
    closeTab,
    createDocument,
    openDocument,
    showHistory,
    openTabs.length,
    pageOpen,
    showChats,
    showFiles,
    showNeighbourTab,
    showSearch,
    toggleSidebar,
    toggleSource,
  ]);

  const openSettings = useCallback(
    () =>
      reportShellFailure({
        tone: "warning",
        identity: "demo-settings",
        message: "The demo has no settings. Download dohc to change yours.",
      }),
    [reportShellFailure],
  );

  const createGroupRight = useCallback(
    () =>
      reportShellFailure({
        tone: "warning",
        identity: "demo-editor-group",
        message: "The demo has one editor group. Download dohc to split the editor.",
      }),
    [reportShellFailure],
  );

  // Shell shortcuts work while focus is in the demo. A browser keeps some
  // for itself, such as closing its own tab.
  const runShortcut = useCallback(
    (event: React.KeyboardEvent) => {
      const id = matchShellShortcut(event.nativeEvent, window.dohcDesktop?.platform);
      const run =
        id === "command-palette"
          ? () => setPalette("commands")
          : id === "quick-open"
            ? () => setPalette("quick-open")
            : id === "toggle-sidebar"
              ? toggleSidebar
              : id === "new-file"
                ? createDocument
                : id === "close-tab" && activeTab !== null
                  ? () => closeTab(activeTab)
                  : id === "next-tab"
                    ? () => showNeighbourTab(1)
                    : id === "previous-tab"
                      ? () => showNeighbourTab(-1)
                      : id === "settings"
                        ? openSettings
                        : id === "new-editor-group-right" && activeTab !== null
                          ? createGroupRight
                          : null;
      if (!run) return;
      event.preventDefault();
      if (!deletion) run();
    },
    [
      activeTab,
      closeTab,
      createDocument,
      createGroupRight,
      deletion,
      openSettings,
      showNeighbourTab,
      toggleSidebar,
    ],
  );

  const createFolder = useCallback((path: string) => {
    setEmptyFolders((current) => (current.includes(path) ? current : [...current, path]));
  }, []);

  const togglePinnedPage = useCallback((path: string) => {
    setPinnedPages((current) =>
      current.includes(path) ? current.filter((entry) => entry !== path) : [...current, path],
    );
  }, []);

  const setAppPinned = useCallback((appRoot: string, pinned: boolean) => {
    setPinnedApps((current) =>
      pinned
        ? current.includes(appRoot)
          ? current
          : [...current, appRoot]
        : current.filter((entry) => entry !== appRoot),
    );
  }, []);

  const newCollection = useCallback(
    () =>
      reportShellFailure({
        tone: "warning",
        identity: "demo-new-collection",
        message: "The demo's Collections are fixed. Download dohc to make your own.",
      }),
    [reportShellFailure],
  );

  useLayoutEffect(() => {
    configureDemoDesktopBridge({
      documents,
      folders: emptyFolders,
      fixedPaths: FIXED_PATHS,
      createFile: createDocumentAtPath,
      createFolder,
      movePath: moveDraftPath,
      deletePath: deleteDraftPath,
    });
  }, [createDocumentAtPath, createFolder, deleteDraftPath, documents, emptyFolders, moveDraftPath]);

  const sourceToggle = (labels: { shown: string; hidden: string }) => ({
    label: showSource ? labels.shown : labels.hidden,
    testId: "markdown-edit-toggle",
    onClick: toggleSource,
  });

  const activateEditor = useCallback((target: DemoEditorFocusTarget = "end") => {
    void loadMarkdownEditor().catch(() => undefined);
    setEditorActivated(true);
    setEditorAutoFocus(target);
  }, []);

  const clearEditorAutoFocus = useCallback(() => {
    setEditorAutoFocus(null);
  }, []);

  const togglePreviewTask = useCallback(
    (taskIndex: number, checked: boolean, expected?: { path: string; text: string }) => {
      if (expected && expected.path !== activePath) return;
      const currentFull = getDemoState().pages[activePath];
      if (currentFull === undefined) return;
      const parsed = parseFrontmatter(currentFull);
      const nextBody = toggleTaskItemInMarkdown(parsed.body, taskIndex, checked, expected?.text);
      if (nextBody === parsed.body) return;
      storeDraft(activePath, applyFrontmatter(nextBody, parsed.meta));
    },
    [activePath, storeDraft],
  );

  const chatsSection = (
    <DemoChunkBoundary key="chats-section" inline>
      <Suspense fallback={null}>
        <LazyExplorerChatsSection
          workspaceId={WORKSPACE_ID}
          chats={demoChannelRecords(demo.chat).map((channel) => ({
            channelId: channel.id,
            kind: channel.kind,
            title: channel.name,
            unreadCount: channel.unreadCount,
          }))}
          userSettings={userSettings}
          onOpenChat={showChats}
          onOpenAllChats={() => showChats(null)}
        />
      </Suspense>
    </DemoChunkBoundary>
  );
  const chatsView = (
    <DemoChunkBoundary key="chats">
      <Suspense fallback={null}>
        <LazyChatsView
          workspaceId={WORKSPACE_ID}
          navKey={chatsNav.key}
          initialNav={chatsNav.nav}
          onOpenFileChat={(thread) => thread.path && openDocument(thread.path)}
          onOpenPath={openDocument}
          onError={viewError}
          onNotice={showSuccessNotice}
          userSettings={userSettings}
          mentionCandidates={MENTION_CANDIDATES}
        />
      </Suspense>
    </DemoChunkBoundary>
  );
  const historyView = (
    <DemoChunkBoundary key="history">
      <Suspense fallback={null}>
        <LazyHistoryView
          entries={history}
          collections={historyCollections}
          onOpenMoment={(_momentId, path) => {
            if (documents.some((document) => document.path === path) || FIXED_FILES.has(path))
              openDocument(path);
          }}
        />
      </Suspense>
    </DemoChunkBoundary>
  );

  const markdownPreview = (
    <DemoMarkdownPreview
      value={activeBody}
      docPath={activePath}
      knownFiles={knownFiles}
      resolveWorkspaceAssetUrl={resolveDemoWorkspaceAssetUrl}
      assetsHydrated={assetsHydrated}
      onOpenWikilink={openWikilink}
      onToggleTask={(index, checked) => togglePreviewTask(index, checked)}
      onPreloadEditor={() => void loadMarkdownEditor()}
      onActivateEditor={(target) => activateEditor(target ?? "end")}
    />
  );

  let view: React.ReactNode;
  if (activeView?.kind === "page") {
    view = (
      <>
        <ViewActions
          actions={
            <ShellErrorReporter.Provider value={reportShellFailure}>
              <ShellNoticeClear.Provider value={clearIdentity}>
                <DocumentControls
                  toggle={sourceToggle({ shown: "WYSIWYG", hidden: "Source" })}
                  menu={{
                    workspaceId: WORKSPACE_ID,
                    path: activePath,
                    suggestedName: filenameStem(activePath),
                    getMarkdown: () => composeCurrentDocument(),
                  }}
                />
              </ShellNoticeClear.Provider>
            </ShellErrorReporter.Provider>
          }
        />
        {showSource ? (
          <textarea
            className="demo-source"
            value={activeFullText}
            readOnly
            spellCheck={false}
            aria-label="Read-only Markdown source"
          />
        ) : null}
        <div
          className="min-h-0 flex-1 overflow-auto bg-bg text-[length:var(--dohc-editor-font-size)] [scrollbar-gutter:stable]"
          data-dohc-doc-pane=""
          hidden={showSource}
        >
          <div
            className="group/topmatter"
            onFocusCapture={() => void loadMarkdownEditor().catch(() => undefined)}
            onPointerEnter={() => void loadMarkdownEditor().catch(() => undefined)}
          >
            <PageIdentity
              body={activeFullText}
              onChange={updateIdentity}
              filenameStem={filenameStem(activePath)}
              onEnterBody={() => {
                if (editorActivated && editorRef.current) editorRef.current.focus("start");
                else {
                  windowRef.current?.focus({ preventScroll: true });
                  activateEditor("start");
                }
              }}
            />
            <PropertiesPanel
              body={activeFullText}
              onChange={updateIdentity}
              onShowSource={toggleSource}
            />
          </div>
          {editorActivated && assetsHydrated ? (
            <DemoChunkBoundary
              key={activeTab ?? "page"}
              fallback={
                <>
                  <div
                    role="status"
                    className="mx-auto mb-3 flex max-w-[var(--dohc-editor-measure)] items-center justify-between gap-3 rounded-md border border-line bg-panel px-3 py-2 text-[12px] text-muted"
                  >
                    <span>The editor could not load. Reload the page to edit.</span>
                    <button
                      type="button"
                      onClick={() => window.location.reload()}
                      className="shrink-0 cursor-pointer rounded-md border border-line bg-bg px-2.5 py-1 text-[12px] text-ink hover:bg-hover"
                    >
                      Reload page
                    </button>
                  </div>
                  {markdownPreview}
                </>
              }
              onError={() =>
                reportShellFailure({
                  identity: "demo-editor-load",
                  message: "The editor could not load. Reload the page to edit.",
                  action: { label: "Reload page", run: () => window.location.reload() },
                })
              }
            >
              <Suspense fallback={markdownPreview}>
                <LazyMarkdownEditor
                  key={activePath}
                  ref={editorRef}
                  value={activeBody}
                  onDirty={scheduleSave}
                  workspaceId={WORKSPACE_ID}
                  path={activePath}
                  knownFiles={knownFiles}
                  onOpenWikilink={openWikilink}
                  resolveWorkspaceAssetUrl={resolveDemoWorkspaceAssetUrl}
                  collab={null}
                  focusOnMount={editorAutoFocus}
                  onFocused={clearEditorAutoFocus}
                />
              </Suspense>
            </DemoChunkBoundary>
          ) : (
            markdownPreview
          )}
        </div>
      </>
    );
  } else if (activeView?.kind === "app") {
    const app = activeView.app;
    view = (
      <>
        <ViewActions
          actions={
            <DocumentControls
              toggle={sourceToggle({ shown: "App", hidden: "Source" })}
              menu={null}
            />
          }
        />
        {showSource && (
          <textarea
            className="demo-source"
            value={app.files[app.entryPath] ?? ""}
            readOnly
            spellCheck={false}
            aria-label={`Read-only source of ${app.entryPath}`}
          />
        )}
        <DemoChunkBoundary key={activeTab ?? "app"}>
          <Suspense fallback={<div className="flex min-h-0 flex-1 flex-col bg-bg" />}>
            <LazyDemoAppFrame
              app={app}
              theme={theme}
              hidden={showSource}
              onError={(message, cause, retry) =>
                reportShellFailure({ message, cause, retry, identity: `demo-app-${app.root}` })
              }
            />
          </Suspense>
        </DemoChunkBoundary>
      </>
    );
  } else if (activeView?.kind === "source") {
    view = (
      <textarea
        className="demo-source"
        value={activeView.text}
        readOnly
        spellCheck={false}
        aria-label={`Read-only source of ${activePath}`}
      />
    );
  } else if (activeView?.kind === "collection") {
    const collection = activeView.collection;
    view = (
      <DemoChunkBoundary key={activeTab ?? "collection"}>
        <Suspense fallback={<div className="flex min-h-0 flex-1 flex-col bg-bg" />}>
          <LazyCollectionView
            workspaceId={WORKSPACE_ID}
            collection={collection}
            recordsChanged={demo.revisions[collection.path] ?? 1}
            onReportShellFailure={reportShellFailure}
            onSettled={clearIdentity}
            confirmDelete={(row) => {
              void loadOverlays();
              return new Promise((answer) =>
                setDeletion({
                  recordId: row.id,
                  collectionName: collection.description.name,
                  answer,
                }),
              );
            }}
          />
        </Suspense>
      </DemoChunkBoundary>
    );
  } else if (activeView?.kind === "chats") {
    view = phone && sidebarVisible && activePanel === "chats" ? null : chatsView;
  } else if (activeView?.kind === "graph") {
    view = (
      <DemoChunkBoundary key={activeTab ?? "graph"}>
        <Suspense fallback={<div className="flex min-h-0 flex-1 flex-col bg-bg" />}>
          <LazyGraphView
            workspaceId={WORKSPACE_ID}
            refreshKey={graphKey(demo)}
            onOpenPath={openDocument}
            onShowChats={showChats}
            onError={viewError}
          />
        </Suspense>
      </DemoChunkBoundary>
    );
  } else {
    view = (
      <EmptyEditorGroup
        platform={window.dohcDesktop?.platform}
        create={{ markdown: createDocument }}
        recent={recentPaths}
        files={documents}
        onOpen={openDocument}
      />
    );
  }

  // Keep the job in view. On short screens make room for Priya's row below the steps.
  const openFromPage = useCallback(
    (open: () => void, showGuest = false) => {
      setPalette(null);
      setShowSource(false);
      open();
      windowRef.current?.focus({ preventScroll: true });
      const steps =
        showGuest && jobHost && window.innerHeight - jobHost.clientHeight < 540
          ? jobHost.querySelector(".job-steps")
          : null;
      (steps ?? document.getElementById("demo"))?.scrollIntoView();
    },
    [jobHost],
  );

  // Restore focus & caret into the live PageIdentity textarea once React
  // commits an early SSR title edit so PageIdentity initializes titleDraft from
  // the edited value instead of the stale seed.
  useEffect(() => {
    if (!pendingTitleFocus || activePath !== pendingTitleFocus.path) return;
    const field = windowRef.current?.querySelector<HTMLTextAreaElement>(
      'textarea[data-testid="page-title"]',
    );
    if (!field || field.value !== pendingTitleFocus.title) return;
    field.focus();
    if (pendingTitleFocus.selectionStart !== null && pendingTitleFocus.selectionEnd !== null) {
      field.setSelectionRange(pendingTitleFocus.selectionStart, pendingTitleFocus.selectionEnd);
    }
    setPendingTitleFocus(null);
  }, [activeFullText, activePath, pendingTitleFocus]);

  // Replay interactions made on the SSR shell before React committed.
  const replayedRef = useRef(false);
  useEffect(() => {
    const actions = pendingReplayRef.current;
    if (replayedRef.current || actions.length === 0) return;
    replayedRef.current = true;
    pendingReplayRef.current = [];
    const folderToggles: string[] = [];
    for (let idx = 0; idx < actions.length; idx += 1) {
      const action = actions[idx]!;
      switch (action.kind) {
        case "open-tab":
          if (action.fromPage) openFromPage(() => openDocument(action.path), action.showGuest);
          else openDocument(action.path);
          break;
        case "close-tab":
          closeTab(action.path);
          break;
        case "open-history":
          if (action.fromPage) openFromPage(showHistory);
          else showHistory();
          break;
        case "select-panel":
          selectPanel(action.panel);
          break;
        case "toggle-sidebar":
          toggleSidebar();
          break;
        case "toggle-folder":
          folderToggles.push(action.path);
          break;
        case "toggle-task":
          togglePreviewTask(action.taskIndex, action.checked, {
            path: action.path,
            text: action.expectedText,
          });
          break;
        case "edit-title": {
          const existing = getDemoState().pages[action.path];
          if (existing === undefined) break;
          const parsed = parseFrontmatter(existing);
          const currentTitle = displayFrontmatterValue(parsed.meta.title);
          if (currentTitle !== action.expectedTitle) break;
          if (action.title !== currentTitle) {
            const nextMeta = { ...parsed.meta };
            if (action.title.length === 0) delete nextMeta.title;
            else nextMeta.title = action.title;
            storeDraft(action.path, applyFrontmatter(existing, orderFrontmatter(nextMeta)));
          }
          const focusTakenLater = actions
            .slice(idx + 1)
            .some(
              (later) =>
                later.kind === "open-tab" ||
                later.kind === "activate-editor" ||
                later.kind === "open-quick-open" ||
                later.kind === "open-wikilink",
            );
          if (action.focused && !focusTakenLater) {
            setPendingTitleFocus({
              path: action.path,
              title: action.title,
              selectionStart: action.selectionStart,
              selectionEnd: action.selectionEnd,
            });
          }
          break;
        }
        case "activate-editor":
          activateEditor(action.target ?? "end");
          break;
        case "open-wikilink":
          openWikilink(action.target);
          break;
        case "open-quick-open":
          void loadOverlays();
          setPalette("quick-open");
          break;
        case "phone-view":
          selectPhoneView(action.view);
          break;
      }
    }
    if (folderToggles.length > 0) setToggleFolders(folderToggles);
  }, [
    activateEditor,
    closeTab,
    openDocument,
    openFromPage,
    openWikilink,
    selectPanel,
    selectPhoneView,
    showHistory,
    storeDraft,
    togglePreviewTask,
    toggleSidebar,
  ]);

  const notices = (
    <NoticeCenter
      workspaceId={WORKSPACE_ID}
      host="rail"
      activeAgentRun={null}
      onOpenHistory={showHistory}
      workspaceErrors={shellErrors.map((error) => ({
        ...error,
        copy: { report: error.message },
        canRetry: error.retry !== null,
        ...(error.action ? { actionLabel: error.action.label } : {}),
      }))}
      onRetryWorkspaceError={retryShellError}
      onWorkspaceErrorAction={runShellErrorAction}
      onHideWorkspaceError={hideShellError}
      onDismissWorkspaceError={dismissShellError}
    />
  );

  return (
    <div
      ref={windowRef}
      className="demo-window"
      data-theme={theme}
      data-sidebar-visible={sidebarVisible}
      tabIndex={-1}
      onKeyDown={runShortcut}
    >
      {jobHost &&
        createPortal(
          <DemoJob
            state={demo}
            activeTab={activeTab}
            historyOpen={sidebarVisible && activePanel === "history"}
            planner={JOB_PLANNER}
            guests={JOB_GUESTS}
            savedOnlyInTab={savedOnlyInTab}
            disabled={!!deletion}
            onOpenTab={(path) => openFromPage(() => openDocument(path), true)}
            onOpenHistory={() => openFromPage(showHistory)}
            onPointTab={preloadTabView}
            onPointHistory={() => void loadHistoryView()}
            onOpenChannel={(name) =>
              openFromPage(() => {
                const channel = demoChannelRecords(getDemoState().chat).find(
                  (each) => each.name === name,
                );
                if (channel) showChats({ level: "channel", channel });
                else refuseOpen();
              })
            }
          />,
          jobHost,
        )}
      {tripActions &&
        createPortal(
          TRIP_STOPS.map(({ path, hint, icon }) => (
            <button
              key={path}
              type="button"
              disabled={!!deletion}
              data-demo-trip-path={path}
              onPointerEnter={() => preloadTabView(path)}
              onFocus={() => preloadTabView(path)}
              onClick={() => openFromPage(() => openDocument(path))}
            >
              <img
                src={`/${icon}.png`}
                width="38"
                height="38"
                alt=""
                loading="lazy"
                decoding="async"
              />
              <span>
                <strong>{TAB_LABELS.get(path)}</strong>
                {hint}
              </span>
              <ArrowUpRight size={18} aria-hidden="true" />
            </button>
          )),
          tripActions,
        )}
      <Titlebar
        workspace={DEMO_WORKSPACE}
        workspaces={[DEMO_WORKSPACE]}
        onSwitchWorkspace={() => undefined}
        onQuickOpen={() => setPalette("quick-open")}
        version={<DemoVersion />}
        workspaceStatus={
          savedOnlyInTab ? undefined : (
            <WorkspaceSyncStatus syncStatus={DEMO_SYNC_STATUS} failedSaves={0} />
          )
        }
        primarySidebar={{ visible: sidebarVisible, onToggle: toggleSidebar }}
      />
      <span
        className="demo-window-controls"
        data-mac={window.dohcDesktop?.platform === "darwin" || undefined}
        aria-hidden
      >
        <span className="demo-window-control" />
        <span className="demo-window-control" />
        <span className="demo-window-control" />
      </span>

      <ShellErrorReporter.Provider value={reportShellFailure}>
        <ShellNoticeClear.Provider value={clearIdentity}>
          <PendingSendsProvider workspaceId={WORKSPACE_ID}>
            <PendingSendNotices />
            <div className="demo-workbench">
              {!phone ? (
                <ActivityBar
                  activeView={activePanel}
                  sidebarVisible={sidebarVisible}
                  graphActive={activeTab === GRAPH_TAB_PATH}
                  showSharing={false}
                  onSelectView={(view) => {
                    if (view !== "sharing") selectPanel(view);
                  }}
                  onViewPointed={preloadPanelView}
                  onOpenGraph={() => openDocument(GRAPH_TAB_PATH)}
                  onGraphPointed={() => void loadGraphView()}
                  onOpenSettings={openSettings}
                  notices={notices}
                />
              ) : null}
              <DemoSidebar
                activePanel={activePanel}
                visible={sidebarVisible}
                documents={documents}
                fixedFiles={FIXED_PATHS}
                folders={emptyFolders}
                activePath={activeTab}
                openTabs={openTabs}
                tabLabels={TAB_LABELS}
                pinnedPages={pinnedPages}
                pinnedApps={pinnedApps}
                onTogglePinnedPage={togglePinnedPage}
                onSetAppPinned={setAppPinned}
                onNewCollection={newCollection}
                onShowFiles={showFiles}
                onOpenDocument={openDocument}
                onOpenBeside={createGroupRight}
                onUnpin={(pin) => {
                  const tab = parseTab(pin);
                  if (tab.kind === "site" && tab.siteRoot !== null)
                    setAppPinned(tab.siteRoot, false);
                  else setPinnedPages((current) => current.filter((path) => path !== pin));
                }}
                chatsView={phone ? chatsView : chatsSection}
                historyView={historyView}
                onOpenTabsChange={setOpenTabs}
                onCreateDocument={createDocument}
                onBeforeChanges={async () => flushActiveDraft()}
                onError={reportFailureMessage}
                onNotice={showSuccessNotice}
                revealPaths={explorerReveal}
                onRevealed={clearExplorerReveal}
                toggleFolders={toggleFolders}
              />

              <main
                // On a phone the side panel covers the editor, so nothing behind it takes focus.
                inert={phone && sidebarVisible}
                className="flex min-w-0 flex-1 flex-col bg-bg"
                onPointerOverCapture={(event) => {
                  const tab =
                    event.target instanceof Element
                      ? event.target.closest<HTMLElement>('[role="tab"][data-testid^="tab-"]')
                      : null;
                  const testId = tab?.dataset.testid;
                  if (testId?.startsWith("tab-")) {
                    const raw = testId.slice("tab-".length);
                    preloadTabView(
                      raw.startsWith("dohc://") ? `tab://${raw.slice("dohc://".length)}` : raw,
                    );
                  }
                }}
                onContextMenuCapture={(event) => {
                  tabMenuPoint.current = { x: event.clientX, y: event.clientY };
                }}
              >
                <EditorGroupFrame
                  tabs={(actionsRef) => (
                    <EditorTabs
                      actionsRef={actionsRef}
                      groupId={DEMO_EDITOR_GROUP_ID}
                      groupNumber={1}
                      tabs={openTabs.map((path) => ({ path }))}
                      activeTab={activeTab}
                      activeTabDirty={pageOpen && saveState === "saving"}
                      files={fileEntries}
                      tabLabels={TAB_LABELS}
                      tabIcons={TAB_ICONS}
                      recoveryPaths={NO_PATHS}
                      onActivate={(_groupId, path) => openDocument(path)}
                      onClose={(_groupId, path) => closeTab(path)}
                      onContextMenu={(_groupId, path) =>
                        setTabMenu((current) => ({
                          id: (current?.id ?? 0) + 1,
                          path,
                          at: tabMenuPoint.current,
                        }))
                      }
                      onMove={(_groupId, path, toIndex) => moveTab(path, toIndex)}
                      onMoveToGroup={() => undefined}
                      onCreateGroupRight={createGroupRight}
                    />
                  )}
                >
                  {view}
                </EditorGroupFrame>
                {tabMenu ? (
                  <Menu
                    key={tabMenu.id}
                    label={TAB_LABELS.get(tabMenu.path) ?? filename(tabMenu.path)}
                    at={tabMenu.at}
                    open
                    onOpenChange={(open) => {
                      if (!open) setTabMenu(null);
                    }}
                    items={tabMenuItems(tabMenu.path)}
                    menuTestId="tab-menu"
                  />
                ) : null}
              </main>
            </div>
          </PendingSendsProvider>
        </ShellNoticeClear.Provider>
      </ShellErrorReporter.Provider>
      {phone ? (
        <DemoPhoneBar
          active={sidebarVisible ? activePanel : activeTab === GRAPH_TAB_PATH ? "graph" : null}
          onSelect={selectPhoneView}
          notices={notices}
        />
      ) : null}
      {deletion ? (
        <div className="demo-overlay">
          <DemoChunkBoundary
            onClose={() => {
              deletion.answer(false);
              setDeletion(null);
            }}
          >
            <Suspense fallback={null}>
              <LazyDeleteCollectionRecordDialog
                collectionName={deletion.collectionName}
                recordId={deletion.recordId}
                onCancel={() => {
                  deletion.answer(false);
                  setDeletion(null);
                }}
                onConfirm={() => {
                  deletion.answer(true);
                  setDeletion(null);
                }}
              />
            </Suspense>
          </DemoChunkBoundary>
        </div>
      ) : null}
      {palette ? (
        <div className="demo-overlay">
          <DemoChunkBoundary onClose={() => setPalette(null)}>
            <Suspense fallback={null}>
              {palette === "quick-open" ? (
                <LazyQuickOpenPalette
                  files={workspaceFiles}
                  recent={recentPaths}
                  pinned={pinnedPages}
                  onOpenPath={openDocument}
                  onClose={() => setPalette(null)}
                />
              ) : (
                <LazyCommandPalette
                  testId="command-palette"
                  toggleShortcut="command-palette"
                  commands={commands}
                  onClose={() => setPalette(null)}
                />
              )}
            </Suspense>
          </DemoChunkBoundary>
        </div>
      ) : null}
    </div>
  );
}

export function ProductDemo(props: {
  initialActions?: readonly DemoPendingAction[];
  onHydrated?: () => readonly DemoPendingAction[];
}) {
  return (
    <WorkspaceSessionProvider workspaceId={WORKSPACE_ID}>
      <ProductDemoWindow initialActions={props.initialActions} onHydrated={props.onHydrated} />
    </WorkspaceSessionProvider>
  );
}
