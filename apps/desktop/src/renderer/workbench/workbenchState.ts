// Workbench tab addressing, view identifiers, and panel-width constants shared
// across the desktop canvas/workbench surfaces and the site product demo.

import { basenameOf, dirnameOf, sharedNameFolders } from "../path";
import { parseDatasetPath } from "@dohc/security-contract/dataset";
import { fileDisplayName, type FileDisplayKind } from "@dohc/workspace-contracts/kinds";
import type { ObjectKind } from "../ui/KindGlyph";

// What the left sidebar shows: the workspace tree, search, chats, history, or sharing.
const VIEW_IDS = ["explorer", "search", "chats", "history", "sharing"] as const;
export type ViewId = (typeof VIEW_IDS)[number];

// Reserved for dohc's own tabs. A workspace file path is never spelled this
// way, so a tab carrying it is always one of the kinds below.
const INTERNAL_TAB_SCHEME = "tab://";
const V2_TAB_SCHEME = "dohc://";
const HOME_TAB_PATH = "tab://home";
export const GRAPH_TAB_PATH = "tab://graph";
const HISTORY_TAB_PATH = "tab://history";
const VERSIONS_TAB_PATH = "tab://versions";
const WHATS_NEW_TAB_PATH = "tab://whats-new";
// Home and each conversation have their own workspace-scoped tab identity.
export const CHATS_TAB_PATH = "tab://chats";
const APP_TAB_PREFIX = "tab://app/";
const VERSION_COMPARE_TAB_PREFIX = "tab://versions/compare/";
// Engine moment diff: history diffs open by moment id, not legacy change-set id.
const MOMENT_DIFF_TAB_PREFIX = "tab://moment-diff/";
// A collection folder opened as its views. Keyed by the folder path.
const COLLECTION_TAB_PREFIX = "tab://collection/";
const DATA_COLLECTION_TAB_PREFIX = "tab://data-collection/";
// A page whose file does not exist yet: its title has focus and nothing is on
// disk until the person leaves the title.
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

type ChatTabTarget = { kind: "home" } | { kind: "new" } | { kind: "channel" | "dm"; id: string };

export function chatTabPath(target: ChatTabTarget): string {
  if (target.kind === "home") return CHATS_TAB_PATH;
  if (target.kind === "new") return `${CHATS_TAB_PATH}/new`;
  return `${CHATS_TAB_PATH}/${target.kind}/${encodeURIComponent(target.id)}`;
}

function versionCompareTabPath(versionId: string): string {
  return `${VERSION_COMPARE_TAB_PREFIX}${encodeURIComponent(versionId)}`;
}

// A navigation address carries no authority. Malformed recognized ids retain
// their kind so the existing closeable fallback can render; unknown schemes drop.
type ParsedTab = { path: string } & (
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

interface WorkbenchTab {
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

export const SIDEBAR_MIN_WIDTH = 160;
export const SIDEBAR_MAX_WIDTH = 2400;
export const SIDEBAR_DEFAULT_WIDTH = 248;
// The record panel beside a Collection's table. The page that shows it also
// keeps room for the table, so the widest panel is narrower in a small window.
export const RECORD_PANEL_MIN_WIDTH = 320;
export const RECORD_PANEL_MAX_WIDTH = 960;
export const RECORD_PANEL_DEFAULT_WIDTH = 380;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}
