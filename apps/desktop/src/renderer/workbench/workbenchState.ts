// Workbench tab addressing, view identifiers, and panel-width constants shared
// across the desktop canvas/workbench surfaces and the site product demo.

import { basenameOf, dirnameOf, sharedNameFolders } from "../path";
import { parseDatasetPath } from "@dohc/security-contract/dataset";
import { fileDisplayName, type FileDisplayKind } from "@dohc/workspace-contracts/kinds";
import type { ObjectKind } from "../ui/KindGlyph";

// What the left sidebar shows: the workspace tree, search, chats, history, or sharing.
export type ViewId = "explorer" | "search" | "chats" | "history" | "sharing";

// Reserved for dohc's own tabs. A workspace file path is never spelled this
// way, so a tab carrying it is always one of the kinds below.
const INTERNAL_TAB_SCHEME = "tab://";
const V2_TAB_SCHEME = "dohc://";
export const GRAPH_TAB_PATH = "tab://graph";
// Home and each conversation have their own workspace-scoped tab identity.
export const CHATS_TAB_PATH = "tab://chats";
const APP_TAB_PREFIX = "tab://app/";
// A collection folder opened as its views. Keyed by the folder path.
const COLLECTION_TAB_PREFIX = "tab://collection/";
const DATA_COLLECTION_TAB_PREFIX = "tab://data-collection/";
// A page whose file does not exist yet: its title has focus and nothing is on
// disk until the person leaves the title.
const NEW_PAGE_TAB_PREFIX = "tab://new-page/";

export function transactionalCollectionTabPath(datasetPath: string, tableId: string): string {
  return `${DATA_COLLECTION_TAB_PREFIX}${encodeURIComponent(datasetPath)}/${encodeURIComponent(tableId)}`;
}

export function collectionTabPath(collectionPath: string): string {
  return `${COLLECTION_TAB_PREFIX}${encodeURIComponent(collectionPath)}`;
}

export function siteTabPath(siteRoot: string): string {
  return `${APP_TAB_PREFIX}${encodeURIComponent(siteRoot)}`;
}

type ChatTabTarget = { kind: "home" } | { kind: "channel"; id: string };

export function chatTabPath(target: ChatTabTarget): string {
  if (target.kind === "home") return CHATS_TAB_PATH;
  return `${CHATS_TAB_PATH}/${target.kind}/${encodeURIComponent(target.id)}`;
}

// A navigation address carries no authority. Malformed recognized ids retain
// their kind so the existing closeable fallback can render; unknown schemes drop.
type ParsedTab = { path: string } & (
  | { kind: "file" }
  | { kind: "removed" }
  | { kind: "graph" }
  | { kind: "chat"; target: ChatTabTarget }
  | { kind: "site"; siteRoot: string | null }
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
  if (path === GRAPH_TAB_PATH) return { kind: "graph", path };
  if (path === CHATS_TAB_PATH) return { kind: "chat", path, target: { kind: "home" } };
  if (path.startsWith(CHATS_TAB_PATH + "/")) {
    const parts = path.slice(CHATS_TAB_PATH.length + 1).split("/");
    const id = parts.length === 2 ? decodedTabField(parts[1]!) : null;
    if (id && parts[0] === "channel") {
      return { kind: "chat", path, target: { kind: "channel", id } };
    }
  }
  if (path.startsWith(APP_TAB_PREFIX))
    return { kind: "site", path, siteRoot: decodedTabField(path.slice(APP_TAB_PREFIX.length)) };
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
type TabTitle = (tab: ParsedTab, label?: string) => string;
// The object or file kind a tab shows, for its glyph. Null for a file, whose
// glyph comes from the listing: its kind and page icon.
type TabGlyphRule = (tab: ParsedTab) => ObjectKind | FileDisplayKind | null;
type TabRules = {
  virtual: boolean;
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
  return tab.target.kind === "home" ? "Chats" : "Chat";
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
    ...fileTitles,
    glyph: () => null,
  },
  removed: {
    virtual: false,
    ...fileTitles,
    glyph: () => null,
  },
  graph: {
    virtual: true,
    title: () => "Graph",
    tooltip: () => "Workspace graph",
    explorerTitle: () => "Graph",
    glyph: () => "graph",
  },
  chat: {
    virtual: true,
    title: chatTitle,
    tooltip: chatTitle,
    explorerTitle: chatTitle,
    glyph: chatGlyph,
  },
  site: {
    virtual: true,
    title: appTitle,
    tooltip: (tab) => (tab.kind === "site" && tab.siteRoot !== null ? tab.siteRoot : tab.path),
    explorerTitle: appTitle,
    glyph: () => "app",
  },
  collection: {
    virtual: true,
    title: (tab) => basenameOf(collectionFolder(tab)),
    tooltip: collectionFolder,
    explorerTitle: (tab) => basenameOf(collectionFolder(tab)),
    glyph: () => "collection",
  },
  transactionalCollection: {
    virtual: true,
    title: collectionTitle,
    tooltip: (tab, label) => (label ? `Collection: ${label}` : (tabFilePath(tab) ?? "Collection")),
    explorerTitle: collectionTitle,
    glyph: () => "collection",
  },
  newPage: {
    virtual: true,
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
