import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { SitePackageInfo, WorkspaceFileEntry } from "../../desktop/src/ipc/bridgeContract";
import { ActivityBar } from "../../desktop/src/renderer/workbench/ActivityBar";
import {
  CHATS_TAB_PATH,
  GRAPH_TAB_PATH,
} from "../../desktop/src/renderer/workbench/workbenchState";
import type { ExplorerApps } from "../../desktop/src/renderer/workbench/AppsSection";
import { Explorer } from "../../desktop/src/renderer/workbench/Explorer";
import { SidePanel } from "../../desktop/src/renderer/workbench/SidePanel";
import { useWorkspaceSearch } from "../../desktop/src/renderer/workbench/useWorkspaceSearch";
import {
  projectTreePath,
  type PendingTreeChange,
} from "../../desktop/src/renderer/workbench/file-tree-optimistic";
import { DEMO_APPS } from "./demoApps";
import { DEMO_COLLECTIONS } from "./demoCollection";
import { DemoChunkBoundary } from "./DemoChunkBoundary";
import { DEMO_PANELS, type DemoPanelId } from "./demoPanels";

const DemoSearchView = lazy(() => import("./DemoSearchView"));

const noCollectionFolders: ReadonlySet<string> = new Set();
const APP_FOLDERS: ReadonlySet<string> = new Set(DEMO_APPS.map((app) => app.root));
const APP_FOLDER_ICONS: ReadonlyMap<string, string> = new Map(
  DEMO_APPS.flatMap((app) => (app.icon ? [[app.root, app.icon] as const] : [])),
);
const DATA_COLLECTIONS = DEMO_COLLECTIONS.map((collection) => ({
  datasetId: collection.description.datasetId,
  datasetPath: collection.path,
  tableId: collection.tableId,
  name: collection.description.name,
}));
const APPS: SitePackageInfo[] = DEMO_APPS.map((app) => ({
  root: app.root,
  title: app.title,
  ...(app.icon ? { icon: app.icon } : {}),
  ...(app.summary ? { summary: app.summary } : {}),
  kind: "static",
  confidence: "high",
  entryPath: app.entryPath,
  configPath: null,
  packagePath: null,
  packageManager: null,
  scripts: {},
  configuredScripts: {},
  configuredPreviewMode: null,
  configuredBuildOutput: null,
  buildOutputs: [],
  sourceFiles: Object.keys(app.files),
  shareManifest: { ok: false, reason: "no-runnable-artifact" },
  diagnostics: [],
  authority: { kind: "workspace" },
}));
const noop = () => {};

// The demo bridge changes the documents before it answers, so the one listing
// the Explorer sees is always current and settles each answered change.
const DEMO_LISTING = 0;
export const DEMO_EDITOR_GROUP_ID = "demo-editor-group";

export type DemoWorkspaceDocument = {
  path: string;
  title: string;
  body: string;
  icon?: string;
};

function parentFolders(paths: string[]): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      folders.add(parts.slice(0, index).join("/"));
    }
  }
  return [...folders].sort();
}

export function DemoSidebar(props: {
  activePanel: Exclude<DemoPanelId, "graph">;
  visible: boolean;
  phone: boolean;
  notices: ReactNode;
  onSelectPanel: (panel: Exclude<DemoPanelId, "graph">) => void;
  onPointPanel: (panel: DemoPanelId) => void;
  onOpenSettings: () => void;
  documents: DemoWorkspaceDocument[];
  // Files the visitor reads but does not edit: app source, Collection files.
  fixedFiles: readonly string[];
  folders?: string[];
  activePath: string | null;
  openTabs: readonly string[];
  tabLabels: ReadonlyMap<string, string>;
  pinnedPages: readonly string[];
  pinnedApps: readonly string[];
  onTogglePinnedPage: (path: string) => void;
  onSetAppPinned: (appRoot: string, pinned: boolean) => void;
  onNewCollection: () => void;
  onShowFiles: () => void;
  onOpenDocument: (path: string) => void;
  onOpenBeside: (path: string) => void;
  onUnpin: (pin: string) => void;
  chatsView: ReactNode;
  historyView: ReactNode;
  onOpenTabsChange: (update: (tabs: string[]) => string[]) => void;
  onCreateDocument: (folder: string) => void;
  onBeforeChanges: () => Promise<void>;
  onError: (message: string) => void;
  onNotice: (message: string, undo?: () => void) => void;
  revealPaths: readonly string[] | null;
  onRevealed: () => void;
  toggleFolders?: readonly string[] | null;
}) {
  const [width, setWidth] = useState(305);
  const explorerBoxRef = useRef<HTMLDivElement>(null);
  const prevPanelRef = useRef(props.activePanel);
  useEffect(() => {
    const prev = prevPanelRef.current;
    prevPanelRef.current = props.activePanel;
    if (prev === "search" && props.activePanel === "explorer" && props.visible) {
      const root = explorerBoxRef.current?.getRootNode();
      const active =
        root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      if (!active || active === document.body) {
        const target =
          explorerBoxRef.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ??
          explorerBoxRef.current?.querySelector<HTMLElement>('[data-testid="file-tree"]');
        target?.focus();
      }
    }
  }, [props.activePanel, props.visible]);
  const [expandedFolders, setExpandedFolders] = useState<string[]>(["Days"]);
  const [appliedToggles, setAppliedToggles] = useState<readonly string[] | null>(null);
  if (props.toggleFolders && props.toggleFolders !== appliedToggles) {
    setAppliedToggles(props.toggleFolders);
    setExpandedFolders((current) => {
      const next = new Set(current);
      for (const path of props.toggleFolders!) {
        if (next.has(path)) next.delete(path);
        else next.add(path);
      }
      return [...next];
    });
  }
  const [revealing, setRevealing] = useState(props.revealPaths);
  if (props.revealPaths !== revealing) {
    setRevealing(props.revealPaths);
    const ancestors = parentFolders([...(props.revealPaths ?? [])]);
    setExpandedFolders((current) => [...new Set([...current, ...ancestors])]);
  }
  const [searchError, setSearchError] = useState<{
    message: string;
    retry: () => void;
  } | null>(null);
  const reportSearchError = useCallback((error: unknown, retry: () => void) => {
    const fallback = "dohc could not search this workspace.";
    const detail = error instanceof Error ? error.message.trim() : "";
    setSearchError({
      message:
        detail && detail !== fallback && !detail.startsWith(`${fallback} `)
          ? `${fallback} ${detail}`
          : detail || fallback,
      retry,
    });
  }, []);
  const clearSearchError = useCallback(() => setSearchError(null), []);
  const search = useWorkspaceSearch("marketing-demo", reportSearchError, clearSearchError);
  const files = useMemo<WorkspaceFileEntry[]>(
    () => [
      ...props.documents.map((document) => ({
        path: document.path,
        kind: "file" as const,
        ...(document.icon ? { icon: document.icon } : {}),
      })),
      ...props.fixedFiles.map((path) => ({ path, kind: "file" as const })),
    ],
    [props.documents, props.fixedFiles],
  );
  const apps = useMemo<ExplorerApps>(
    () => ({
      state: { status: "ready", workspaceId: "marketing-demo", apps: APPS },
      retry: noop,
      pinnedApps: props.pinnedApps,
      onSetPinned: props.onSetAppPinned,
    }),
    [props.onSetAppPinned, props.pinnedApps],
  );
  const folders = useMemo(
    () =>
      [
        ...new Set([...parentFolders(files.map((file) => file.path)), ...(props.folders ?? [])]),
      ].sort(),
    [files, props.folders],
  );
  function reprojectPaths(changes: PendingTreeChange[]) {
    const project = (paths: string[]) => [
      ...new Set(
        paths.flatMap((path) => {
          const next = projectTreePath(path, changes);
          return next === null ? [] : [next];
        }),
      ),
    ];
    props.onOpenTabsChange(project);
    setExpandedFolders(project);
  }

  const isFiles = props.activePanel === "explorer";
  const panel = props.visible && (
    <SidePanel
      title={isFiles && !props.phone ? "" : DEMO_PANELS[props.activePanel].label}
      width={width}
      onWidthChange={setWidth}
    >
      {/* Keep Explorer mounted at the panel's full height while another panel
          overlays it so Apps/Collections collapse and tree scrollTop survive
          in Chromium without tripping jsdom's ShadowRoot display:none cache. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={explorerBoxRef}
          inert={!isFiles || undefined}
          aria-hidden={!isFiles || undefined}
          className={
            isFiles
              ? "flex min-h-0 flex-1 flex-col"
              : "pointer-events-none absolute inset-0 flex min-h-0 flex-col opacity-0"
          }
        >
          <Explorer
            workspaceId="marketing-demo"
            onOpenBeside={props.onOpenBeside}
            onUnpin={props.onUnpin}
            listed
            shareView={null}
            files={files}
            folders={folders}
            listingRequest={DEMO_LISTING}
            collectionFolders={noCollectionFolders}
            onOpenCollection={noop}
            onNewCollection={props.onNewCollection}
            appFolders={APP_FOLDERS}
            folderIcons={APP_FOLDER_ICONS}
            apps={apps}
            dataCollections={DATA_COLLECTIONS}
            onOpenDataCollection={(datasetPath) => props.onOpenDocument(datasetPath)}
            editorGroups={[
              {
                id: DEMO_EDITOR_GROUP_ID,
                tabs: props.openTabs.map((path) => ({ path })),
                activeTab: props.activePath,
                size: 1,
              },
            ]}
            activeEditorGroup={DEMO_EDITOR_GROUP_ID}
            tabLabels={props.tabLabels}
            expandedFolders={expandedFolders}
            pinned={[...props.pinnedPages]}
            newFolderRequest={null}
            onNewPage={props.onCreateDocument}
            onOpenFile={props.onOpenDocument}
            onActivateTab={(_groupId, path) => props.onOpenDocument(path)}
            onCollapseFolders={() => setExpandedFolders([])}
            onSetFolderExpanded={(path, expanded) =>
              setExpandedFolders((current) =>
                expanded
                  ? current.includes(path)
                    ? current
                    : [...current, path]
                  : current.filter((entry) => entry !== path),
              )
            }
            onToggleFolder={(path) =>
              setExpandedFolders((current) =>
                current.includes(path)
                  ? current.filter((entry) => entry !== path)
                  : [...current, path],
              )
            }
            onTogglePin={(path) =>
              APP_FOLDERS.has(path)
                ? props.onSetAppPinned(path, !props.pinnedApps.includes(path))
                : props.onTogglePinnedPage(path)
            }
            onBeginChanges={async () => {
              await props.onBeforeChanges();
              return {
                settle: async () => undefined,
                release: () => undefined,
              };
            }}
            onPathsChanged={reprojectPaths}
            onImportFiles={() => undefined}
            onRefreshShareMounts={() => undefined}
            onUnmountShare={() => undefined}
            onShare={() => undefined}
            onRefresh={() => DEMO_LISTING}
            onError={props.onError}
            onNotice={props.onNotice}
            revealPaths={props.revealPaths}
            onRevealed={props.onRevealed}
          />
        </div>
        {!isFiles ? (
          <div className="relative z-10 flex min-h-0 flex-1 flex-col bg-panel">
            {props.activePanel === "search" ? (
              <DemoChunkBoundary key="search">
                <Suspense fallback={null}>
                  <DemoSearchView
                    search={search}
                    searchError={searchError}
                    onRetrySearchError={() => {
                      const retry = searchError?.retry;
                      setSearchError(null);
                      retry?.();
                    }}
                    onOpenResult={props.onOpenDocument}
                    onEscape={props.onShowFiles}
                  />
                </Suspense>
              </DemoChunkBoundary>
            ) : props.activePanel === "chats" ? (
              props.chatsView
            ) : props.activePanel === "history" ? (
              props.historyView
            ) : null}
          </div>
        ) : null}
      </div>
    </SidePanel>
  );
  if (props.phone) return panel;
  const listOpen = props.visible && props.activePanel === "chats";
  return (
    <ActivityBar
      activeView={props.activePanel}
      sidebarVisible={props.visible}
      graphActive={props.activePath === GRAPH_TAB_PATH}
      chatsActive={props.activePath === CHATS_TAB_PATH}
      showChats
      showSharing={false}
      hasConflict={false}
      chatsUnreadCount={0}
      chatsActivity={false}
      viewsDisabled={false}
      onSelectView={(view) => {
        if (view === "chats" && listOpen) props.onShowFiles();
        else if (view !== "sharing") props.onSelectPanel(view);
      }}
      onViewPointed={(view) => {
        if (view !== "sharing") props.onPointPanel(view);
      }}
      onOpenChats={() => {
        if (listOpen) props.onShowFiles();
        props.onOpenDocument(CHATS_TAB_PATH);
      }}
      onOpenGraph={() => props.onOpenDocument(GRAPH_TAB_PATH)}
      onOpenGraphBeside={() => props.onOpenBeside(GRAPH_TAB_PATH)}
      onGraphPointed={() => props.onPointPanel("graph")}
      onOpenSettings={props.onOpenSettings}
      notices={props.notices}
    >
      {panel}
    </ActivityBar>
  );
}
