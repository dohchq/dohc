import { ArrowUpRight, Layers } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SyncStatusResult, WorkspaceSummary } from "../../desktop/src/ipc/bridgeContract";
import { PageIdentity } from "../../desktop/src/renderer/PageIdentity";
import { PropertiesPanel } from "../../desktop/src/renderer/PropertiesPanel";
import { Titlebar } from "../../desktop/src/renderer/Titlebar";
import { parseFrontmatter } from "../../desktop/src/renderer/markdown/frontmatter";
import { ActivityBar } from "../../desktop/src/renderer/workbench/ActivityBar";
import { EditorTabs } from "../../desktop/src/renderer/workbench/EditorTabs";
import { NoticeCenter } from "../../desktop/src/renderer/workbench/NoticeCenter";
import { EditorGroupFrame } from "../../desktop/src/renderer/workbench/tabRowActions";
import { WorkspaceSyncStatus } from "../../desktop/src/renderer/workbench/WorkspaceSyncStatus";
import {
  CHATS_TAB_PATH,
  GRAPH_TAB_PATH,
  siteTabPath,
  transactionalCollectionTabPath,
} from "../../desktop/src/renderer/workbench/workbenchState";
import { WorkspaceSessionProvider } from "../../desktop/src/renderer/workspace/workspaceSession";
import { DemoJob } from "./DemoJob";
import { DemoMarkdownPreview } from "./DemoMarkdownPreview";
import { DemoPhoneBar } from "./DemoPhoneBar";
import { DEMO_EDITOR_GROUP_ID, DemoSidebar, type DemoWorkspaceDocument } from "./DemoSidebar";
import { DEMO_APPS, type DemoApp } from "./demoApps";
import { DEMO_COLLECTIONS, GUESTS, type DemoCollection } from "./demoCollection";
import { getDemoState } from "./demoStore";
import {
  DEMO_AUTOMATION_FILES,
  DEMO_PAGES,
  DEMO_PINNED_PAGES,
  DEMO_WORKSPACE_NAME,
} from "./demoWorkspace";
import demoCss from "./demo.css?inline";

const WORKSPACE_ID = "marketing-demo";
const noop = () => {};

const DEMO_WORKSPACE: WorkspaceSummary = {
  workspaceId: WORKSPACE_ID,
  rootPath: DEMO_WORKSPACE_NAME,
  kind: "personal",
  mode: "local-first",
};

const DEMO_SYNC_STATUS: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

const appTab = (app: DemoApp) => siteTabPath(app.root);
const collectionTab = (collection: DemoCollection) =>
  transactionalCollectionTabPath(collection.path, collection.tableId);
const JOB_PLANNER = { tab: appTab(DEMO_APPS[0]!), name: DEMO_APPS[0]!.title };
const JOB_GUESTS = { tab: collectionTab(GUESTS), name: GUESTS.description.name };
const TRIP_STOPS = [
  { path: JOB_PLANNER.tab, hint: "Mark a deposit paid", icon: "folder" },
  { path: JOB_GUESTS.tab, hint: "Check the Paid column", icon: "data" },
  { path: appTab(DEMO_APPS[1]!), hint: "Split an expense", icon: "ramen" },
];
const TAB_LABELS: ReadonlyMap<string, string> = new Map([
  ...DEMO_APPS.map((app) => [appTab(app), app.title] as const),
  ...DEMO_COLLECTIONS.map(
    (collection) => [collectionTab(collection), collection.description.name] as const,
  ),
  [GRAPH_TAB_PATH, "Graph"],
  [CHATS_TAB_PATH, "Chats"],
]);
const TAB_ICONS: ReadonlyMap<string, string> = new Map(
  DEMO_APPS.flatMap((app) => (app.icon ? [[appTab(app), app.icon] as const] : [])),
);
const FIXED_PATHS = [
  ...DEMO_APPS.flatMap((app) => Object.keys(app.files)),
  ...DEMO_COLLECTIONS.map((collection) => collection.path),
  ...DEMO_AUTOMATION_FILES.map((file) => file.path),
];
const NO_PATHS: ReadonlySet<string> = new Set();

function filenameStem(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.md$/i, "");
}

function withSsrGlobals<T>(run: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const defaults: Record<string, unknown> = {
    window: {
      dohcDesktop: { platform: "linux" },
      matchMedia: () => ({
        matches: false,
        addEventListener: noop,
        removeEventListener: noop,
      }),
      addEventListener: noop,
      removeEventListener: noop,
    },
    document: {
      activeElement: null,
      body: null,
      documentElement: { dataset: {} },
      addEventListener: noop,
      removeEventListener: noop,
    },
    HTMLElement: class {},
    Element: class {},
    Node: class {},
  };
  const saved: Array<[string, boolean, unknown]> = [];
  for (const [key, value] of Object.entries(defaults)) {
    const existed = key in g;
    saved.push([key, existed, g[key]]);
    if (!existed) g[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, existed, prev] of saved) {
      if (!existed) delete g[key];
      else g[key] = prev;
    }
  }
}

export interface DemoSsrPayload {
  shadowHtml: string;
  jobHtml: string;
  tripActionsHtml: string;
  demoCss: string;
  demoPropertiesCss: string;
}

/**
 * Renders the initial desktop demo, its top job ticket, and the Lisbon trip
 * shortcuts at build time using the real desktop components so the demo paints
 * immediately from HTML with zero loading spinner and zero layout shift.
 */
export function renderDemoSsr(): DemoSsrPayload {
  return withSsrGlobals(() => {
    const demo = getDemoState();
    const activePath = Object.keys(demo.pages)[0] ?? DEMO_PAGES[0].path;
    const activeFullText = demo.pages[activePath] ?? "";
    const activeBody = parseFrontmatter(activeFullText).body;
    const openTabs = [
      activePath,
      appTab(DEMO_APPS[0]!),
      collectionTab(DEMO_COLLECTIONS[0]!),
      GRAPH_TAB_PATH,
    ];
    const documents: DemoWorkspaceDocument[] = Object.entries(demo.pages)
      .map(([path, markdown]) => {
        const parsed = parseFrontmatter(markdown);
        return {
          path,
          title: String(parsed.meta.title ?? filenameStem(path)),
          body: parsed.body,
          ...(typeof parsed.meta.icon === "string" ? { icon: parsed.meta.icon } : {}),
        };
      })
      .sort((left, right) => left.path.localeCompare(right.path));
    const knownFiles = documents.map((document) => ({
      path: document.path,
      title: document.title,
    }));
    const workspaceFiles = [
      ...documents,
      ...FIXED_PATHS.map((path) => ({ path, icon: undefined })),
    ];
    const fileEntries = new Map(
      workspaceFiles.map((file) => [
        file.path,
        {
          path: file.path,
          kind: "file" as const,
          ...("icon" in file && file.icon ? { icon: file.icon } : {}),
        },
      ]),
    );
    const pinnedApps = DEMO_APPS.map((app) => app.root);

    const notices = (
      <NoticeCenter
        workspaceId={WORKSPACE_ID}
        host="rail"
        activeAgentRun={null}
        onOpenHistory={noop}
        workspaceErrors={[]}
        onRetryWorkspaceError={noop}
        onWorkspaceErrorAction={noop}
        onHideWorkspaceError={noop}
        onDismissWorkspaceError={noop}
      />
    );

    const shadowHtml = renderToStaticMarkup(
      <WorkspaceSessionProvider workspaceId={WORKSPACE_ID}>
        <div
          className="demo-window"
          data-theme="light"
          data-sidebar-visible="true"
          data-ssr="true"
          tabIndex={-1}
        >
          <Titlebar
            workspace={DEMO_WORKSPACE}
            workspaces={[DEMO_WORKSPACE]}
            onSwitchWorkspace={noop}
            onQuickOpen={noop}
            version={
              <span
                title="You're working in the Main version"
                className="flex h-7 min-w-0 items-center gap-1.5 px-2 text-[13px] text-muted"
              >
                <Layers size={12} aria-hidden className="shrink-0" />
                <span className="min-w-0 truncate">Main</span>
              </span>
            }
            workspaceStatus={<WorkspaceSyncStatus syncStatus={DEMO_SYNC_STATUS} failedSaves={0} />}
            primarySidebar={{ visible: true, onToggle: noop }}
          />
          <span className="demo-window-controls" aria-hidden>
            <span className="demo-window-control" />
            <span className="demo-window-control" />
            <span className="demo-window-control" />
          </span>

          <div className="demo-workbench">
            <ActivityBar
              activeView="explorer"
              sidebarVisible
              graphActive={false}
              showSharing={false}
              onSelectView={noop}
              onOpenGraph={noop}
              onOpenSettings={noop}
              notices={notices}
            />
            <DemoSidebar
              activePanel="explorer"
              visible
              documents={documents}
              fixedFiles={FIXED_PATHS}
              folders={demo.folders}
              activePath={activePath}
              openTabs={openTabs}
              tabLabels={TAB_LABELS}
              pinnedPages={DEMO_PINNED_PAGES}
              pinnedApps={pinnedApps}
              onTogglePinnedPage={noop}
              onSetAppPinned={noop}
              onNewCollection={noop}
              onShowFiles={noop}
              onOpenDocument={noop}
              onOpenBeside={noop}
              onUnpin={noop}
              chatsView={null}
              historyView={null}
              onOpenTabsChange={noop}
              onCreateDocument={noop}
              onBeforeChanges={async () => undefined}
              onError={noop}
              onNotice={noop}
              revealPaths={null}
              onRevealed={noop}
            />
            <main className="flex min-w-0 flex-1 flex-col bg-bg">
              <EditorGroupFrame
                tabs={(actionsRef) => (
                  <EditorTabs
                    actionsRef={actionsRef}
                    groupId={DEMO_EDITOR_GROUP_ID}
                    groupNumber={1}
                    tabs={openTabs.map((path) => ({ path }))}
                    activeTab={activePath}
                    activeTabDirty={false}
                    files={fileEntries}
                    tabLabels={TAB_LABELS}
                    tabIcons={TAB_ICONS}
                    recoveryPaths={NO_PATHS}
                    onActivate={noop}
                    onClose={noop}
                    onContextMenu={noop}
                    onMove={noop}
                    onMoveToGroup={noop}
                    onCreateGroupRight={noop}
                  />
                )}
              >
                <div
                  className="min-h-0 flex-1 overflow-auto bg-bg text-[length:var(--dohc-editor-font-size)] [scrollbar-gutter:stable]"
                  data-dohc-doc-pane=""
                >
                  <div className="group/topmatter">
                    <PageIdentity
                      body={activeFullText}
                      onChange={noop}
                      filenameStem={filenameStem(activePath)}
                      onEnterBody={noop}
                    />
                    <PropertiesPanel body={activeFullText} onChange={noop} onShowSource={noop} />
                  </div>
                  <DemoMarkdownPreview value={activeBody} knownFiles={knownFiles} />
                </div>
              </EditorGroupFrame>
            </main>
          </div>
          <DemoPhoneBar active={null} onSelect={noop} notices={notices} />
        </div>
      </WorkspaceSessionProvider>,
    );

    const jobHtml = renderToStaticMarkup(
      <div data-demo-ssr="1">
        <DemoJob
          state={demo}
          activeTab={activePath}
          historyOpen={false}
          planner={JOB_PLANNER}
          guests={JOB_GUESTS}
          savedOnlyInTab={false}
          disabled={false}
          onOpenTab={noop}
          onOpenHistory={noop}
          onOpenChannel={noop}
        />
      </div>,
    );

    const tripActionsHtml = renderToStaticMarkup(
      <>
        {TRIP_STOPS.map(({ path, hint, icon }) => (
          <button key={path} type="button" data-demo-ssr="1" data-demo-trip-path={path}>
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
        ))}
      </>,
    );

    const demoPropertiesCss = (demoCss.match(/@property\s[^{]+\{[^}]*\}/g) ?? []).join("\n");

    return {
      shadowHtml,
      jobHtml,
      tripActionsHtml,
      demoCss,
      demoPropertiesCss,
    };
  });
}
