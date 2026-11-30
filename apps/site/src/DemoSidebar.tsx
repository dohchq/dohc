import { Maximize2 } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type {
  SitePackageInfo,
  TimelineEntry,
  WorkspaceFileEntry,
} from "../../desktop/src/ipc/bridgeContract";
import type { ChatsNav } from "../../desktop/src/renderer/workbench/ChatsView";
import type { DesktopUserSettings } from "../../desktop/src/settings/userSettings";
import type { HistoryCollections } from "../../desktop/src/renderer/workbench/EngineHistory";
import type { GraphNode } from "../../desktop/src/renderer/workbench/graphData";
import type { ExplorerApps } from "../../desktop/src/renderer/workbench/AppsSection";
import { ChatsView } from "../../desktop/src/renderer/workbench/ChatsView";
import { ReactionStoreProvider } from "../../desktop/src/renderer/workbench/reactionStore";
import { EngineHistoryView } from "../../desktop/src/renderer/workbench/EngineHistory";
import { Explorer } from "../../desktop/src/renderer/workbench/Explorer";
import { ExplorerModeSwitch } from "../../desktop/src/renderer/workbench/ExplorerModeSwitch";
import { GraphView } from "../../desktop/src/renderer/workbench/GraphView";
import { SearchView } from "../../desktop/src/renderer/workbench/SearchView";
import { SidePanel } from "../../desktop/src/renderer/workbench/SidePanel";
import { VIEW_IDENTITY } from "../../desktop/src/renderer/workbench/viewIdentity";
import type { ExplorerMode } from "../../desktop/src/renderer/workbench/workbenchState";

import { useWorkspaceSearch } from "../../desktop/src/renderer/workbench/useWorkspaceSearch";
import {
  projectTreePath,
  type PendingTreeChange,
} from "../../desktop/src/renderer/workbench/file-tree-optimistic";
import { DEMO_APPS } from "./demoApps";
import { DEMO_COLLECTIONS } from "./demoCollection";
import type { DemoPanelId } from "./demoPanels";
import { DEMO_PEOPLE } from "./demoChat";

const noCollectionFolders: ReadonlySet<string> = new Set();
const APP_FOLDERS: ReadonlySet<string> = new Set(DEMO_APPS.map((app) => app.root));
const DATA_COLLECTIONS = DEMO_COLLECTIONS.map((collection) => ({
  datasetId: collection.description.datasetId,
  datasetPath: collection.path,
  tableId: collection.tableId,
  name: collection.description.name,
}));
const APPS: SitePackageInfo[] = DEMO_APPS.map((app) => ({
  root: app.root,
  title: app.title,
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
const MENTION_CANDIDATES = (["sam", "priya", "jonas", "mei", "sam-agent"] as const).map((id) => ({
  id: `${DEMO_PEOPLE[id].kind === "agent" ? "agent" : "user"}:${id}`,
  kind: DEMO_PEOPLE[id].kind === "agent" ? ("agent" as const) : ("user" as const),
  handle: id,
  label: DEMO_PEOPLE[id].name,
  description: DEMO_PEOPLE[id].name,
}));
const noop = () => {};

// The demo has no editing pipeline, so no path ever holds a set-aside draft.
const NO_PATHS: ReadonlySet<string> = new Set();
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
  activePanel: DemoPanelId;
  visible: boolean;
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
  onOpenDocument: (path: string) => void;
  onCloseTab: (path: string) => void;
  onCloseAllTabs: () => void;
  onOpenTabsChange: (update: (tabs: string[]) => string[]) => void;
  onCreateDocument: (folder: string) => void;
  onBeforeChanges: () => Promise<void>;
  onError: (message: string) => void;
  onNotice: (message: string, undo?: () => void) => void;
  revealPaths: readonly string[] | null;
  onRevealed: () => void;
  onViewError: (message: string, cause?: unknown, retry?: (() => void) | null) => void;
  // Where Chats opens; a new `key` opens it there again.
  chatsNav: { key: number; nav: ChatsNav } | null;
  userSettings: DesktopUserSettings;
  onOpenChatThread: (node: GraphNode) => void;
  onOpenGraphTab: () => void;
  graphKey: string;
  history: TimelineEntry[];
  historyCollections: HistoryCollections;
}) {
  const [width, setWidth] = useState(305);
  const [openEditorsHeight, setOpenEditorsHeight] = useState(180);
  const [explorerMode, setExplorerMode] = useState<ExplorerMode>("home");
  const [expandedFolders, setExpandedFolders] = useState<string[]>(["Days"]);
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
      reveal: false,
      onRevealed: noop,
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

  if (!props.visible) return null;

  return (
    <SidePanel
      title={VIEW_IDENTITY[props.activePanel].label}
      heading={
        props.activePanel === "explorer" ? (
          <ExplorerModeSwitch mode={explorerMode} onChange={setExplorerMode} />
        ) : undefined
      }
      actions={
        props.activePanel === "graph" ? (
          <button
            type="button"
            data-testid="graph-open-tab"
            aria-label="Open Graph in tab"
            title="Open Graph in tab"
            onClick={props.onOpenGraphTab}
            className="grid size-6 place-items-center rounded text-subtle hover:bg-hover hover:text-ink"
          >
            <Maximize2 size={13} aria-hidden />
          </button>
        ) : undefined
      }
      width={width}
      onWidthChange={setWidth}
    >
      {props.activePanel === "explorer" ? (
        <Explorer
          workspaceId="marketing-demo"
          mode={explorerMode}
          onModeChange={setExplorerMode}
          listed
          shareView={null}
          files={files}
          folders={folders}
          listingRequest={DEMO_LISTING}
          collectionFolders={noCollectionFolders}
          onOpenCollection={noop}
          onNewCollection={props.onNewCollection}
          appFolders={APP_FOLDERS}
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
          dirtyPaths={NO_PATHS}
          recoveryPaths={NO_PATHS}
          expandedFolders={expandedFolders}
          pinned={[...props.pinnedPages]}
          openEditorsHeight={openEditorsHeight}
          onOpenEditorsHeightChange={setOpenEditorsHeight}
          newFolderRequest={null}
          onNewPage={props.onCreateDocument}
          onOpenFile={props.onOpenDocument}
          onActivateTab={(_groupId, path) => props.onOpenDocument(path)}
          onCloseTab={(_groupId, path) => props.onCloseTab(path)}
          onCloseAllTabs={props.onCloseAllTabs}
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
          onTogglePin={props.onTogglePinnedPage}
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
      ) : props.activePanel === "search" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {searchError ? (
            <div
              role="alert"
              className="flex min-h-8 shrink-0 items-center gap-2 border-b border-line bg-danger/10 px-3 text-[12px] text-danger"
            >
              <span className="min-w-0 flex-1 truncate">{searchError.message}</span>
              <button
                type="button"
                onClick={() => {
                  const retry = searchError.retry;
                  setSearchError(null);
                  retry();
                }}
                className="h-6 shrink-0 cursor-pointer rounded border border-danger/40 px-2 text-[11px] transition-colors hover:bg-danger/10"
              >
                Try again
              </button>
            </div>
          ) : null}
          <SearchView search={search} onOpenResult={props.onOpenDocument} />
        </div>
      ) : props.activePanel === "chats" ? (
        <ReactionStoreProvider workspaceId="marketing-demo">
          <ChatsView
            key={props.chatsNav?.key ?? 0}
            workspaceId="marketing-demo"
            {...(props.chatsNav ? { initialNav: props.chatsNav.nav } : {})}
            onOpenFileChat={(thread) => thread.path && props.onOpenDocument(thread.path)}
            onOpenPath={props.onOpenDocument}
            onError={props.onViewError}
            onNotice={props.onNotice}
            userSettings={props.userSettings}
            mentionCandidates={MENTION_CANDIDATES}
          />
        </ReactionStoreProvider>
      ) : props.activePanel === "graph" ? (
        <GraphView
          workspaceId="marketing-demo"
          activePath={props.activePath}
          refreshKey={props.graphKey}
          onOpenPath={props.onOpenDocument}
          onOpenChatThread={props.onOpenChatThread}
          chatMentionsAvailable
          onError={props.onViewError}
        />
      ) : props.activePanel === "history" ? (
        <EngineHistoryView
          entries={props.history}
          hasMore={false}
          loadingMore={false}
          onLoadMore={() => undefined}
          collections={props.historyCollections}
          onOpenMoment={(_momentId, path) => {
            // A moment of a deleted file opens nothing.
            if (
              props.documents.some((document) => document.path === path) ||
              props.fixedFiles.includes(path)
            )
              props.onOpenDocument(path);
          }}
        />
      ) : (
        (props.activePanel satisfies never)
      )}
    </SidePanel>
  );
}
