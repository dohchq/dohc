// Pure workbench model: sidebar view (explorer, search, chats, history, or sharing),
// side-panel visibility and width, open editor tabs, and the right-hand About rail. Pure
// like window/windowState.ts so every transition and the persistence round-trip
// are unit-tested without Electron. `dirty` is runtime-only (derived from the
// editor's save state) and never lives here or on disk.

import { basenameOf, dirnameOf, sharedNameFolders } from "../path";
import { parseDatasetPath } from "@dohc/security-contract/dataset";
import { isDirectId } from "@dohc/security-contract/direct-messages";
import { fileDisplayName, type FileDisplayKind } from "@dohc/workspace-contracts/kinds";
import type { WorkspaceUiState } from "../../ipc/bridgeContract";
import type { ObjectKind } from "../ui/KindGlyph";

// What the left sidebar shows: the workspace tree, search, chats, history, or sharing.
export const VIEW_IDS = ["explorer", "search", "chats", "history", "sharing"] as const;
export type ViewId = (typeof VIEW_IDS)[number];

export function isViewId(value: unknown): value is ViewId {
  return typeof value === "string" && (VIEW_IDS as readonly string[]).includes(value);
}

// Reserved for dohc's own tabs. A workspace file path is never spelled this
// way, so a persisted tab carrying it is always one of the kinds below.
const INTERNAL_TAB_SCHEME = "tab://";
const V2_TAB_SCHEME = "dohc://";
// The workspace's own page. Closing the last tab shows the same canvas without a tab.
export const HOME_TAB_PATH = "tab://home";
export const GRAPH_TAB_PATH = "tab://graph";
export const HISTORY_TAB_PATH = "tab://history";
// Every version in the workspace, one tab per workspace.
export const VERSIONS_TAB_PATH = "tab://versions";
export const WHATS_NEW_TAB_PATH = "tab://whats-new";
// Home and each conversation have their own workspace-scoped tab identity.
export const CHATS_TAB_PATH = "tab://chats";
const APP_TAB_PREFIX = "tab://app/";
const VERSION_COMPARE_TAB_PREFIX = "tab://versions/compare/";
// Engine moment diff: history diffs open by moment id, not
// legacy change-set id. The id alone is the tab identity: it
// is contract-bounded, while a percent-encoded valid workspace path can
// exceed the UI-state path bound. The moment record supplies its display path.
const MOMENT_DIFF_TAB_PREFIX = "tab://moment-diff/";
// A collection folder opened as its views. Keyed by
// the folder path, so reopening re-activates instead of duplicating.
const COLLECTION_TAB_PREFIX = "tab://collection/";
const DATA_COLLECTION_TAB_PREFIX = "tab://data-collection/";
// A page whose file does not exist yet: its title has focus and nothing is on
// disk until the person leaves the title. The id tells two new pages apart;
// the folder is where its file will go. It never restores.
const NEW_PAGE_TAB_PREFIX = "tab://new-page/";

export function newPageTabPath(id: string, folder: string): string {
  return `${NEW_PAGE_TAB_PREFIX}${encodeURIComponent(id)}/${encodeURIComponent(folder)}`;
}

export function transactionalCollectionTabPath(datasetPath: string, tableId: string): string {
  return `${DATA_COLLECTION_TAB_PREFIX}${encodeURIComponent(datasetPath)}/${encodeURIComponent(tableId)}`;
}

export function collectionTabPath(collectionPath: string): string {
  return `${COLLECTION_TAB_PREFIX}${encodeURIComponent(collectionPath)}`;
}

export function momentDiffTabPath(momentId: string): string {
  return `${MOMENT_DIFF_TAB_PREFIX}${encodeURIComponent(momentId)}`;
}

export function siteTabPath(siteRoot: string): string {
  return `${APP_TAB_PREFIX}${encodeURIComponent(siteRoot)}`;
}

export type ChatTabTarget =
  | { kind: "home" }
  | { kind: "new" }
  | { kind: "channel" | "dm"; id: string };

export function chatTabPath(target: ChatTabTarget): string {
  if (target.kind === "home") return CHATS_TAB_PATH;
  if (target.kind === "new") return `${CHATS_TAB_PATH}/new`;
  return `${CHATS_TAB_PATH}/${target.kind}/${encodeURIComponent(target.id)}`;
}

// Versions compare page: one tab per compared version, keyed by
// the version id so re-comparing re-activates instead of duplicating.
export function versionCompareTabPath(versionId: string): string {
  return `${VERSION_COMPARE_TAB_PREFIX}${encodeURIComponent(versionId)}`;
}

// A navigation address carries no authority. Malformed recognized ids retain
// their kind so the existing closeable fallback can render; unknown schemes drop.
export type ParsedTab = { path: string } & (
  | { kind: "file" }
  | { kind: "removed" }
  | { kind: "home" }
  | { kind: "graph" }
  | { kind: "history" }
  | { kind: "versions" }
  | { kind: "whatsNew" }
  | { kind: "chat"; target: ChatTabTarget }
  | { kind: "site"; siteRoot: string | null }
  | { kind: "momentDiff"; momentId: string | null }
  | { kind: "versionCompare"; versionId: string | null }
  | { kind: "collection"; collectionPath: string | null }
  | { kind: "transactionalCollection"; datasetPath: string; tableId: string }
  | { kind: "newPage"; id: string; folder: string }
);
const TABLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function decodedTabField(value: string): string | null {
  try {
    return decodeURIComponent(value) || null;
  } catch {
    return null;
  }
}
export function parseTab(path: string): ParsedTab;
export function parseTab(path: string | null): ParsedTab | null;
export function parseTab(path: string | null): ParsedTab | null {
  if (path === null) return null;
  if (!path.startsWith(INTERNAL_TAB_SCHEME)) {
    return { kind: path.startsWith(V2_TAB_SCHEME) ? "removed" : "file", path };
  }
  if (path === HOME_TAB_PATH) return { kind: "home", path };
  if (path === GRAPH_TAB_PATH) return { kind: "graph", path };
  if (path === HISTORY_TAB_PATH) return { kind: "history", path };
  if (path === VERSIONS_TAB_PATH) return { kind: "versions", path };
  if (path === WHATS_NEW_TAB_PATH) return { kind: "whatsNew", path };
  if (path === CHATS_TAB_PATH) return { kind: "chat", path, target: { kind: "home" } };
  if (path === CHATS_TAB_PATH + "/new") return { kind: "chat", path, target: { kind: "new" } };
  if (path.startsWith(CHATS_TAB_PATH + "/")) {
    const parts = path.slice(CHATS_TAB_PATH.length + 1).split("/");
    const id = parts.length === 2 ? decodedTabField(parts[1]!) : null;
    if (id && (parts[0] === "channel" || parts[0] === "dm")) {
      return { kind: "chat", path, target: { kind: parts[0], id } };
    }
  }
  if (path.startsWith(APP_TAB_PREFIX))
    return { kind: "site", path, siteRoot: decodedTabField(path.slice(APP_TAB_PREFIX.length)) };
  if (path.startsWith(MOMENT_DIFF_TAB_PREFIX))
    return {
      kind: "momentDiff",
      path,
      momentId: decodedTabField(path.slice(MOMENT_DIFF_TAB_PREFIX.length)),
    };
  if (path.startsWith(VERSION_COMPARE_TAB_PREFIX))
    return {
      kind: "versionCompare",
      path,
      versionId: decodedTabField(path.slice(VERSION_COMPARE_TAB_PREFIX.length)),
    };
  if (path.startsWith(COLLECTION_TAB_PREFIX))
    return {
      kind: "collection",
      path,
      collectionPath: decodedTabField(path.slice(COLLECTION_TAB_PREFIX.length)),
    };
  if (path.startsWith(DATA_COLLECTION_TAB_PREFIX)) {
    const parts = path.slice(DATA_COLLECTION_TAB_PREFIX.length).split("/");
    if (parts.length === 2 && TABLE_ID.test(parts[1]!)) {
      try {
        return {
          kind: "transactionalCollection",
          path,
          datasetPath: parseDatasetPath(decodeURIComponent(parts[0]!)),
          tableId: parts[1]!,
        };
      } catch {
        /* Removed below. */
      }
    }
  }
  if (path.startsWith(NEW_PAGE_TAB_PREFIX)) {
    const parts = path.slice(NEW_PAGE_TAB_PREFIX.length).split("/");
    const id = parts.length === 2 ? decodedTabField(parts[0]!) : null;
    // The workspace root is the empty folder.
    const folder = parts.length === 2 ? (parts[1] === "" ? "" : decodedTabField(parts[1]!)) : null;
    if (id !== null && folder !== null) return { kind: "newPage", path, id, folder };
  }
  return { kind: "removed", path };
}
export function tabPath(tab: ParsedTab): string {
  switch (tab.kind) {
    case "chat":
      return chatTabPath(tab.target);
    case "site":
      return tab.siteRoot === null ? tab.path : siteTabPath(tab.siteRoot);
    case "momentDiff":
      return tab.momentId === null ? tab.path : momentDiffTabPath(tab.momentId);
    case "versionCompare":
      return tab.versionId === null ? tab.path : versionCompareTabPath(tab.versionId);
    case "collection":
      return tab.collectionPath === null ? tab.path : collectionTabPath(tab.collectionPath);
    case "transactionalCollection":
      return transactionalCollectionTabPath(tab.datasetPath, tab.tableId);
    case "home":
      return HOME_TAB_PATH;
    case "graph":
      return GRAPH_TAB_PATH;
    case "history":
      return HISTORY_TAB_PATH;
    case "versions":
      return VERSIONS_TAB_PATH;
    case "whatsNew":
      return WHATS_NEW_TAB_PATH;
    case "file":
    case "removed":
    case "newPage":
      return tab.path;
  }
}
type TabTitle = (tab: ParsedTab, label?: string) => string;
// The object or file kind a tab shows, for its glyph. Null for a file, whose
// glyph comes from the listing: its kind and page icon.
type TabGlyphRule = (tab: ParsedTab) => ObjectKind | FileDisplayKind | null;
type TabRules = {
  virtual: boolean;
  singleton: boolean;
  title: TabTitle;
  tooltip: TabTitle;
  explorerTitle: TabTitle;
  glyph: TabGlyphRule;
};
// The folder a file tab shows when another tab in its list shows the same name.
export function sameNameTabFolders(paths: readonly string[]): ReadonlyMap<string, string> {
  return sharedNameFolders(
    paths.flatMap((path) =>
      parseTab(path).kind === "file" ? [{ path, name: fileDisplayName(path) }] : [],
    ),
  );
}
const fileTitles = {
  title: (tab: ParsedTab) => fileDisplayName(tab.path),
  tooltip: (tab: ParsedTab) => tab.path,
  explorerTitle: (tab: ParsedTab) => fileDisplayName(tab.path),
};
const chatGlyph: TabGlyphRule = (tab) =>
  tab.kind === "chat" && tab.target.kind === "channel" ? "group" : "chat";
const chatTitle: TabTitle = (tab, label) => {
  if (label !== undefined) return label;
  if (tab.kind !== "chat") return "Chat";
  return tab.target.kind === "home" ? "Chats" : tab.target.kind === "new" ? "New message" : "Chat";
};
const diffTitle: TabTitle = (_tab, label) => {
  const name = label === undefined ? undefined : fileDisplayName(label);
  return name ? `Changes to ${name}` : "History change";
};
const collectionTitle: TabTitle = (tab, label) =>
  label ?? (basenameOf(tabFilePath(tab) ?? "") || "Collection");
const appTitle: TabTitle = (tab, label) =>
  label ?? basenameOf(tab.kind === "site" && tab.siteRoot !== null ? tab.siteRoot : tab.path);
const collectionFolder = (tab: ParsedTab) =>
  tab.kind === "collection" ? (tab.collectionPath ?? "Collection") : "Collection";
export const TAB_KINDS: Record<ParsedTab["kind"], TabRules> = {
  file: {
    virtual: false,
    singleton: false,
    ...fileTitles,
    glyph: () => null,
  },
  removed: {
    virtual: false,
    singleton: false,
    ...fileTitles,
    glyph: () => null,
  },
  home: {
    virtual: true,
    singleton: false,
    title: () => "Home",
    tooltip: () => "Workspace home",
    explorerTitle: () => "Home",
    glyph: () => "home",
  },
  graph: {
    virtual: true,
    singleton: false,
    title: () => "Graph",
    tooltip: () => "Workspace graph",
    explorerTitle: () => "Graph",
    glyph: () => "graph",
  },
  history: {
    virtual: true,
    singleton: false,
    title: () => "History",
    tooltip: () => "Workspace history",
    explorerTitle: () => "History",
    glyph: () => "history",
  },
  versions: {
    virtual: true,
    singleton: false,
    title: () => "Versions",
    tooltip: () => "Every version in this workspace",
    explorerTitle: () => "Versions",
    // The Layers glyph, as the versions menu draws it.
    glyph: () => "compare",
  },
  whatsNew: {
    virtual: true,
    singleton: false,
    title: () => "What's new",
    tooltip: () => "What's new in dohc",
    explorerTitle: () => "What's new",
    glyph: () => "news",
  },
  chat: {
    virtual: true,
    singleton: true,
    title: chatTitle,
    tooltip: chatTitle,
    explorerTitle: chatTitle,
    glyph: chatGlyph,
  },
  site: {
    virtual: true,
    singleton: true,
    title: appTitle,
    tooltip: (tab) => (tab.kind === "site" && tab.siteRoot !== null ? tab.siteRoot : tab.path),
    explorerTitle: appTitle,
    glyph: () => "app",
  },
  momentDiff: {
    virtual: true,
    singleton: false,
    title: diffTitle,
    tooltip: (_tab, label) => (label ? `Changes to ${label}` : "History change"),
    explorerTitle: diffTitle,
    glyph: () => "change",
  },
  versionCompare: {
    virtual: true,
    singleton: false,
    title: () => "Compare with Main",
    tooltip: () => "Compare this version with Main",
    explorerTitle: () => "Compare with Main",
    glyph: () => "compare",
  },
  collection: {
    virtual: true,
    singleton: false,
    title: (tab) => basenameOf(collectionFolder(tab)),
    tooltip: collectionFolder,
    explorerTitle: (tab) => basenameOf(collectionFolder(tab)),
    glyph: () => "collection",
  },
  transactionalCollection: {
    virtual: true,
    singleton: false,
    title: collectionTitle,
    tooltip: (tab, label) => (label ? `Collection: ${label}` : (tabFilePath(tab) ?? "Collection")),
    explorerTitle: collectionTitle,
    glyph: () => "collection",
  },
  newPage: {
    virtual: true,
    singleton: false,
    title: (_tab, label) => label || "Untitled",
    tooltip: () => "New page",
    explorerTitle: (_tab, label) => label || "Untitled",
    glyph: () => "markdown",
  },
};
// The workspace file or folder a tab shows, if any.
export function tabFilePath(tab: ParsedTab): string | null {
  if (tab.kind === "file") return tab.path;
  if (tab.kind === "collection") return tab.collectionPath;
  if (tab.kind === "transactionalCollection") return dirnameOf(tab.datasetPath) || null;
  return tab.kind === "site" ? tab.siteRoot : null;
}

export function singletonTabIdentity(tab: ParsedTab | null): string | null {
  if (tab === null || !TAB_KINDS[tab.kind].singleton) return null;
  if (tab.kind === "site" && tab.siteRoot === null) return null;
  return tabPath(tab);
}

export interface WorkbenchTab {
  path: string;
}

export interface EditorGroup {
  id: string;
  tabs: WorkbenchTab[];
  activeTab: string | null;
  // Normalized flex weight. All group sizes are positive and sum to one.
  size: number;
  // Tabs this group showed before, most recent first, so closing a tab returns
  // to the one the person came from. Not saved.
  previous?: string[];
}

export interface WorkbenchState {
  activeView: ViewId;
  sidebarVisible: boolean;
  sidebarWidth: number;
  // Editor groups appear in horizontal visual order. A path can be open once
  // in each group, while each group owns its own active tab.
  editorGroups: EditorGroup[];
  activeEditorGroup: string;
  // The right-hand About rail (VS Code's secondary sidebar: toggleable,
  // resizable, hidden by default). Independent of the left panel entirely.
  aboutVisible: boolean;
  aboutWidth: number;
  // Explorer state, persisted with the rest: which folders are
  // expanded and which paths are pinned to the favorites section.
  expandedFolders: string[];
  pinned: string[];
  // Recently opened files, most recent first, capped — boosts
  // quick-open ranking. Persisted with the rest of the ui-state.
  recentFiles: string[];
  // Which view each collection tab shows, keyed by the collection's folder
  // path. Per-user local state: closing the tab or
  // restarting the app must not reset the open view.
  collectionViews: Record<string, string>;
  // The record each Collection tab shows open in its panel, keyed by the
  // tab's path. The value names the record as its Collection page does: a
  // Data record's key. A tab with no entry shows no panel. Closing the tab
  // drops its entry.
  openRecords: Record<string, string>;
  recordPanelWidth: number;
  // The other person's name for each open direct message tab, by conversation
  // id, with the account it was read as (the cloud session key). A tab
  // restored while the server is away shows it, to that account only. Only
  // the name is kept, and only while the tab is open.
  directNames: Record<string, DirectTabName>;
}

export interface DirectTabName {
  account: string;
  name: string;
}

type EditorTransitionActivation = "target" | "preserve";

export const SIDEBAR_MIN_WIDTH = 160;
export const SIDEBAR_MAX_WIDTH = 2400;
export const SIDEBAR_DEFAULT_WIDTH = 248;
export const ABOUT_MIN_WIDTH = 240;
export const ABOUT_MAX_WIDTH = 2400;
export const ABOUT_DEFAULT_WIDTH = 320;
// The record panel beside a Collection's table. The page that shows it also
// keeps room for the table, so the widest panel is narrower in a small window.
export const RECORD_PANEL_MIN_WIDTH = 320;
export const RECORD_PANEL_MAX_WIDTH = 960;
export const RECORD_PANEL_DEFAULT_WIDTH = 380;
// Bounds the persisted payload (and the tab strip) — not a UX target.
export const MAX_OPEN_TABS = 100;
// The global tab cap bounds non-empty groups. The model can retain one extra
// empty destination while a tab is moved or a split is created.
export const MAX_EDITOR_GROUPS = MAX_OPEN_TABS + 1;
export const MAX_EDITOR_GROUP_ID_CHARS = 128;
export const DEFAULT_EDITOR_GROUP_ID = "primary";
// Bounds the persisted explorer state the same way (oldest entries give way).
export const MAX_EXPANDED_FOLDERS = 500;
export const MAX_PINNED_PATHS = 100;
// Recent-files list for quick-open ranking.
export const MAX_RECENT_FILES = 20;
// Bounds the persisted collection-view map (pinned precedent: a payload
// bound, not a UX target — at the bound the oldest entry gives way).
export const MAX_COLLECTION_VIEWS = 100;
// Bounds a stored record reference, as a path is bounded.
export const MAX_OPEN_RECORD_CHARS = 4096;
// A direct tab's saved name: one per open tab, so the tab cap bounds the map.
export const MAX_DIRECT_NAMES = MAX_OPEN_TABS;
export const MAX_DIRECT_NAME_CHARS = 200;
export const MAX_DIRECT_ACCOUNT_CHARS = 4096;

export function defaultWorkbenchState(): WorkbenchState {
  return {
    activeView: "explorer",
    sidebarVisible: true,
    sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
    editorGroups: [{ id: DEFAULT_EDITOR_GROUP_ID, tabs: [], activeTab: null, size: 1 }],
    activeEditorGroup: DEFAULT_EDITOR_GROUP_ID,
    aboutVisible: false,
    aboutWidth: ABOUT_DEFAULT_WIDTH,
    expandedFolders: [],
    pinned: [],
    recentFiles: [],
    collectionViews: {},
    openRecords: {},
    recordPanelWidth: RECORD_PANEL_DEFAULT_WIDTH,
    directNames: {},
  };
}

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

export function clampAboutWidth(width: number): number {
  if (!Number.isFinite(width)) return ABOUT_DEFAULT_WIDTH;
  return Math.min(ABOUT_MAX_WIDTH, Math.max(ABOUT_MIN_WIDTH, Math.round(width)));
}

export function clampRecordPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return RECORD_PANEL_DEFAULT_WIDTH;
  return Math.min(RECORD_PANEL_MAX_WIDTH, Math.max(RECORD_PANEL_MIN_WIDTH, Math.round(width)));
}

export function activeGroup(state: WorkbenchState): EditorGroup {
  return (
    state.editorGroups.find((group) => group.id === state.activeEditorGroup) ??
    state.editorGroups[0]
  );
}

export function activeTabPath(state: WorkbenchState): string | null {
  return activeGroup(state).activeTab;
}

export function allTabs(state: WorkbenchState): WorkbenchTab[] {
  return state.editorGroups.flatMap((group) => group.tabs);
}

function findTabInGroup(state: WorkbenchState, groupId: string, path: string): WorkbenchTab | null {
  return (
    state.editorGroups
      .find((group) => group.id === groupId)
      ?.tabs.find((tab) => tab.path === path) ?? null
  );
}

function replaceGroup(
  state: WorkbenchState,
  groupId: string,
  replace: (group: EditorGroup) => EditorGroup,
): WorkbenchState {
  const index = state.editorGroups.findIndex((group) => group.id === groupId);
  if (index === -1) return state;
  const group = state.editorGroups[index];
  const next = replace(group);
  if (next === group) return state;
  const editorGroups = [...state.editorGroups];
  editorGroups[index] = withPrevious(group, next);
  return { ...state, editorGroups };
}

function withPrevious(before: EditorGroup, after: EditorGroup): EditorGroup {
  if (before.activeTab === null || before.activeTab === after.activeTab) return after;
  const open = new Set(after.tabs.map((tab) => tab.path));
  const previous = new Set([before.activeTab, ...(before.previous ?? [])]);
  const kept = (path: string) => path !== after.activeTab && open.has(path);
  return { ...after, previous: [...previous].filter(kept) };
}

function detachTabFromGroup(
  group: EditorGroup,
  path: string,
): { group: EditorGroup; tab: WorkbenchTab } | null {
  const index = group.tabs.findIndex((tab) => tab.path === path);
  if (index === -1) return null;
  const tab = group.tabs[index];
  const tabs = group.tabs.filter((candidate) => candidate !== tab);
  const back = group.previous?.find((previous) => tabs.some((open) => open.path === previous));
  const activeTab =
    group.activeTab === path
      ? (back ?? (tabs[index] ?? tabs[index - 1])?.path ?? null)
      : group.activeTab;
  return { group: { ...group, tabs, activeTab }, tab };
}

function normalizeEditorGroupSizes(groups: EditorGroup[]): EditorGroup[] {
  const weights = groups.map((group) =>
    Number.isFinite(group.size) && group.size > 0 ? group.size : 1,
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return groups.map((group, index) => {
    const size = weights[index] / total;
    return group.size === size ? group : { ...group, size };
  });
}

// Make room for one tab instance without unmounting any active editor. Tab
// identity matters here: the same path can be active in several groups.
function evictFirstInactiveTab(state: WorkbenchState): WorkbenchState | null {
  for (const group of state.editorGroups) {
    const evicted = group.tabs.find((tab) => tab.path !== group.activeTab);
    if (!evicted) continue;
    return replaceGroup(state, group.id, (current) => ({
      ...current,
      tabs: current.tabs.filter((tab) => tab !== evicted),
    }));
  }
  return null;
}

// Closes saved tabs, first group first, until `count` more fit under the cap:
// inactive tabs, then a second copy of a file open in two groups, then the
// tab a group shows. A path in `keep` stays open in one group.
function makeRoomForTabs(
  state: WorkbenchState,
  count: number,
  keep: ReadonlySet<string>,
): WorkbenchState {
  let excess = allTabs(state).length + count - MAX_OPEN_TABS;
  if (excess <= 0) return state;
  const copies = new Map<string, number>();
  for (const tab of allTabs(state)) copies.set(tab.path, (copies.get(tab.path) ?? 0) + 1);
  const closable: ((group: EditorGroup, path: string) => boolean)[] = [
    (group, path) => path !== group.activeTab && !keep.has(path),
    (group, path) => path !== group.activeTab && copies.get(path)! > 1,
    (_group, path) => copies.get(path)! > 1 || !keep.has(path),
  ];
  let next = state;
  for (const canClose of closable) {
    for (const { id } of state.editorGroups) {
      const group = () => next.editorGroups.find((candidate) => candidate.id === id)!;
      for (const { path } of group().tabs) {
        if (excess === 0) return next;
        if (!canClose(group(), path)) continue;
        next = closeTab(next, id, path);
        copies.set(path, copies.get(path)! - 1);
        excess -= 1;
      }
    }
  }
  return next;
}

// The saved layout with every tab open in `shown` beside it, the one in view
// still in view. A file open in both keeps its saved place. An app open in
// `shown` stays in its group, where the person put it. Past the tab limit,
// saved tabs close to make room, so no tab in `shown` closes.
export function mergeSavedTabs(saved: WorkbenchState, shown: WorkbenchState): WorkbenchState {
  const holder = (state: WorkbenchState, path: string) =>
    state.editorGroups.find((group) => group.tabs.some((tab) => tab.path === path))?.id;
  const shownPaths = new Set(allTabs(shown).map((tab) => tab.path));
  const appGroups = new Map<string, string>();
  for (const group of shown.editorGroups) {
    if (!saved.editorGroups.some((candidate) => candidate.id === group.id)) continue;
    for (const { path } of group.tabs)
      if (parseTab(path).kind === "site") appGroups.set(path, group.id);
  }
  let next = saved;
  for (const [path, groupId] of appGroups) {
    const savedGroup = holder(next, path);
    if (savedGroup !== undefined && savedGroup !== groupId) next = closeTab(next, savedGroup, path);
  }
  const adding = [...shownPaths].filter((path) => !holder(next, path)).length;
  next = makeRoomForTabs(next, adding, shownPaths);
  for (const path of shownPaths) {
    if (holder(next, path)) continue;
    const groupId = appGroups.get(path);
    // An app joins its group without taking its place or the focus. Room was made above.
    next =
      groupId === undefined
        ? openTab(next, path)
        : replaceGroup(next, groupId, (group) => ({
            ...group,
            tabs: [...group.tabs, { path }],
            activeTab: group.activeTab ?? path,
          }));
  }
  const active = activeTabPath(shown);
  return active === null ? next : openTab(next, active, holder(next, active));
}

export function focusEditorGroup(state: WorkbenchState, groupId: string): WorkbenchState {
  if (
    state.activeEditorGroup === groupId ||
    !state.editorGroups.some((group) => group.id === groupId)
  ) {
    return state;
  }
  return { ...state, activeEditorGroup: groupId };
}

// Open a tab whose second copy shows nothing new, such as Versions. A copy open
// in any group takes focus, and only a missing one opens in the requested
// group. A split still makes a copy, because the person asked for one.
export function openTabOnce(
  state: WorkbenchState,
  path: string,
  targetGroupId: string = state.activeEditorGroup,
): WorkbenchState {
  const holds = (group: EditorGroup) => group.tabs.some((tab) => tab.path === path);
  if (state.editorGroups.some((group) => group.id === targetGroupId && holds(group))) {
    return openTab(state, path, targetGroupId);
  }
  const open = state.editorGroups.find(holds);
  return open ? activateTab(state, open.id, path) : openTab(state, path, targetGroupId);
}

export function openTabInBackground(
  state: WorkbenchState,
  path: string,
  targetGroupId: string = state.activeEditorGroup,
  index?: number,
): WorkbenchState {
  const next = openTab(state, path, targetGroupId, index);
  if (next === state) return state;
  return {
    ...next,
    activeEditorGroup: state.activeEditorGroup,
    editorGroups: next.editorGroups.map((group) => {
      const before = state.editorGroups.find((candidate) => candidate.id === group.id)?.activeTab;
      return before && group.tabs.some((tab) => tab.path === before)
        ? { ...group, activeTab: before }
        : group;
    }),
  };
}

export function openTabToRight(
  state: WorkbenchState,
  sourceGroupId: string,
  path: string,
  newGroupId: string,
): WorkbenchState {
  const index = state.editorGroups.findIndex((group) => group.id === sourceGroupId);
  const parsed = parseTab(path);
  const singleton = TAB_KINDS[parsed.kind].singleton;
  if (index === -1 || (singleton && singletonTabIdentity(parsed) !== path)) return state;
  const right = state.editorGroups[index + 1];
  if (right?.activeTab === path) return state;
  const existing = right?.tabs.some((tab) => tab.path === path);
  // A chat is open once in the workbench, so it moves here from the group that held it.
  const holder =
    singleton && !existing
      ? state.editorGroups.find((group) => group.tabs.some((tab) => tab.path === path))
      : undefined;
  if (!existing && !holder && allTabs(state).length >= MAX_OPEN_TABS) return state;
  if (
    !right &&
    (state.editorGroups.length >= MAX_EDITOR_GROUPS ||
      !newGroupId ||
      newGroupId.length > MAX_EDITOR_GROUP_ID_CHARS ||
      state.editorGroups.some((group) => group.id === newGroupId))
  )
    return state;
  const moved = holder
    ? replaceGroup(state, holder.id, (group) => detachTabFromGroup(group, path)!.group)
    : state;
  if (right) {
    return replaceGroup(moved, right.id, (group) => ({
      ...group,
      tabs: existing ? group.tabs : [...group.tabs, { path }],
      activeTab: path,
    }));
  }
  const source = moved.editorGroups[index]!;
  const size = source.size / 2;
  return {
    ...moved,
    editorGroups: moved.editorGroups.toSpliced(
      index,
      1,
      { ...source, size },
      { id: newGroupId, tabs: [{ path }], activeTab: path, size },
    ),
  };
}

/**
 * Opens `path` in the group right of `sourceGroupId` (the focused group by
 * default) and focuses it there, so the source keeps showing its own tab.
 * With no group to the right, `newGroupId` splits the source. A site or chat
 * is open once in the workbench, so it moves there from the group that held it.
 */
export function openTabBeside(
  state: WorkbenchState,
  path: string,
  newGroupId: string,
  sourceGroupId: string = state.activeEditorGroup,
  focus: "target" | "preserve" = "target",
): WorkbenchState {
  const parsed = parseTab(path);
  const singletonPath = singletonTabIdentity(parsed);
  if (TAB_KINDS[parsed.kind].singleton && singletonPath === null) return state;
  const openedPath = singletonPath ?? path;
  const index = state.editorGroups.findIndex((group) => group.id === sourceGroupId);
  if (index === -1) return state;
  let next = state;
  let targetId = state.editorGroups[index + 1]?.id;
  if (targetId === undefined) {
    if (
      state.editorGroups.length >= MAX_EDITOR_GROUPS ||
      newGroupId.length === 0 ||
      newGroupId.length > MAX_EDITOR_GROUP_ID_CHARS ||
      state.editorGroups.some((group) => group.id === newGroupId)
    )
      return state;
    const source = state.editorGroups[index]!;
    const size = source.size / 2;
    next = {
      ...state,
      editorGroups: state.editorGroups.toSpliced(
        index,
        1,
        { ...source, size },
        { id: newGroupId, tabs: [], activeTab: null, size },
      ),
    };
    targetId = newGroupId;
  }
  if (singletonPath !== null) {
    const holder = next.editorGroups.find(
      (group) =>
        group.id !== targetId &&
        group.tabs.some((tab) => singletonTabIdentity(parseTab(tab.path)) === singletonPath),
    );
    const held = holder?.tabs.find(
      (tab) => singletonTabIdentity(parseTab(tab.path)) === singletonPath,
    );
    if (holder && held) {
      next = replaceGroup(
        next,
        holder.id,
        (group) => detachTabFromGroup(group, held.path)?.group ?? group,
      );
    }
  }
  if (!findTabInGroup(next, targetId, openedPath)) {
    if (allTabs(next).length >= MAX_OPEN_TABS) {
      const evicted = evictFirstInactiveTab(next);
      if (!evicted) return state;
      next = evicted;
    }
    next = replaceGroup(next, targetId, (group) => ({
      ...group,
      tabs: [...group.tabs, { path: openedPath }],
    }));
  }
  if (focus === "preserve") {
    return replaceGroup(next, targetId, (group) =>
      group.activeTab !== null ? group : { ...group, activeTab: openedPath },
    );
  }
  next = replaceGroup(next, targetId, (group) =>
    group.activeTab === openedPath ? group : { ...group, activeTab: openedPath },
  );
  return next.activeEditorGroup === targetId ? next : { ...next, activeEditorGroup: targetId };
}

// Open or reactivate a tab in the requested group, or in the focused group.
// A path is unique within a group and can be open in several groups.
export function openTab(
  state: WorkbenchState,
  path: string,
  targetGroupId: string = state.activeEditorGroup,
  index?: number,
): WorkbenchState {
  const parsed = parseTab(path);
  const singletonPath = singletonTabIdentity(parsed);
  if (TAB_KINDS[parsed.kind].singleton && singletonPath === null) return state;
  const openedPath = singletonPath ?? path;
  if (singletonPath !== null) {
    const existingGroup = state.editorGroups.find((group) =>
      group.tabs.some((tab) => singletonTabIdentity(parseTab(tab.path)) === singletonPath),
    );
    const existingTab = existingGroup?.tabs.find(
      (tab) => singletonTabIdentity(parseTab(tab.path)) === singletonPath,
    );
    if (existingGroup && existingTab) {
      return activateTab(state, existingGroup.id, existingTab.path);
    }
  }
  const target = state.editorGroups.find((group) => group.id === targetGroupId)
    ? targetGroupId
    : state.activeEditorGroup;
  if (findTabInGroup(state, target, openedPath)) {
    return activateTab(state, target, openedPath);
  }

  let next = state;
  if (allTabs(state).length >= MAX_OPEN_TABS) {
    // Every tab can be active only when every group owns one. The cap still
    // wins, but no mounted editor is evicted.
    const evicted = evictFirstInactiveTab(state);
    if (!evicted) return state;
    next = evicted;
  }
  next = replaceGroup(next, target, (group) => ({
    ...group,
    tabs: group.tabs.toSpliced(index ?? group.tabs.length, 0, { path: openedPath }),
    activeTab: openedPath,
  }));
  return next.activeEditorGroup === target ? next : { ...next, activeEditorGroup: target };
}

export interface ClosedTabs {
  groups: string[];
  widgetSize?: number;
  tabs: { groupId: string; path: string; index: number; shown: boolean; record?: string }[];
}

const NOT_REOPENED: ReadonlySet<ParsedTab["kind"]> = new Set(["newPage", "removed", "momentDiff"]);

export function recordClosedTabs(
  state: WorkbenchState,
  requested: ReadonlyMap<WorkbenchTab, string>,
  written: ReadonlyMap<WorkbenchTab, string>,
): ClosedTabs | null {
  const tabs = state.editorGroups.flatMap((group) =>
    group.tabs.flatMap((tab, index) => {
      const path = written.get(tab) ?? tab.path;
      if (requested.get(tab) !== group.id || NOT_REOPENED.has(parseTab(path).kind)) return [];
      const shown = group.id === state.activeEditorGroup && tab.path === group.activeTab;
      const record = state.openRecords[tab.path];
      return [{ groupId: group.id, path, index, shown, ...(record ? { record } : {}) }];
    }),
  );
  if (tabs.length === 1) tabs[0].shown = true;
  if (!tabs.length) return null;
  const widget = state.editorGroups.find(
    (group) =>
      state.editorGroups.length > 1 &&
      group.tabs.length === tabs.length &&
      tabs.every((tab) => tab.groupId === group.id),
  );
  if (widget) {
    for (const tab of tabs) tab.shown = tab.path === widget.activeTab;
  }
  return { groups: state.editorGroups.map((group) => group.id), tabs, widgetSize: widget?.size };
}

export function reopenClosedTabs(state: WorkbenchState, closed: ClosedTabs) {
  // Restore the slot without rewinding the current order or relative widths.
  const size = closed.widgetSize;
  const id = closed.tabs[0]?.groupId;
  if (
    size &&
    id &&
    state.editorGroups.length < MAX_EDITOR_GROUPS &&
    !state.editorGroups.some((group) => group.id === id) &&
    !allTabs(state).some((open) => closed.tabs.some((tab) => tab.path === open.path))
  ) {
    const editorGroups = state.editorGroups.map((group) => ({
      ...group,
      size: group.size * (1 - size),
    }));
    editorGroups.splice(closed.groups.indexOf(id), 0, { id, size, activeTab: null, tabs: [] });
    state = { ...state, editorGroups };
  }
  const fallback = state.activeEditorGroup;
  const fallbackAt = closed.groups.indexOf(fallback);
  let next = state;
  let front = 0;
  let shown: { groupId: string; path: string } | null = null;
  for (const tab of closed.tabs) {
    const kept = state.editorGroups.some((group) => group.id === tab.groupId);
    const left = !kept && closed.groups.indexOf(tab.groupId) < fallbackAt;
    const at = kept ? tab.index + (tab.groupId === fallback ? front : 0) : left ? front : undefined;
    const target = kept ? tab.groupId : fallback;
    const opened = openTabInBackground(next, tab.path, target, at);
    const tabs = allTabs(opened);
    const lost = allTabs(next).some((open) => !tabs.includes(open));
    if (lost || !tabs.some((open) => open.path === tab.path)) return null;
    if (left && tabs.length > allTabs(next).length) front += 1;
    if (tab.shown)
      shown = { groupId: openTab(next, tab.path, target, at).activeEditorGroup, path: tab.path };
    next =
      tab.record && !Object.hasOwn(opened.openRecords, tab.path)
        ? setCollectionOpenRecord(opened, tab.path, tab.record)
        : opened;
  }
  return { state: next, shown };
}

export function remapClosedTabs(stack: ClosedTabs[], project: (path: string) => string | null) {
  return stack.flatMap((closed) => {
    const tabs = closed.tabs.flatMap((tab) => {
      const path = projectTab(tab.path, project);
      return path === null ? [] : [{ ...tab, path }];
    });
    return tabs.length === 0 ? [] : [{ ...closed, tabs }];
  });
}

// History opens one diff tab per group and points it at each change the
// person opens, so walking back through changes does not fill the tab strip.
// A change already open in the group is activated where it is.
export function openMomentDiff(
  state: WorkbenchState,
  momentId: string,
  targetGroupId: string = state.activeEditorGroup,
): WorkbenchState {
  const path = momentDiffTabPath(momentId);
  const group = state.editorGroups.find((candidate) => candidate.id === targetGroupId);
  if (!group || group.tabs.some((tab) => tab.path === path))
    return openTab(state, path, targetGroupId);
  const reused = [group.activeTab, ...group.tabs.map((tab) => tab.path)].find(
    (tabPath) => tabPath !== null && parseTab(tabPath).kind === "momentDiff",
  );
  if (!reused) return openTab(state, path, targetGroupId);
  return focusEditorGroup(
    replaceGroup(state, group.id, (current) => ({
      ...current,
      tabs: current.tabs.map((tab) => (tab.path === reused ? { path } : tab)),
      activeTab: path,
    })),
    group.id,
  );
}

// A new page's tab becomes its file's tab where it stands, active if it was.
// A group that already shows the file keeps that tab instead.
export function replaceTab(state: WorkbenchState, from: string, to: string): WorkbenchState {
  let changed = false;
  const editorGroups = state.editorGroups.map((group) => {
    if (!group.tabs.some((tab) => tab.path === from)) return group;
    changed = true;
    const shown = group.tabs.some((tab) => tab.path === to);
    return {
      ...group,
      tabs: shown
        ? group.tabs.filter((tab) => tab.path !== from)
        : group.tabs.map((tab) => (tab.path === from ? { path: to } : tab)),
      activeTab: group.activeTab === from ? to : group.activeTab,
    };
  });
  return changed ? dropClosedTabRecords({ ...state, editorGroups }) : state;
}

export function activateTab(state: WorkbenchState, groupId: string, path: string): WorkbenchState {
  const group = state.editorGroups.find((candidate) => candidate.id === groupId);
  if (!group?.tabs.some((tab) => tab.path === path)) return state;
  if (group.activeTab === path && state.activeEditorGroup === groupId) return state;
  const next =
    group.activeTab === path
      ? state
      : replaceGroup(state, groupId, (current) => ({ ...current, activeTab: path }));
  return next.activeEditorGroup === groupId ? next : { ...next, activeEditorGroup: groupId };
}

export function adjacentTabPath(group: EditorGroup, step: 1 | -1): string | null {
  const { tabs } = group;
  const index = tabs.findIndex((tab) => tab.path === group.activeTab);
  // With no active tab, next is the first tab and previous the last.
  const from = index === -1 && step === -1 ? 0 : index;
  return tabs[(from + step + tabs.length) % tabs.length]?.path ?? null;
}

// Close a tab. When the group's active tab closes, the tab the group showed
// before it takes over, else the tab that enters its slot, else the new last tab.
export function closeTab(state: WorkbenchState, groupId: string, path: string): WorkbenchState {
  return dropClosedTabRecords(
    replaceGroup(state, groupId, (group) => detachTabFromGroup(group, path)?.group ?? group),
  );
}

function dropClosedTabRecords(state: WorkbenchState): WorkbenchState {
  const closed = Object.keys(state.openRecords).filter(
    (path) => !state.editorGroups.some((group) => group.tabs.some((tab) => tab.path === path)),
  );
  if (closed.length === 0) return keepOpenDirectNames(state);
  const openRecords = { ...state.openRecords };
  for (const path of closed) delete openRecords[path];
  return keepOpenDirectNames({ ...state, openRecords });
}

export function moveTab(
  state: WorkbenchState,
  groupId: string,
  from: number,
  to: number,
): WorkbenchState {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return state;
  return replaceGroup(state, groupId, (group) => {
    if (from < 0 || from >= group.tabs.length) return group;
    const bounded = Math.min(Math.max(to, 0), group.tabs.length - 1);
    if (bounded === from) return group;
    const tabs = [...group.tabs];
    const [moved] = tabs.splice(from, 1);
    tabs.splice(bounded, 0, moved);
    return { ...group, tabs };
  });
}

// Move one tab instance between existing groups. A destination that already
// has the same path keeps its own instance and the source copy closes.
export function moveTabToGroup(
  state: WorkbenchState,
  sourceGroupId: string,
  targetGroupId: string,
  path: string,
  toIndex: number,
  activation: EditorTransitionActivation = "target",
): WorkbenchState {
  if (!Number.isInteger(toIndex)) return state;
  const source = state.editorGroups.find((group) => group.id === sourceGroupId);
  const target = state.editorGroups.find((group) => group.id === targetGroupId);
  if (!source || !target || source === target) return state;

  const detached = detachTabFromGroup(source, path);
  if (!detached) return state;
  const existingTarget = target.tabs.find((candidate) => candidate.path === path);
  const targetTabs = [...target.tabs];
  if (!existingTarget) {
    const bounded = Math.min(Math.max(toIndex, 0), targetTabs.length);
    targetTabs.splice(bounded, 0, detached.tab);
  }
  const editorGroups = state.editorGroups.map((group) => {
    if (group.id === sourceGroupId) {
      return detached.group;
    }
    if (group.id === targetGroupId) {
      return withPrevious(group, {
        ...group,
        tabs: targetTabs,
        activeTab: activation === "target" || group.activeTab === null ? path : group.activeTab,
      });
    }
    return group;
  });
  return {
    ...state,
    editorGroups,
    activeEditorGroup: activation === "target" ? targetGroupId : state.activeEditorGroup,
  };
}

export function moveTabToNewGroup(
  state: WorkbenchState,
  sourceGroupId: string,
  path: string,
  newGroupId: string,
  activation: EditorTransitionActivation = "target",
): WorkbenchState {
  if (
    newGroupId.length === 0 ||
    newGroupId.length > MAX_EDITOR_GROUP_ID_CHARS ||
    state.editorGroups.some((group) => group.id === newGroupId)
  ) {
    return state;
  }
  // A single-tab split leaves one useful empty drop target. Before another
  // split, remove older empty placeholders so healthy use never grows toward
  // an arbitrary group-count rejection. The 256 KiB UI-state file bound is
  // the actual persisted-payload limit.
  const baseGroups = normalizeEditorGroupSizes(
    state.editorGroups.filter(
      (group) =>
        group.id === sourceGroupId ||
        group.tabs.length > 0 ||
        (activation === "preserve" && group.id === state.activeEditorGroup),
    ),
  );
  const sourceIndex = baseGroups.findIndex((group) => group.id === sourceGroupId);
  if (sourceIndex === -1) return state;
  const source = baseGroups[sourceIndex];
  const detached = detachTabFromGroup(source, path);
  if (!detached) return state;
  if (baseGroups.length >= MAX_EDITOR_GROUPS) {
    // At the cap, the only valid extra group is the focused empty placeholder
    // retained above. Moving the sole tab out of its source can replace that
    // source in place, so the requested group is created without discarding
    // the user's newer empty-group focus or exceeding the persisted contract.
    if (baseGroups.length !== MAX_EDITOR_GROUPS || detached.group.tabs.length > 0) {
      return state;
    }
    const editorGroups = [...baseGroups];
    editorGroups[sourceIndex] = {
      id: newGroupId,
      tabs: [detached.tab],
      activeTab: path,
      size: source.size,
    };
    return {
      ...state,
      editorGroups,
      activeEditorGroup: activation === "target" ? newGroupId : state.activeEditorGroup,
    };
  }
  const splitSize = source.size / 2;
  const editorGroups = [...baseGroups];
  editorGroups.splice(
    sourceIndex,
    1,
    { ...detached.group, size: splitSize },
    { id: newGroupId, tabs: [detached.tab], activeTab: path, size: splitSize },
  );
  return {
    ...state,
    editorGroups,
    activeEditorGroup: activation === "target" ? newGroupId : state.activeEditorGroup,
  };
}

export function createEditorGroupRight(
  state: WorkbenchState,
  sourceGroupId: string,
  newGroupId: string,
  activation: EditorTransitionActivation = "target",
): WorkbenchState {
  if (
    newGroupId.length === 0 ||
    newGroupId.length > MAX_EDITOR_GROUP_ID_CHARS ||
    state.editorGroups.some((group) => group.id === newGroupId)
  ) {
    return state;
  }
  const requestedTab = state.editorGroups.find((group) => group.id === sourceGroupId)?.activeTab;
  if (requestedTab && TAB_KINDS[parseTab(requestedTab).kind].singleton)
    return moveTabToNewGroup(state, sourceGroupId, requestedTab, newGroupId, activation);
  let base: WorkbenchState = {
    ...state,
    editorGroups: normalizeEditorGroupSizes(
      state.editorGroups.filter(
        (group) =>
          group.id === sourceGroupId ||
          group.tabs.length > 0 ||
          (activation === "preserve" && group.id === state.activeEditorGroup),
      ),
    ),
  };
  if (allTabs(base).length >= MAX_OPEN_TABS) {
    const evicted = evictFirstInactiveTab(base);
    if (!evicted) return state;
    base = evicted;
  }
  const sourceIndex = base.editorGroups.findIndex((group) => group.id === sourceGroupId);
  const source = base.editorGroups[sourceIndex];
  const activeTab = source?.tabs.find((tab) => tab.path === source.activeTab);
  // An empty focused group is already the destination for the next open.
  if (!source || !activeTab) return state;
  const splitSize = source.size / 2;
  const editorGroups = [...base.editorGroups];
  editorGroups.splice(
    sourceIndex,
    1,
    { ...source, size: splitSize },
    {
      id: newGroupId,
      tabs: [{ path: activeTab.path }],
      activeTab: activeTab.path,
      size: splitSize,
    },
  );
  return {
    ...state,
    editorGroups,
    activeEditorGroup: activation === "target" ? newGroupId : state.activeEditorGroup,
  };
}

// Resize an adjacent pair. `leftSize` is the left group's normalized size;
// the right group receives the pair's remaining size.
export function clampEditorGroupPairLeftSize(pairSize: number, leftSize: number): number {
  return Math.min(Math.max(leftSize, pairSize * 0.05), pairSize * 0.95);
}

// A widget moves with its tabs, selected record and width. Keep the objects
// so editor registrations and pending saves still point at the same views.
export function reorderEditorGroup(state: WorkbenchState, id: string, to: number): WorkbenchState {
  const from = state.editorGroups.findIndex((group) => group.id === id);
  if (from < 0 || from === to || !state.editorGroups[to]) return state;
  const editorGroups = state.editorGroups.toSpliced(from, 1);
  editorGroups.splice(to, 0, state.editorGroups[from]);
  return { ...state, editorGroups, activeEditorGroup: id };
}

export function resizeEditorGroups(
  state: WorkbenchState,
  leftGroupId: string,
  rightGroupId: string,
  leftSize: number,
): WorkbenchState {
  const leftIndex = state.editorGroups.findIndex((group) => group.id === leftGroupId);
  if (leftIndex === -1 || state.editorGroups[leftIndex + 1]?.id !== rightGroupId) {
    return state;
  }
  const pairSize = state.editorGroups[leftIndex].size + state.editorGroups[leftIndex + 1].size;
  if (!Number.isFinite(leftSize)) return state;
  const boundedLeftSize = clampEditorGroupPairLeftSize(pairSize, leftSize);
  const editorGroups = [...state.editorGroups];
  editorGroups[leftIndex] = { ...editorGroups[leftIndex], size: boundedLeftSize };
  editorGroups[leftIndex + 1] = {
    ...editorGroups[leftIndex + 1],
    size: pairSize - boundedLeftSize,
  };
  return { ...state, editorGroups };
}

export function closeEditorGroup(state: WorkbenchState, groupId: string): WorkbenchState {
  if (state.editorGroups.length === 1) return state;
  const index = state.editorGroups.findIndex((group) => group.id === groupId);
  if (index === -1) return state;
  const editorGroups = normalizeEditorGroupSizes(
    state.editorGroups.filter((group) => group.id !== groupId),
  );
  const activeEditorGroup =
    state.activeEditorGroup === groupId
      ? (editorGroups[index] ?? editorGroups[index - 1]).id
      : state.activeEditorGroup;
  return dropClosedTabRecords({ ...state, editorGroups, activeEditorGroup });
}

// Selecting the already-active view toggles the panel (the old explicit
// collapse button); any other view switches and reveals the panel.
export function setView(state: WorkbenchState, view: ViewId): WorkbenchState {
  if (view === state.activeView) {
    return { ...state, sidebarVisible: !state.sidebarVisible };
  }
  return { ...state, activeView: view, sidebarVisible: true };
}

// A command that names a view shows it and never hides it; only the rail's
// own button toggles.
export function showView(state: WorkbenchState, view: ViewId): WorkbenchState {
  return state.activeView === view && state.sidebarVisible
    ? state
    : { ...state, activeView: view, sidebarVisible: true };
}

export function toggleSidebar(state: WorkbenchState): WorkbenchState {
  return { ...state, sidebarVisible: !state.sidebarVisible };
}

export const MIN_EDITOR_AREA_WIDTH = 380;

export function bothSidebarsFit(
  workbenchWidth: number,
  sidebarWidth: number,
  aboutWidth: number,
): boolean {
  return workbenchWidth >= sidebarWidth + aboutWidth + MIN_EDITOR_AREA_WIDTH;
}

export function effectivePanelWidth(
  savedWidth: number,
  workbenchWidth: number,
  minWidth: number,
): number {
  if (workbenchWidth <= 0) return savedWidth;
  const available = workbenchWidth - MIN_EDITOR_AREA_WIDTH;
  if (available >= savedWidth) return savedWidth;
  return Math.max(minWidth, Math.min(savedWidth, available));
}

export function fitWorkbenchSidebars(
  previous: WorkbenchState,
  next: WorkbenchState,
  workbenchWidth: number,
): WorkbenchState {
  if (
    workbenchWidth <= 0 ||
    !next.sidebarVisible ||
    !next.aboutVisible ||
    bothSidebarsFit(workbenchWidth, next.sidebarWidth, next.aboutWidth)
  ) {
    return next;
  }
  if (previous.sidebarVisible && previous.aboutVisible) {
    if (next.aboutWidth !== previous.aboutWidth) {
      const maxAbout = workbenchWidth - next.sidebarWidth - MIN_EDITOR_AREA_WIDTH;
      if (maxAbout >= ABOUT_MIN_WIDTH) {
        return { ...next, aboutWidth: Math.min(next.aboutWidth, Math.floor(maxAbout)) };
      }
    }
    if (next.sidebarWidth !== previous.sidebarWidth) {
      const maxSidebar = workbenchWidth - next.aboutWidth - MIN_EDITOR_AREA_WIDTH;
      if (maxSidebar >= SIDEBAR_MIN_WIDTH) {
        return { ...next, sidebarWidth: Math.min(next.sidebarWidth, Math.floor(maxSidebar)) };
      }
    }
  }
  if (next.aboutVisible && !previous.aboutVisible) {
    return { ...next, sidebarVisible: false };
  }
  return { ...next, aboutVisible: false };
}

export function toggleAbout(state: WorkbenchState): WorkbenchState {
  return { ...state, aboutVisible: !state.aboutVisible };
}

export function setSidebarWidth(state: WorkbenchState, width: number): WorkbenchState {
  const clamped = clampSidebarWidth(width);
  return clamped === state.sidebarWidth ? state : { ...state, sidebarWidth: clamped };
}

export function setAboutWidth(state: WorkbenchState, width: number): WorkbenchState {
  const clamped = clampAboutWidth(width);
  return clamped === state.aboutWidth ? state : { ...state, aboutWidth: clamped };
}

// Capped append: at the bound the oldest entry gives way (openTab precedent)
// — never a refusal the user would have to understand.
function appendCapped(list: string[], path: string, cap: number): string[] {
  const next = [...list, path];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

export function setFolderExpanded(
  state: WorkbenchState,
  path: string,
  expanded: boolean,
): WorkbenchState {
  const has = state.expandedFolders.includes(path);
  if (expanded === has) return state;
  return {
    ...state,
    expandedFolders: expanded
      ? appendCapped(state.expandedFolders, path, MAX_EXPANDED_FOLDERS)
      : state.expandedFolders.filter((folder) => folder !== path),
  };
}

export function toggleFolderExpanded(state: WorkbenchState, path: string): WorkbenchState {
  return setFolderExpanded(state, path, !state.expandedFolders.includes(path));
}

// Records a file open for quick-open recency ranking: most recent first,
// deduped, capped at MAX_RECENT_FILES (oldest gives way). Re-opening the
// already-most-recent file is a no-op (same reference).
export function recordRecentFile(state: WorkbenchState, path: string): WorkbenchState {
  if (state.recentFiles[0] === path) return state;
  const recentFiles = [path, ...state.recentFiles.filter((recent) => recent !== path)].slice(
    0,
    MAX_RECENT_FILES,
  );
  return { ...state, recentFiles };
}

// Remembers which view a collection tab shows, per collection path. null
// clears the entry (the view was deleted); the next open falls back to the
// schema's first view. At the bound the map's oldest entry gives way
// (appendCapped precedent; string-key insertion order is exact enough for a
// payload bound).
export function setCollectionActiveView(
  state: WorkbenchState,
  collectionPath: string,
  viewName: string | null,
): WorkbenchState {
  if (viewName === null) {
    if (!Object.hasOwn(state.collectionViews, collectionPath)) return state;
    const collectionViews = { ...state.collectionViews };
    delete collectionViews[collectionPath];
    return { ...state, collectionViews };
  }
  if (state.collectionViews[collectionPath] === viewName) return state;
  const collectionViews = {
    ...state.collectionViews,
    [collectionPath]: viewName,
  };
  const paths = Object.keys(collectionViews);
  if (paths.length > MAX_COLLECTION_VIEWS) delete collectionViews[paths[0]];
  return { ...state, collectionViews };
}

// Remembers the record a Collection tab shows open in its panel. null closes
// the panel. At the bound the oldest entry gives way, as for collectionViews.
// A record whose key is longer than a saved layout takes is not remembered,
// so its tab opens with no panel: one such key must never fail the layout's save.
export function setCollectionOpenRecord(
  state: WorkbenchState,
  tabPath: string,
  record: string | null,
): WorkbenchState {
  if (record === null || record.length === 0 || record.length > MAX_OPEN_RECORD_CHARS) {
    if (!Object.hasOwn(state.openRecords, tabPath)) return state;
    const openRecords = { ...state.openRecords };
    delete openRecords[tabPath];
    return { ...state, openRecords };
  }
  if (state.openRecords[tabPath] === record) return state;
  const openRecords = { ...state.openRecords, [tabPath]: record };
  const paths = Object.keys(openRecords);
  if (paths.length > MAX_OPEN_TABS) delete openRecords[paths[0]];
  return { ...state, openRecords };
}

export function setRecordPanelWidth(state: WorkbenchState, width: number): WorkbenchState {
  const clamped = clampRecordPanelWidth(width);
  return clamped === state.recordPanelWidth ? state : { ...state, recordPanelWidth: clamped };
}

// Saves the name a direct tab shows before the list reads, as `account` read
// it. Only an open tab keeps one.
export function setDirectTabName(
  state: WorkbenchState,
  conversationId: string,
  account: string,
  name: string,
): WorkbenchState {
  const saved = state.directNames[conversationId];
  if (saved?.account === account && saved.name === name) return state;
  if (!openDirectIds(state).has(conversationId)) return state;
  return { ...state, directNames: { ...state.directNames, [conversationId]: { account, name } } };
}

function openDirectIds(state: Pick<WorkbenchState, "editorGroups">): Set<string> {
  const ids = new Set<string>();
  for (const tab of state.editorGroups.flatMap((group) => group.tabs)) {
    const parsed = parseTab(tab.path);
    if (parsed.kind === "chat" && parsed.target.kind === "dm") ids.add(parsed.target.id);
  }
  return ids;
}

// A closed tab's name goes with it.
function keepOpenDirectNames(state: WorkbenchState): WorkbenchState {
  const ids = Object.keys(state.directNames);
  if (ids.length === 0) return state;
  const open = openDirectIds(state);
  if (ids.every((id) => open.has(id))) return state;
  const directNames: Record<string, DirectTabName> = {};
  for (const id of ids) if (open.has(id)) directNames[id] = state.directNames[id]!;
  return { ...state, directNames };
}

export function togglePinned(state: WorkbenchState, path: string): WorkbenchState {
  return {
    ...state,
    pinned: state.pinned.includes(path)
      ? state.pinned.filter((pin) => pin !== path)
      : appendCapped(state.pinned, path, MAX_PINNED_PATHS),
  };
}

// Rename/move/delete remap: every path-keyed slice re-projects through one
// projection. Tab collisions are removed within each group.
//
// The projection speaks filesystem paths. Collection and app tabs encode their folder
// or dataset path behind tab://, so the tab projects the DECODED path and
// re-encodes the result — projecting the tab path itself matches no rename,
// and the tab or pin would keep naming the folder the move vacated.
function projectTab(path: string, project: (path: string) => string | null): string | null {
  const tab = parseTab(path);
  if (tab.kind === "collection") {
    if (tab.collectionPath === null) return project(path);
    const next = project(tab.collectionPath);
    if (next === null) return null;
    return next === tab.collectionPath ? path : collectionTabPath(next);
  }
  // An app tab names its folder: deleting the folder closes the tab, and a move follows it.
  if (tab.kind === "site") {
    if (tab.siteRoot === null) return project(path);
    const next = project(tab.siteRoot);
    if (next === null) return null;
    return next === tab.siteRoot ? path : siteTabPath(next);
  }
  if (tab.kind === "transactionalCollection") {
    const next = project(tab.datasetPath);
    if (next === null) return null;
    if (next === tab.datasetPath) return path;
    try {
      return transactionalCollectionTabPath(parseDatasetPath(next), tab.tableId);
    } catch {
      return null;
    }
  }
  return project(path);
}

export function remapWorkbenchPaths(
  state: WorkbenchState,
  project: (path: string) => string | null,
): WorkbenchState {
  const projected = new Map<string, string | null>();
  const editorGroups = state.editorGroups.map((group) => {
    const seen = new Set<string>();
    const tabs: WorkbenchTab[] = [];
    for (const tab of group.tabs) {
      const next = projectTab(tab.path, project);
      projected.set(tab.path, next);
      if (next === null || seen.has(next)) continue;
      seen.add(next);
      tabs.push(next === tab.path ? tab : { path: next });
    }
    const projectedActive =
      group.activeTab === null ? null : (projected.get(group.activeTab) ?? null);
    const activeTab =
      projectedActive !== null && tabs.some((tab) => tab.path === projectedActive)
        ? projectedActive
        : (tabs[tabs.length - 1]?.path ?? null);
    const previous = group.previous?.flatMap((path) => projected.get(path) ?? []);
    return previous ? { ...group, tabs, activeTab, previous } : { ...group, tabs, activeTab };
  });
  const remapList = (
    list: string[],
    projectItem: (path: string) => string | null = project,
  ): string[] => {
    const out: string[] = [];
    for (const path of list) {
      const next = projectItem(path);
      if (next !== null && !out.includes(next)) out.push(next);
    }
    return out;
  };
  const collectionViews: Record<string, string> = {};
  for (const [path, view] of Object.entries(state.collectionViews)) {
    const next = project(path);
    if (next !== null && !Object.hasOwn(collectionViews, next)) {
      collectionViews[next] = view;
    }
  }
  // An open record follows its tab to the tab's new path, and goes with a tab the move closed.
  const openRecords: Record<string, string> = {};
  for (const [path, record] of Object.entries(state.openRecords)) {
    const next = projectTab(path, project);
    if (next !== null && !Object.hasOwn(openRecords, next)) openRecords[next] = record;
  }
  const projectTabPath = (path: string): string | null => projectTab(path, project);
  return dropClosedTabRecords({
    ...state,
    editorGroups,
    expandedFolders: remapList(state.expandedFolders),
    pinned: remapList(state.pinned, projectTabPath),
    recentFiles: remapList(state.recentFiles, projectTabPath),
    collectionViews,
    openRecords,
  });
}

// Restored tabs can outlive their files: a version rollback, an external
// delete, or a share pull changes the tree without an explorer op, so
// remapWorkbenchPaths never sees it and Open Editors keeps offering a path
// that is gone.
//
// Scoped to `restoredPaths` — the tabs that came from stored ui-state. Their
// files all existed when the app started, so any listing that omits one is
// reporting a real deletion, and the check can safely re-run on every listing
// (a shared workspace lists twice on open: once at mount, once after the pull
// lands). A tab opened this session is never in the set, so a listing that
// raced its create can never close it.
//
// Tabs only: pinned paths, expanded folders and recent files include folders,
// which no file listing carries. Virtual tabs (tab://graph, chats, a moment
// diff) have no file and always survive.
export function pruneMissingRestoredTabs(
  state: WorkbenchState,
  restoredPaths: ReadonlySet<string>,
  fileExists: (path: string) => boolean,
): WorkbenchState {
  let changed = false;
  const editorGroups = state.editorGroups.map((group) => {
    const tabs = group.tabs.filter(
      (tab) =>
        !restoredPaths.has(tab.path) ||
        TAB_KINDS[parseTab(tab.path).kind].virtual ||
        fileExists(tab.path),
    );
    if (tabs.length === group.tabs.length) return group;
    changed = true;
    const activeTab =
      group.activeTab !== null && tabs.some((tab) => tab.path === group.activeTab)
        ? group.activeTab
        : (tabs[tabs.length - 1]?.path ?? null);
    return { ...group, tabs, activeTab };
  });
  return changed ? { ...state, editorGroups } : state;
}

// Persistence (.dohc/ui-state.json via the narrow get/set IPC pair).
// serialize produces the zod-validated wire shape; parse is tolerant — a
// missing, corrupt, or foreign-shaped value yields defaults, field by field,
// never an error (windowState precedent).
export function serializeUiState(state: WorkbenchState): WorkspaceUiState {
  const editorGroups = normalizeEditorGroupSizes(state.editorGroups);
  return {
    version: 3,
    activeView: state.activeView,
    sidebarVisible: state.sidebarVisible,
    sidebarWidth: clampSidebarWidth(state.sidebarWidth),
    editorGroups: editorGroups.map((group) => ({
      id: group.id,
      tabs: group.tabs.map((tab) => tab.path),
      activeTab: group.activeTab,
      size: group.size,
    })),
    activeEditorGroup: state.activeEditorGroup,
    aboutVisible: state.aboutVisible,
    aboutWidth: clampAboutWidth(state.aboutWidth),
    expandedFolders: state.expandedFolders,
    pinned: state.pinned,
    recentFiles: state.recentFiles,
    collectionViews: state.collectionViews,
    openRecords: state.openRecords,
    recordPanelWidth: clampRecordPanelWidth(state.recordPanelWidth),
    directNames: keepOpenDirectNames(state).directNames,
  };
}

export function parseUiState(raw: unknown): WorkbenchState {
  const defaults = defaultWorkbenchState();
  if (typeof raw !== "object" || raw === null) return defaults;
  const value = raw as Record<string, unknown>;
  // Adversarial boundary: read only own fields (a polluted prototype must not
  // inject state) and collect tab paths with a loop that stops once the cap
  // is reached — never materialize/filter a huge foreign array first.
  const own = (key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);
  const version = own("version");
  if (version !== 2 && version !== 3) return defaults;
  // Version 2 shared the public URL scheme. Rewrite tab references before
  // validation and deduplication; file paths and other settings stay intact.
  const migrateTabPath = (path: unknown): unknown =>
    version === 2 &&
    typeof path === "string" &&
    path.length <= 4096 &&
    path.startsWith(V2_TAB_SCHEME)
      ? `${INTERNAL_TAB_SCHEME}${path.slice(V2_TAB_SCHEME.length)}`
      : path;
  // Bounded path-list collector (tabs, expandedFolders, pinned): stops once
  // the cap is reached — never materialize/filter a huge foreign array first.
  const collectPaths = (raw: unknown, cap: number): string[] => {
    const out: string[] = [];
    if (!Array.isArray(raw)) return out;
    const seen = new Set<string>();
    for (const entry of raw) {
      if (out.length >= cap) break;
      if (typeof entry !== "string" || entry.length === 0 || entry.length > 4096) {
        continue;
      }
      if (seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
    return out;
  };
  const editorGroups: EditorGroup[] = [];
  const groupIds = new Set<string>();
  const singletonOwnerGroups = new Map<string, string>();
  const discardedActiveSingletons = new Map<string, string>();
  let tabCount = 0;
  const rawGroups = own("editorGroups");
  if (Array.isArray(rawGroups)) {
    for (
      let groupIndex = 0;
      groupIndex < Math.min(rawGroups.length, MAX_EDITOR_GROUPS);
      groupIndex++
    ) {
      const entry = rawGroups[groupIndex];
      if (typeof entry !== "object" || entry === null) continue;
      const group = entry as Record<string, unknown>;
      const groupOwn = (key: string): unknown =>
        Object.hasOwn(group, key) ? group[key] : undefined;
      const id = groupOwn("id");
      if (
        typeof id !== "string" ||
        id.length === 0 ||
        id.length > MAX_EDITOR_GROUP_ID_CHARS ||
        groupIds.has(id)
      ) {
        continue;
      }
      groupIds.add(id);
      const tabs: WorkbenchTab[] = [];
      const tabPaths = new Set<string>();
      const rawTabs = groupOwn("tabs");
      const rawActiveTab = migrateTabPath(groupOwn("activeTab"));
      const parsedActiveTab = typeof rawActiveTab === "string" ? parseTab(rawActiveTab) : null;
      const normalizedActiveTab = parsedActiveTab
        ? (singletonTabIdentity(parsedActiveTab) ??
          (TAB_KINDS[parsedActiveTab.kind].singleton ? null : parsedActiveTab.path))
        : null;
      if (Array.isArray(rawTabs)) {
        for (const rawTab of rawTabs) {
          if (tabCount >= MAX_OPEN_TABS) break;
          const tab = migrateTabPath(rawTab);
          if (typeof tab !== "string" || tab.length === 0 || tab.length > 4096) {
            continue;
          }
          const parsedTab = parseTab(tab);
          // Removed surfaces never restore as workspace file paths, and a new
          // page that was never written has nothing to restore.
          if (parsedTab.kind === "removed" || parsedTab.kind === "newPage") continue;
          const canonicalSingleton = singletonTabIdentity(parsedTab);
          if (TAB_KINDS[parsedTab.kind].singleton && canonicalSingleton === null) {
            continue;
          }
          const tabPath = canonicalSingleton ?? tab;
          if (tabPaths.has(tabPath)) continue;
          const singletonOwner =
            canonicalSingleton !== null ? singletonOwnerGroups.get(tabPath) : undefined;
          if (singletonOwner !== undefined) {
            if (normalizedActiveTab === tabPath) {
              discardedActiveSingletons.set(id, tabPath);
            }
            continue;
          }
          tabPaths.add(tabPath);
          if (canonicalSingleton !== null) singletonOwnerGroups.set(tabPath, id);
          tabCount += 1;
          tabs.push({ path: tabPath });
        }
      }
      const activeTab =
        normalizedActiveTab !== null && tabs.some((tab) => tab.path === normalizedActiveTab)
          ? normalizedActiveTab
          : (tabs[0]?.path ?? null);
      const rawSize = groupOwn("size");
      const size =
        typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 1;
      editorGroups.push({ id, tabs, activeTab, size });
    }
  }
  if (editorGroups.length === 0) {
    editorGroups.push(defaults.editorGroups[0]);
    groupIds.add(defaults.editorGroups[0].id);
  }
  let normalizedGroups = normalizeEditorGroupSizes(editorGroups);
  const rawActiveEditorGroup = own("activeEditorGroup");
  let activeEditorGroup =
    typeof rawActiveEditorGroup === "string" && groupIds.has(rawActiveEditorGroup)
      ? rawActiveEditorGroup
      : normalizedGroups[0].id;
  const discardedActiveSingleton = discardedActiveSingletons.get(activeEditorGroup);
  const singletonOwnerGroup = discardedActiveSingleton
    ? singletonOwnerGroups.get(discardedActiveSingleton)
    : undefined;
  if (discardedActiveSingleton && singletonOwnerGroup) {
    activeEditorGroup = singletonOwnerGroup;
    normalizedGroups = normalizedGroups.map((group) =>
      group.id === singletonOwnerGroup && group.activeTab !== discardedActiveSingleton
        ? { ...group, activeTab: discardedActiveSingleton }
        : group,
    );
  }
  const rawView = own("activeView");
  const rawSidebarVisible = own("sidebarVisible");
  const rawSidebarWidth = own("sidebarWidth");
  // A file saved before the About rail names its fields chatsVisible and
  // chatsWidth. Nothing reads them, so the rail opens closed at its default
  // width and the rest of the file restores as saved.
  const rawAboutVisible = own("aboutVisible");
  const rawAboutWidth = own("aboutWidth");
  const rawRecordPanelWidth = own("recordPanelWidth");
  const parsed: Omit<WorkbenchState, "directNames"> = {
    // Retired sidebar views (graph, app-view:*) fall back to Files.
    activeView: isViewId(rawView) ? rawView : defaults.activeView,
    sidebarVisible:
      typeof rawSidebarVisible === "boolean" ? rawSidebarVisible : defaults.sidebarVisible,
    sidebarWidth:
      typeof rawSidebarWidth === "number"
        ? clampSidebarWidth(rawSidebarWidth)
        : defaults.sidebarWidth,
    editorGroups: normalizedGroups,
    activeEditorGroup,
    aboutVisible: typeof rawAboutVisible === "boolean" ? rawAboutVisible : defaults.aboutVisible,
    aboutWidth:
      typeof rawAboutWidth === "number" ? clampAboutWidth(rawAboutWidth) : defaults.aboutWidth,
    expandedFolders: collectPaths(own("expandedFolders"), MAX_EXPANDED_FOLDERS),
    pinned: collectPaths(own("pinned"), MAX_PINNED_PATHS),
    recentFiles: collectPaths(own("recentFiles"), MAX_RECENT_FILES),
    collectionViews: collectCollectionViews(own("collectionViews")),
    // Only a tab that restored shows its record again.
    openRecords: collectOpenRecords(
      own("openRecords"),
      new Set(normalizedGroups.flatMap((group) => group.tabs.map((tab) => tab.path))),
    ),
    recordPanelWidth:
      typeof rawRecordPanelWidth === "number"
        ? clampRecordPanelWidth(rawRecordPanelWidth)
        : defaults.recordPanelWidth,
  };
  return {
    ...parsed,
    directNames: collectDirectNames(own("directNames"), openDirectIds(parsed)),
  };
}

// The collectOpenRecords posture: only a restored tab's name is read, so names for closed tabs can't crowd it out.
function collectDirectNames(
  raw: unknown,
  open: ReadonlySet<string>,
): Record<string, DirectTabName> {
  const out: Record<string, DirectTabName> = Object.create(null);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  let collected = 0;
  for (const id of open) {
    if (collected >= MAX_DIRECT_NAMES) break;
    if (!Object.hasOwn(record, id) || !isDirectId(id)) continue;
    const entry = record[id];
    if (typeof entry !== "object" || entry === null) continue;
    const account = Object.hasOwn(entry, "account")
      ? (entry as Record<string, unknown>).account
      : undefined;
    const name = Object.hasOwn(entry, "name") ? (entry as Record<string, unknown>).name : undefined;
    if (
      typeof account !== "string" ||
      account.length === 0 ||
      account.length > MAX_DIRECT_ACCOUNT_CHARS
    )
      continue;
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_DIRECT_NAME_CHARS)
      continue;
    out[id] = { account, name };
    collected += 1;
  }
  return out;
}

// The collectCollectionViews posture for the open records: own string
// entries of restored tabs only, both sides bounded.
function collectOpenRecords(raw: unknown, tabs: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  for (const path of tabs) {
    if (!Object.hasOwn(record, path)) continue;
    const open = record[path];
    if (typeof open === "string" && open.length > 0 && open.length <= MAX_OPEN_RECORD_CHARS)
      out[path] = open;
  }
  return out;
}

// Bounded map collector for parseUiState, the collectPaths posture applied to
// a record: own string entries only, both sides bounded, stop at the cap.
function collectCollectionViews(raw: unknown): Record<string, string> {
  // Prototype-free: a collection folder named "__proto__" is an own key in
  // the file, and assigning it into a plain object would not keep it.
  const out: Record<string, string> = Object.create(null);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  let collected = 0;
  for (const path in record) {
    if (collected >= MAX_COLLECTION_VIEWS) break;
    if (!Object.hasOwn(record, path)) continue;
    const view = record[path];
    if (path.length === 0 || path.length > 4096) continue;
    if (typeof view !== "string" || view.length === 0 || view.length > 4096) {
      continue;
    }
    out[path] = view;
    collected += 1;
  }
  return out;
}
