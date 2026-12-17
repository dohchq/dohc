import {
  FILE_KIND_RECORDS,
  fileDisplayName,
  fileKindForPath,
  type FileKindRecord,
} from "@dohc/workspace-contracts/kinds";
import {
  hasPrimaryModifier,
  shortcutHint,
} from "../../../../desktop/src/shortcuts/shortcutRegistry";
import { focusSurface, useFocusSurface } from "../../../../desktop/src/renderer/ui/focusReturn";
import {
  isComposingKey,
  isContextMenuKey,
  isDeleteKey,
} from "../../../../desktop/src/renderer/ui/keys";
import { Menu, MENU_SEPARATOR, type MenuEntry } from "../../../../desktop/src/renderer/ui/Menu";
import { useRequestSequence } from "../../../../desktop/src/renderer/useRequestSequence";
import { IconButton, SectionActionButton } from "../../../../desktop/src/renderer/ui/controls";
import { ConfirmDialog } from "../../../../desktop/src/renderer/ui/ConfirmDialog";
import { deleteConfirmText } from "./deleteConfirm";
import {
  FileGlyph,
  KindGlyph,
  listedFileKind,
  ObjectGlyph,
} from "../../../../desktop/src/renderer/ui/KindGlyph";
import { MiddleCutName } from "../../../../desktop/src/renderer/ui/MiddleCutName";
import { middleClick } from "../../../../desktop/src/renderer/ui/middleClick";
import { SAVE_STATE } from "../../../../desktop/src/renderer/ui/StateMark";
import { usePendingShareMark } from "./pendingShareMarks";
import {
  NOT_VERSIONED,
  NOT_VERSIONED_INSIDE_TITLE,
  NOT_VERSIONED_TITLE,
  NotVersionedMarks,
  notVersionedConfirmText,
  useNotVersionedMark,
} from "./notVersionedMarks";
import { basenameOf, dirnameOf } from "../../../../desktop/src/renderer/path";
import { writeAppConfig } from "../appConfig";
import {
  tableViewsPath,
  writeTableIcon,
} from "../../../../desktop/src/renderer/collectionTableViews";
import { rewriteCollectionSchema } from "../../../../desktop/src/renderer/collections/schemaWrite";
import { IconPicker } from "../../../../desktop/src/renderer/IconPicker";
import { renderCommandIcon } from "../CommandPalette";
import {
  ChevronsUp,
  ChevronRight,
  Columns2,
  Code2,
  Copy,
  FilePlus2,
  Folder,
  FolderInput,
  FolderPlus,
  FolderOpen,
  History,
  PenLine,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Smile,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ISLAND_APP_ROOT } from "../../../../desktop/src/ipc/bridgeConstants";
import type {
  DeleteWorkspacePathResult,
  ExplorerMenuCommand,
  ExplorerMenuEntry,
  ExplorerMenuSurface,
  MoveWorkspacePathResult,
  SitePackageInfo,
  WorkspaceFileEntry,
} from "../../../../desktop/src/ipc/bridgeContract";
import { bridge } from "../../../../desktop/src/renderer/bridge";
import type { DraftFlush } from "../../../../desktop/src/renderer/useAutosavedTextDraft";
import { planDrop, type DragSource } from "./file-tree-dnd";
import { navigateTree, type FlatRow } from "./file-tree-nav";
import { withRenameDefault } from "../../../../desktop/src/renderer/workbench/new-file-name";
import {
  applyPendingTreeMoves,
  pendingTreeChangeSettled,
  sourcePath,
  type AnsweredTreeChange,
  type PendingTreeChange,
} from "../../../../desktop/src/renderer/workbench/file-tree-optimistic";
import {
  doneNotice,
  operationWord,
  undoneNotice,
  undoRefusedNotice,
  type RecordedTreeChange,
} from "./explorerOperationNotices";
import { buildTree, type TreeNode } from "./path-tree";
import {
  collectionTabPath,
  parseTab,
  siteTabPath,
  TAB_KINDS,
  transactionalCollectionTabPath,
  type EditorGroup,
} from "../../../../desktop/src/renderer/workbench/workbenchState";
import type { ExplorerApps } from "./AppsSection";
import {
  appRootFromPin,
  partitionCollectionsByApp,
  pinnedRows,
  type DataCollection,
  type HomeLookup,
  type HomeRowModel,
} from "./explorerHomeModel";
import { AppsSection, CollectionsStrip, PinnedSection, SectionActions } from "./SidebarSections";
import { TARGET_FLASH_MS } from "../../../../desktop/src/renderer/workbench/landOnMessage";
import { ipcErrorMessage } from "../../../../desktop/src/renderer/ipcError";
import { fileManagerName } from "../../../../desktop/src/workspaces/explorerMenu";
import {
  accessChangeWarning,
  isLiveEditingRefusal,
  isLiveFolderRefusal,
  isLivePageOwnedRefusal,
  livePageTitle,
  namedList,
  notVersionedPaths,
  readError,
  withErrorWords,
  type CollectionsRefusalRead,
} from "../../../../desktop/src/ipc/errorWords";

export { CollectionsRefusalRow } from "./SidebarSections";
import { workspaceDestinationError } from "@dohc/workspace-contracts/workspace-paths";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { withinMove } from "@dohc/workspace-contracts/history-operation";
import { onEditHistory } from "../../../../desktop/src/renderer/editHistory";

// One Explorer disk operation, as the shell's onBeginChanges opens it.
// `settle` is the deferred draft settlement runChanges awaits before it
// projects paths. `release` ends the collection cell-edit pause the begin
// acquired; runChanges holds it until the successful paths are projected —
// a drain alone is not enough, because a cell edit accepted while
// moveWorkspacePath is pending would enqueue the path the move vacates.
export type TreeChangeOperation = {
  settle: DraftFlush;
  release: () => void;
};

export type LivePageRefused =
  // An "undo" refusal brings its own words.
  | { path: string; action: "move" | "rename" | "delete" | "replace" | "undo" }
  | { paths: string[]; action: "move" | "delete" };

export interface ExplorerProps {
  workspaceId: string;
  // A row someone points at or focuses, so its view can load before the click.
  onRowPointed?: (path: string, collection: boolean) => void;
  onShareIntent?: () => void;
  // Opens a tab in a group beside the active one.
  onOpenBeside?: (tabPath: string) => void;
  // Takes a Pinned row's pin away: the path the person pinned.
  onUnpin?: (pin: string) => void;
  // Whether the workspace's first listing has landed.
  listed: boolean;
  files: WorkspaceFileEntry[];
  folders: string[];
  // The request of the listing `files` and `folders` came from.
  listingRequest: number;
  editorGroups: EditorGroup[];
  activeEditorGroup: string;
  /** Display names for virtual paths that cannot carry a useful file name. */
  tabLabels?: ReadonlyMap<string, string>;
  expandedFolders: string[];
  pinned: string[];
  // Incrementing request to begin an inline folder create at the root
  // (palette / application-menu "New Folder" route).
  newFolderRequest: number | null;
  // New page opens a new page whose file will go in this folder ("" = root).
  onNewPage: (folder: string) => void;
  // The files new pages were written to, by page, while their tabs stay open.
  // A tab becomes its file's before a listing has the file.
  bornPages?: ReadonlyMap<string, { id: string }>;
  // Paths to select once their rows render ("Show in Explorer", or what an
  // import added). The first in the tree takes focus. The shell expands their
  // folders first; onRevealed clears the request.
  revealPaths?: readonly string[] | null;
  onRevealed?: () => void;
  onOpenFile: (path: string) => void;
  onSetPageIcon?: (path: string) => void;
  onActivateTab: (groupId: string, path: string) => void;
  onCollapseFolders: () => void;
  onSetFolderExpanded: (path: string, expanded: boolean) => void;
  onToggleFolder: (path: string) => void;
  onTogglePin: (path: string) => void;
  // Folder paths the engine lists as collections. Clicking the row opens the
  // collection's views; the chevron still expands the folder in place, and
  // keyboard expand/collapse is untouched.
  collectionFolders: ReadonlySet<string>;
  // Folders main recognizes as apps. Clicking the row opens the App; the
  // chevron expands its source in place.
  appFolders?: ReadonlySet<string>;
  folderIcons?: ReadonlyMap<string, string>;
  onOpenCollection: (path: string) => void;
  apps?: ExplorerApps;
  dataCollections?: readonly DataCollection[];
  includeArchivedCollections?: boolean;
  // The list was cleared for another read, such as the archived list, and no
  // read has landed since. It is being read, or that read failed.
  collectionsUnknown?: "reading" | "failed";
  onIncludeArchivedCollections?(enabled: boolean): void;
  onOpenDataCollection?: (datasetPath: string, tableId: string) => void;
  onMoreDataCollections?: () => void;
  onRestoreCollection?: () => void;
  onShowConnections?: () => void;
  // Why this computer cannot list the workspace's Collections, in main's
  // words, such as another computer keeping them. The section says so in
  // place of the list.
  collectionsRefusal?: CollectionsRefusalRead | null;
  onKeepCollections?: () => void;
  onRetryCollections?: () => void;
  // The shell flushes the stable active editor before disk changes and returns
  // a settlement that retains every editor mounted while those changes run.
  // A rejected begin (a flush failure, an unresolved collection write)
  // aborts the batch.
  onBeginChanges?: () => Promise<TreeChangeOperation>;
  // Successful moves/deletes re-project tabs/pins/expansion in the shell.
  onPathsChanged: (changes: PendingTreeChange[]) => void;
  // Import into targetDir ("" = root): the folder that was dropped on, or the
  // folder whose context menu ran "Import files…". Main re-validates it.
  onImportFiles: (droppedPaths?: string[], targetDir?: string) => void;
  // Share mounts: refresh every mount in this workspace / remove the mount
  // that owns the given path (shared-with-me/<label>/…).
  // A share view's delete removes the projection of a moment, not a file the
  // workspace owns, so the confirmation must not promise a trash it has no
  // path to. The granter's copy is what the change can still be taken back
  // from, which is why the granter is named here rather than described.
  shareView: { granterEmail: string | null; membership?: boolean } | null;
  // What a joined workspace lets this person create, from their level and
  // role. Absent elsewhere. A folder there starts with its first page,
  // because a shared folder exists only while it holds a file.
  creates?: { pages: boolean; folders: boolean };
  // False where this person can't rename, move, delete or import: a share
  // view below Edit, or a joined workspace while another account is signed
  // in. F2, Delete and drag then do nothing, as main's menu offers nothing.
  changes?: boolean;
  onRefreshShareMounts: () => void;
  onUnmountShare: (path: string) => void;
  // "Share…": offered by the main-owned context menu on synced,
  // non-shared-view workspaces; opens the shell's share dialog for the path.
  onShare: (path: string) => void;
  onOpenFolderHistory?: (path: string) => void;
  onRefresh: () => number;
  // Failed tree operations go to the shell's error toast and Notices row,
  // with Try again when asking again can succeed. `change` is the tree
  // change that failed, so the shell can take its row back once that change
  // happens. A notice for several failed changes gets all of them, and goes
  // once one of them happens. `livePage` names the pages whose change was
  // refused because they have live editing on.
  onError: (
    message: string,
    cause?: unknown,
    retry?: () => void,
    change?: PendingTreeChange | PendingTreeChange[],
    livePage?: LivePageRefused,
  ) => void;
  // A finished rename, move or delete: a toast and a Notices row, with Undo
  // while main can still reverse it.
  // It returns what dismisses that notice.
  onNotice: (message: string, undo?: () => void) => (() => void) | void;
  // "New collection…" from the main-owned context menu: opens the shell's
  // new-collection dialog seeded with the folder that was right-clicked
  // ("" = root).
  onNewCollection: (targetDir: string) => void;
}

type EditingState =
  | { mode: "create"; parentPath: string }
  | { mode: "rename"; path: string; isFolder: boolean };

export type VisibleRow = FlatRow & {
  kind: WorkspaceFileEntry["kind"] | null;
  positionInSet: number;
  setSize: number;
  // The page's `icon` frontmatter emoji, shown in place of the file glyph.
  icon?: string;
};

type TreeRenderItem =
  | { kind: "row"; key: string; row: VisibleRow }
  | { kind: "edit"; key: "edit-row"; depth: number }
  | { kind: "new-page"; key: string; depth: number; folder: string };

type VirtualRange = { start: number; end: number };

// The kind a rename draft will have once committed, so the glyph follows the
// name as it is typed. `renameFrom` is the renamed file's path. An empty
// draft shows the Markdown default.
function draftFileKind(value: string, renameFrom: string): FileKindRecord {
  const name = value.trim();
  if (!name) return FILE_KIND_RECORDS.markdown;
  return fileKindForPath(withRenameDefault(renameFrom, name));
}

// Why a typed name cannot be the destination, in words the person can act
// on, before the change reaches main. `from` is the renamed row, or null for
// a new folder. Windows and macOS compare names without case, so a rename
// that only changes case is not a clash there.
function treeNameError(
  destination: string,
  from: { path: string; isFolder: boolean } | null,
  listed: Iterable<string>,
  platform: string,
): string | null {
  const dot = destination.split(/[/\\]/).find((name) => name === "." || name === "..");
  if (dot) return `A name cannot be "${dot}". Choose another name.`;
  const fromKind = from === null || from.isFolder ? null : liveDocumentKindForPath(from.path);
  if (from !== null && fromKind !== null && liveDocumentKindForPath(destination) !== fromKind) {
    const ending = from.path.slice(from.path.lastIndexOf("."));
    return `${fromKind === "richdoc" ? "A page" : "A sketch"} keeps its ${ending} ending. Choose a name without another ending.`;
  }
  const fold = (path: string) => (platform === "linux" ? path : path.toLowerCase());
  const target = fold(destination);
  if (from !== null && fold(from.path) === target) return null;
  if (![...listed].some((path) => fold(path) === target)) return null;
  const folder = dirnameOf(destination);
  const name =
    from === null || from.isFolder ? basenameOf(destination) : fileDisplayName(destination);
  return `"${name}" already exists${folder ? ` in ${folder}` : ""}. Choose another name.`;
}

const GLYPH_SIZE = 15;

function glyphTone(marked: boolean): string {
  return marked ? "text-ink" : "text-subtle";
}

// The paths with no ancestor folder among them, in order. Deleting or moving
// a folder carries its contents, so a selected child of a selected folder is
// left out.
function topLevelPaths(paths: Iterable<string>): string[] {
  const all = new Set(paths);
  return [...all].filter((path) => {
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
      if (all.has(path.slice(0, at))) return false;
    }
    return true;
  });
}

// Disclosure chevrons and the section toolbars take the secondary voice in
// dark, where the hint voice reads too dim on the panel. Light keeps it.
const CHEVRON_TONE = "text-subtle dark:text-muted";

type DropPreview = {
  // The folder the drop lands in; "" is the workspace's top level.
  dir: string;
  kind: "move" | "copy" | "blocked";
  // Where it goes, or why it cannot, beside the pointer.
  words: string;
};

export type RowDropPreview = {
  kind: DropPreview["kind"];
  role: "target" | "contained";
};

// The folder a drop lands in takes the selected fill and a ring, what it
// holds a tint, and a folder that would refuse the drop dims. Home's page rows
// draw the same.
export function dropFill(preview: RowDropPreview): string {
  if (preview.kind === "blocked") return "bg-hover text-subtle";
  return preview.role === "target"
    ? "bg-selected text-ink ring-1 ring-inset ring-ink/45 forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
    : "bg-line/35 text-ink";
}

function ancestorsOf(path: string): string[] {
  const segments = path.split("/");
  const out: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    out.push(segments.slice(0, i).join("/"));
  }
  return out;
}

export function rangeBetween(order: readonly string[], from: string, to: string): string[] | null {
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  if (a === -1 || b === -1) return null;
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

// Shift with these keys extends the selection to the row they reach.
export const RANGE_KEYS: ReadonlySet<string> = new Set(["ArrowUp", "ArrowDown", "Home", "End"]);

function externalDragHasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes("Files");
}

// Typed-path semantics from the old FileTree: a plain name lands in the
// edit's folder; a typed path containing "/" wins and is root-relative.
function resolveTypedPath(value: string, contextDir: string): string {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed.includes("/")) return trimmed;
  return contextDir ? `${contextDir}/${trimmed}` : trimmed;
}

export function editorTitle(path: string, label?: string): string {
  const tab = parseTab(path);
  return TAB_KINDS[tab.kind].explorerTitle(tab, label);
}

// Depth indent with guide lines (one per ancestor level). A level is as wide
// as a glyph, so a child's icon starts under its parent's name, and its line
// runs under the parent's chevron.
function IndentGuides({ depth }: { depth: number }) {
  return (
    <>
      {Array.from({ length: depth }, (_, i) => (
        <span key={i} aria-hidden className="ml-1.5 h-7 w-[9px] shrink-0 border-l border-line/60" />
      ))}
    </>
  );
}

const TREE_ROW_HEIGHT = 28;
const TREE_VIRTUALIZATION_THRESHOLD = 200;
const TREE_VIRTUAL_OVERSCAN = 12;
const TREE_INITIAL_WINDOW_SIZE = 64;

function rowPathOfTab(tab: string | null): string | null {
  if (tab === null) return null;
  const parsed = parseTab(tab);
  if (parsed.kind === "collection") return parsed.collectionPath;
  if (parsed.kind === "site") return parsed.siteRoot;
  return TAB_KINDS[parsed.kind].virtual ? null : tab;
}

function rangeAroundIndex(index: number, itemCount: number): VirtualRange {
  const halfWindow = Math.floor(TREE_INITIAL_WINDOW_SIZE / 2);
  const start = Math.max(0, Math.min(index - halfWindow, itemCount - TREE_INITIAL_WINDOW_SIZE));
  return { start, end: Math.min(itemCount, start + TREE_INITIAL_WINDOW_SIZE) };
}

// A rename, move or delete, in a version, that reaches files the version does
// not track: what it would change, and the change to run once the person agrees.
type AskNotVersioned = {
  workspaceId: string;
  action: "delete" | "rename" | "move";
  sources: string[];
  paths: string[];
  go: () => void;
};

const NOT_VERSIONED_ICON = { delete: Trash2, rename: PenLine, move: FolderInput } as const;

// Moves main refused because the folders holding access rules above them
// differ: what to ask, and the moves to run once the person agrees.
type AskAccessChange = {
  workspaceId: string;
  moves: Array<{ fromPath: string; toPath: string }>;
  go: () => void;
};

// main finds which folders above an item hold a rule but compares no rules,
// so the words say the rules will apply, not that access will change.
function accessChangeConfirmText(moves: AskAccessChange["moves"]): {
  title: string;
  body: string;
} {
  const [move] = moves;
  if (moves.length !== 1 || !move) {
    return {
      title: `Move ${moves.length} items?`,
      body: "They will follow the access rules where they land, which may change who can see them. People who could read them may keep a copy.",
    };
  }
  const name = basenameOf(move.fromPath);
  const into = dirnameOf(move.toPath);
  const from = dirnameOf(move.fromPath);
  const keep = "People who could read it may keep a copy.";
  if (into)
    return {
      title: `Move ${name} into ${basenameOf(into)}?`,
      body: `It will follow the access rules for ${basenameOf(into)}, which may change who can see it. ${keep}`,
    };
  return {
    title: `Move ${name} out of ${basenameOf(from)}?`,
    body: `It will no longer follow the access rules for ${basenameOf(from)}, which may change who can see it. ${keep}`,
  };
}

// Memoized row: primitives + stable callbacks only, so a selection change
// re-renders the rows whose state changed, not the whole tree. Exported for
// the states page, which shows it in each of its states.
export const TreeRow = memo(function TreeRow(props: {
  row: VisibleRow;
  // The engine lists this folder as a collection, so a row click opens its
  // views. Exposed as data-collection so tests can gate on the state before
  // clicking.
  collection: boolean;
  app: boolean;
  detail?: string;
  tableName?: string;
  preloadPath?: string;
  objectIcon?: string | undefined;
  // In the selection, for aria-selected.
  selected: boolean;
  // In a selection an action would act on that is not just the open file.
  picked: boolean;
  // Another row already marks this tab or the current file selection.
  markedElsewhere?: boolean;
  active: boolean;
  tabbable: boolean;
  dropPreview: RowDropPreview | null;
  // A move just put it here, so it washes once.
  landed?: boolean;
  // The row can be dragged to move it. Absent means it can.
  movable?: boolean;
  registerRef: (path: string, el: HTMLButtonElement | null) => void;
  onRowFocus: (path: string) => void;
  onRowPointed?: (path: string, collection: boolean) => void;
  onRowClick: (path: string, event: MouseEvent) => void;
  onMiddleOpen?: (row: VisibleRow) => void;
  onRowChevronClick: (path: string, event: MouseEvent) => void;
  onRowContextMenu: (path: string, event: MouseEvent) => void;
  onRowDragStart: (path: string, event: DragEvent) => void;
  onRowDragOver: (path: string, event: DragEvent) => void;
  onRowDrop: (path: string, event: DragEvent) => void;
  onRowDragLeave: () => void;
  onRowDragEnd: () => void;
}) {
  const { row } = props;
  const name = row.isFolder ? basenameOf(row.fullPath) : fileDisplayName(row.fullPath);
  const labelTitle =
    props.tableName && props.tableName !== name ? `${name} — ${props.tableName}` : name;
  // An App or Collection is one thing in the tree, so its folder carries the
  // marks of the files inside it.
  const rollup = props.app || props.collection;
  // A closed shared note whose edits wait for the server: the pending-share
  // mark, and its words in the row's name and tooltip.
  const pendingShare = usePendingShareMark(row.fullPath, !row.isFolder, rollup);
  // In a version, a file it does not track. Main and every version share its
  // one copy, so the row is dimmed and says so. A folder holding such files
  // says so without dimming, as the rest of it is versioned.
  const notVersioned = useNotVersionedMark(row.fullPath, !row.isFolder, rollup);
  const dimmed = notVersioned && !row.isFolder;
  const glyphClass = props.dropPreview ? "" : glyphTone(props.picked || props.active);
  const openEdge = props.active && !props.dropPreview && (props.markedElsewhere || props.app);
  const canOpen = props.onMiddleOpen && (!row.isFolder || props.collection || props.app);
  // The view's code loads while the pointer travels to the click.
  const preloadView = () => {
    if (props.preloadPath) props.onRowPointed?.(props.preloadPath, false);
    else if (props.collection || !row.isFolder)
      props.onRowPointed?.(row.fullPath, props.collection);
  };
  return (
    <li role="none" className="px-1">
      <button
        type="button"
        role="treeitem"
        data-testid="tree-row"
        data-path={row.fullPath}
        data-kind={row.isFolder ? "folder" : "file"}
        data-collection={props.collection ? "true" : undefined}
        data-app={props.app ? "true" : undefined}
        data-drop-state={props.dropPreview?.kind}
        aria-level={row.depth + 1}
        aria-posinset={row.positionInSet}
        aria-setsize={row.setSize}
        aria-selected={props.selected}
        // The whole name, read once, though MiddleCutName draws it in two
        // parts. The tooltip shows what a cut row hides.
        aria-label={
          pendingShare
            ? `${name}, ${SAVE_STATE["pending-share"].label}`
            : notVersioned
              ? `${name}, ${NOT_VERSIONED}`
              : props.detail
                ? `${name}, ${props.detail}`
                : name
        }
        title={
          pendingShare
            ? `${labelTitle}\n${SAVE_STATE["pending-share"].label}. ${SAVE_STATE["pending-share"].title}`
            : notVersioned
              ? `${labelTitle}\n${row.isFolder ? NOT_VERSIONED_INSIDE_TITLE : `${NOT_VERSIONED}. ${NOT_VERSIONED_TITLE}`}`
              : labelTitle
        }
        data-state={pendingShare ? "pending-share" : undefined}
        data-not-versioned={notVersioned ? "true" : undefined}
        {...(row.isFolder ? { "aria-expanded": row.isExpanded } : {})}
        tabIndex={props.tabbable ? 0 : -1}
        ref={(el) => props.registerRef(row.fullPath, el)}
        draggable={props.movable !== false}
        onPointerEnter={preloadView}
        onFocus={() => {
          preloadView();
          props.onRowFocus(row.fullPath);
        }}
        onClick={(event) => props.onRowClick(row.fullPath, event)}
        {...middleClick(canOpen ? () => props.onMiddleOpen?.(row) : undefined)}
        onContextMenu={(event) => props.onRowContextMenu(row.fullPath, event)}
        onDragStart={(event) => props.onRowDragStart(row.fullPath, event)}
        onDragOver={(event) => props.onRowDragOver(row.fullPath, event)}
        onDrop={(event) => props.onRowDrop(row.fullPath, event)}
        onDragLeave={props.onRowDragLeave}
        onDragEnd={props.onRowDragEnd}
        style={{ height: TREE_ROW_HEIGHT }}
        className={`relative flex w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors duration-75 dohc-focus-row ${
          props.dropPreview
            ? dropFill(props.dropPreview)
            : props.picked
              ? `bg-selected text-ink${props.active ? " font-medium" : ""}`
              : props.active
                ? openEdge
                  ? "font-medium text-ink hover:bg-hover"
                  : "bg-selected font-medium text-ink"
                : dimmed
                  ? "text-subtle hover:bg-hover hover:text-muted"
                  : "text-muted hover:bg-hover hover:text-ink"
        }${props.landed && !props.dropPreview && !props.picked && !props.active ? " dohc-target-flash" : ""}`}
      >
        {openEdge ? (
          <span
            aria-hidden
            data-testid="tree-row-open-edge"
            className="absolute bottom-1.5 left-0.5 top-1.5 rounded-full border-l-2 border-accent forced-colors:border-[Highlight]"
          />
        ) : null}
        <IndentGuides depth={row.depth} />
        {row.isFolder ? (
          <>
            {/* Its own click target: on a collection folder the ROW opens the
                views, so the chevron is what still expands in place. A span,
                not a button — buttons cannot nest. */}
            <span
              data-testid="tree-row-chevron"
              onClick={(event) => props.onRowChevronClick(row.fullPath, event)}
              className="-ml-1 grid size-5 shrink-0 place-items-center rounded transition-colors hover:bg-hover"
            >
              <ChevronRight
                size={12}
                aria-hidden
                className={`shrink-0 ${CHEVRON_TONE} transition-transform ${row.isExpanded ? "rotate-90" : ""}`}
              />
            </span>
            {props.app || props.collection ? (
              <ObjectGlyph
                kind={props.app ? "app" : "collection"}
                icon={props.objectIcon}
                size={GLYPH_SIZE}
                className={glyphClass}
              />
            ) : row.isExpanded ? (
              <FolderOpen size={GLYPH_SIZE} aria-hidden className={`shrink-0 ${glyphClass}`} />
            ) : (
              <Folder size={GLYPH_SIZE} aria-hidden className={`shrink-0 ${glyphClass}`} />
            )}
          </>
        ) : (
          <>
            <span aria-hidden className="-ml-1 w-5 shrink-0" />
            <FileGlyph
              kind={listedFileKind(row.fullPath, row.kind)}
              icon={row.icon}
              size={GLYPH_SIZE}
              className={dimmed && !props.dropPreview ? `${glyphClass} opacity-60` : glyphClass}
            />
          </>
        )}
        <MiddleCutName name={name} />
        {props.detail && !notVersioned ? (
          <span aria-hidden className="shrink-0 text-[11px] text-subtle">
            {props.detail}
          </span>
        ) : null}
        {notVersioned && !pendingShare ? (
          <span
            aria-hidden
            data-testid="tree-row-not-versioned"
            className="shrink-0 text-[12px] text-subtle"
          >
            {NOT_VERSIONED}
          </span>
        ) : null}
        {pendingShare ? (
          <span
            aria-hidden
            data-testid="tree-row-pending-share"
            className="ml-auto size-2 shrink-0 rounded-full border-[1.5px] border-current text-subtle"
          />
        ) : null}
      </button>
    </li>
  );
});

let editIdCounter = 0;

function nextChangeId(): string {
  editIdCounter += 1;
  return `pending-${editIdCounter}`;
}

// The context menu that is open: what was right-clicked, where, whether a
// key opened it, and the entries main returned for it. `many` is the
// selection it acts on, when the row is one of two or more selected rows.
type IconPickerTarget =
  | { kind: "app"; path: string }
  | { kind: "document-collection"; path: string }
  | { kind: "data-collection"; path: string; datasetId: string; tableId: string };

type OpenMenu = {
  id: number;
  workspaceId: string;
  surface: ExplorerMenuSurface;
  kind: "file" | "folder" | "root";
  path?: string;
  many?: string[];
  iconTarget?: IconPickerTarget;
  pinPath?: string;
  // Set when the menu opened on an App row in the Apps section: Rename edits
  // the app's title in dohc.json instead of moving its source folder on disk.
  appTitleRename?: true;
  at: { x: number; y: number };
  keyboard: boolean;
  // The renderer's own rows, above main's: what opens the object.
  lead: MenuEntry[];
  entries: ExplorerMenuEntry[];
  origin: HTMLElement | null;
};

// The keys the tree itself answers, shown beside the rows that run the same action.
function explorerMenuShortcut(
  id: ExplorerMenuCommand,
): { label: string; keys: string } | undefined {
  const platform = window.dohcDesktop?.platform;
  if (id === "rename") return shortcutHint("explorer-rename", platform);
  if (id === "delete") return shortcutHint("explorer-delete", platform);
  return undefined;
}

const MENU_ICONS: Record<ExplorerMenuCommand, ReactNode> = {
  "new-file": renderCommandIcon("file-plus"),
  "new-folder": renderCommandIcon("folder-plus"),
  "new-collection": renderCommandIcon("collection"),
  "import-files": renderCommandIcon("upload"),
  "export-zip": renderCommandIcon("download"),
  share: renderCommandIcon("share"),
  "copy-path": <Copy size={14} aria-hidden />,
  "open-externally": renderCommandIcon("folder-open"),
  "refresh-share-mount": renderCommandIcon("refresh"),
  rename: <Pencil size={14} aria-hidden />,
  "set-icon": <Smile size={14} aria-hidden />,
  pin: <Pin size={14} aria-hidden />,
  unpin: <PinOff size={14} aria-hidden />,
  "show-history": <History size={14} aria-hidden />,
  delete: <Trash2 size={14} aria-hidden />,
  "unmount-share": <Unlink size={14} aria-hidden />,
};

// The Menu rows for the entries main returned, in main's order and words,
// each with its command's icon, the palette's where it has one. A row that
// removes something reads in the danger color. Exported for the states page,
// which draws the same rows.
export function explorerMenuItems(
  entries: readonly ExplorerMenuEntry[],
  pick: (id: ExplorerMenuCommand) => void,
): MenuEntry[] {
  return entries.map((entry) => {
    if (entry.kind === "separator") return MENU_SEPARATOR;
    const shortcut = explorerMenuShortcut(entry.id);
    return {
      id: entry.id,
      label: entry.label,
      testId: `explorer-menu-item-${entry.id}`,
      icon: MENU_ICONS[entry.id],
      ...(entry.id === "delete" || entry.id === "unmount-share" ? { danger: true } : {}),
      ...(shortcut ? { shortcut } : {}),
      onSelect: () => pick(entry.id),
    };
  });
}

// Room for the longest label main returns, "Remove share from workspace",
// beside its icon.
export const EXPLORER_MENU_WIDTH = 256;

// Renames, moves and deletes are History operations; creates are not.
function undoableKind(change: PendingTreeChange): change is RecordedTreeChange["change"] {
  return change.kind !== "create-file" && change.kind !== "create-folder";
}

// What a rename, move or delete answers about its History operation.
type OperationAnswer = Pick<
  MoveWorkspacePathResult & DeleteWorkspacePathResult,
  "operationId" | "undo"
> &
  Partial<Pick<DeleteWorkspacePathResult, "trashed">>;

// A change main recorded as a History operation, which its notice can undo.
function recordedChange(
  change: RecordedTreeChange["change"],
  result: OperationAnswer | undefined,
): RecordedTreeChange | null {
  if (!result?.operationId) return null;
  const undo = result.undo;
  return {
    change,
    operationId: result.operationId,
    undoable: undo?.available === true,
    ...(undo?.available === false ? { noUndo: undo.reason } : {}),
    ...(result.trashed === undefined ? {} : { trashed: result.trashed }),
  };
}

// Whether a contextmenu event is the browser's own for the Menu key or
// Shift+F10, which already opened the menu. Answers true once.
function fromMenuKey(keyboardMenu: { current: boolean }): boolean {
  const keyed = keyboardMenu.current;
  keyboardMenu.current = false;
  return keyed;
}

// An Undo main refused, or finished only in part. A person reads `words`.
// The message is main's own text, which Copy keeps when the words differ.
class UndoRefusedError extends Error {
  // `livePage` is the page this computer owns live, when that refused it.
  // `mayHaveRun` is false only when main named what refused it before any change.
  constructor(
    reason: string,
    readonly retry: boolean,
    readonly words = reason,
    readonly livePage?: string,
    readonly mayHaveRun = true,
  ) {
    super(reason);
    this.name = "UndoRefusedError";
  }
}

// Memoized like TreeRow and for the same reason: the workspace shell re-renders
// on every lane commit, and with a stabilized prop set (the shell's side of the
// contract) the whole tree bails instead of reconciling per row.
export const Explorer = memo(function Explorer(props: ExplorerProps) {
  const {
    workspaceId,
    onRefresh,
    onError,
    onNotice,
    onShareIntent,
    onBeginChanges,
    onPathsChanged,
    onSetFolderExpanded,
    onToggleFolder,
    onOpenFile,
    onOpenCollection,
    onTogglePin,
    onOpenBeside,
    revealPaths,
    onRevealed,
  } = props;
  const activeTab =
    props.editorGroups.find((group) => group.id === props.activeEditorGroup)?.activeTab ?? null;
  const [pending, setPending] = useState<AnsweredTreeChange[]>([]);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [editValue, setEditValue] = useState("");
  const [rawSelection, setSelection] = useState<ReadonlySet<string>>(new Set());
  const [anchorPath, setAnchorPath] = useState<string | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const anchorPathRef = useRef(anchorPath);
  anchorPathRef.current = anchorPath;
  // Same ref-mirror idiom: rows keep their memoized callbacks when the
  // collection set refreshes.
  const collectionFoldersRef = useRef(props.collectionFolders);
  collectionFoldersRef.current = props.collectionFolders;
  const appFoldersRef = useRef(props.appFolders);
  appFoldersRef.current = props.appFolders;
  // A folder that holds one dataset's only Collection opens that Collection.
  const dataCollectionByFolder = useMemo(() => {
    const counts = new Map<string, number>();
    const entries = new Map<string, DataCollection>();
    for (const entry of props.dataCollections ?? []) {
      if (!entry.datasetPath) continue;
      const folder = dirnameOf(entry.datasetPath);
      if (!folder || props.appFolders?.has(folder) || props.collectionFolders.has(folder)) continue;
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
      entries.set(folder, entry);
    }
    const single = new Map<string, DataCollection>();
    for (const [folder, entry] of entries) {
      if (counts.get(folder) === 1) single.set(folder, entry);
    }
    return single;
  }, [props.appFolders, props.collectionFolders, props.dataCollections]);
  const dataCollectionByFolderRef = useRef(dataCollectionByFolder);
  dataCollectionByFolderRef.current = dataCollectionByFolder;
  const activeRow = useMemo(() => {
    if (activeTab === null) return null;
    const parsed = parseTab(activeTab);
    if (parsed.kind === "transactionalCollection") {
      const folder = dirnameOf(parsed.datasetPath);
      const single = folder ? dataCollectionByFolder.get(folder) : undefined;
      return single &&
        single.datasetPath === parsed.datasetPath &&
        single.tableId === parsed.tableId
        ? folder
        : null;
    }
    return rowPathOfTab(activeTab);
  }, [activeTab, dataCollectionByFolder]);
  // The tab a folder opens as an object, an App or a Collection, or null for
  // a plain folder.
  const objectTab = useCallback((path: string): string | null => {
    if (appFoldersRef.current?.has(path)) return siteTabPath(path);
    if (collectionFoldersRef.current.has(path)) return collectionTabPath(path);
    const table = dataCollectionByFolderRef.current.get(path);
    return table?.datasetPath
      ? transactionalCollectionTabPath(table.datasetPath, table.tableId)
      : null;
  }, []);
  const onOpenDataCollection = props.onOpenDataCollection;
  // Opens the folder's object, and says whether it had one. The chevron and
  // arrow keys still expand the folder in place.
  const openObject = useCallback(
    (path: string): boolean => {
      if (appFoldersRef.current?.has(path)) onOpenFile(siteTabPath(path));
      else if (collectionFoldersRef.current.has(path)) onOpenCollection(path);
      else {
        const table = dataCollectionByFolderRef.current.get(path);
        if (!table?.datasetPath || !onOpenDataCollection) return false;
        onOpenDataCollection(table.datasetPath, table.tableId);
      }
      return true;
    },
    [onOpenFile, onOpenCollection, onOpenDataCollection],
  );
  const [dropPreview, setDropPreview] = useState<DropPreview | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  const notVersionedMarks = useContext(NotVersionedMarks);
  // One question at a time. A change refused while another waits queues
  // behind it, so neither is lost; the same change asked again does not.
  const [notVersionedAsks, setNotVersionedAsks] = useState<AskNotVersioned[]>([]);
  // As with the menu, a question asked in one workspace never shows in the next.
  if (notVersionedAsks.some((ask) => ask.workspaceId !== workspaceId)) {
    setNotVersionedAsks((asks) => asks.filter((ask) => ask.workspaceId === workspaceId));
  }
  const askNotVersioned = notVersionedAsks[0] ?? null;
  const [accessAsk, setAccessAsk] = useState<AskAccessChange | null>(null);
  if (accessAsk && accessAsk.workspaceId !== workspaceId) setAccessAsk(null);
  const queueNotVersioned = useCallback(
    (ask: AskNotVersioned) =>
      setNotVersionedAsks((asks) =>
        asks.some(
          (queued) =>
            queued.action === ask.action && queued.sources.join("\n") === ask.sources.join("\n"),
        )
          ? asks
          : [...asks, ask],
      ),
    [],
  );
  const answerNotVersioned = useCallback(() => setNotVersionedAsks((asks) => asks.slice(1)), []);
  const [appRename, setAppRename] = useState<{ workspaceId: string; root: string } | null>(null);
  if (appRename && appRename.workspaceId !== workspaceId) setAppRename(null);
  const appRenameRoot = appRename?.workspaceId === workspaceId ? appRename.root : null;
  const saveAppName = useCallback(
    (root: string, name: string) => {
      const save = () =>
        writeAppConfig({
          workspaceId,
          root,
          key: "title",
          value: name,
          listed: fileByPathRef.current.has(root === "." ? "dohc.json" : `${root}/dohc.json`),
        }).catch((cause: unknown) =>
          onError(ipcErrorMessage(cause, "dohc could not rename the app."), cause, save),
        );
      void save();
    },
    [onError, workspaceId],
  );
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  // The newest menu request is the only one that may open; closing the menu
  // or leaving the workspace retires it.
  const menuRequests = useRequestSequence([workspaceId]);
  // Closed while rendering, not in an effect: a menu opened in one workspace
  // must never draw, or run a pick, in the next.
  if (menu && menu.workspaceId !== workspaceId) setMenu(null);
  // Set when the Menu key or Shift+F10 opened the menu. The browser may
  // follow those keys with its own contextmenu event, which must not open a
  // second menu at the pointer.
  const keyboardMenu = useRef(false);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusPath = useRef<string | null>(null);
  const fileTreeRef = useRef<HTMLElement>(null);
  const renameFocus = useRef<{ from: string; to: string } | null>(null);
  useFocusSurface(fileTreeRef, () => {
    const paths = renameFocus.current;
    renameFocus.current = null;
    return paths
      ? (rowRefs.current.get(paths.to) ?? rowRefs.current.get(paths.from) ?? null)
      : null;
  });
  const workspaceTreeRef = useRef<HTMLUListElement>(null);
  // The Collections band above the tree, whose height moves the tree's rows.
  const bandRef = useRef<HTMLDivElement>(null);
  const [virtualRange, setVirtualRange] = useState<VirtualRange>({
    start: 0,
    end: TREE_INITIAL_WINDOW_SIZE,
  });
  const editInputRef = useRef<HTMLInputElement>(null);
  // One commit per edit session: Enter/Escape unmount the input, whose blur
  // fires with a stale closure — without this latch the edit would commit
  // twice (and the second rename would fail on the now-missing source).
  const editDone = useRef(false);
  const [editPending, setEditPending] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const editErrorRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (editError) editErrorRef.current?.scrollIntoView({ block: "nearest" });
  }, [editError]);
  // Internal drag state: HTML5 DnD dataTransfer is unreadable during
  // dragover, so the dragged selection rides in a ref for the whole gesture.
  const dragSources = useRef<DragSource[] | null>(null);
  // A picked row inside a dragged folder is dragged too, though only the folder moves.
  const draggedRows = useRef<ReadonlySet<string>>(new Set());
  // Keep the actual drag-origin element mounted while Chromium owns the
  // gesture. A virtualized source that disappears during auto-scroll does not
  // receive dragend, which can otherwise leave a stale internal move armed.
  const [dragOriginPath, setDragOriginPath] = useState<string | null>(null);
  const hoverExpandTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Prune pending changes a listing has settled. `unsettled` below leaves
  // them out from the render that shows that listing.
  const { listingRequest } = props;
  useEffect(() => {
    setPending((current) => {
      const next = current.filter((change) => !pendingTreeChangeSettled(change, listingRequest));
      return next.length === current.length ? current : next;
    });
  }, [listingRequest]);

  // A drag abandoned mid-hover must not expand a folder after unmount.
  useEffect(
    () => () => {
      if (hoverExpandTimer.current) clearTimeout(hoverExpandTimer.current);
    },
    [],
  );

  // The same array while no change settles, so a listing that changes
  // nothing keeps the tree.
  const unsettled = useMemo(() => {
    const next = pending.filter((change) => !pendingTreeChangeSettled(change, listingRequest));
    return next.length === pending.length ? pending : next;
  }, [pending, listingRequest]);
  // A new page's folder shows while the page is open and unwritten, so a
  // folder an admin names in a joined workspace is in the tree at once,
  // before its first page makes it. Closing the page takes it away. The
  // folders are one key, so switching tabs does not rebuild the tree.
  const newPageFolders = useMemo(
    () =>
      [
        ...new Set(
          props.editorGroups.flatMap((group) =>
            group.tabs.flatMap((tab) => {
              const parsed = parseTab(tab.path);
              return parsed.kind === "newPage" && parsed.folder !== "" ? [parsed.folder] : [];
            }),
          ),
        ),
      ].join("\n"),
    [props.editorGroups],
  );
  // The open new pages' tabs, as one key for the same reason.
  const newPageTabs = useMemo(
    () =>
      [...new Set(props.editorGroups.flatMap((group) => group.tabs.map((tab) => tab.path)))]
        .filter((path) => parseTab(path).kind === "newPage")
        .join("\n"),
    [props.editorGroups],
  );
  const projected = useMemo(() => {
    const listed = applyPendingTreeMoves(props.files, props.folders, unsettled);
    const waiting =
      newPageFolders === ""
        ? []
        : newPageFolders.split("\n").filter((folder) => !listed.folders.includes(folder));
    return waiting.length === 0
      ? listed
      : { files: listed.files, folders: [...listed.folders, ...waiting] };
  }, [props.files, props.folders, unsettled, newPageFolders]);

  const fileByPath = useMemo(() => {
    const map = new Map<string, WorkspaceFileEntry>();
    for (const file of projected.files) map.set(file.path, file);
    return map;
  }, [projected.files]);
  const fileByPathRef = useRef(fileByPath);
  fileByPathRef.current = fileByPath;
  const folderPathSet = useMemo(() => new Set(projected.folders), [projected]);

  const collectionIcons = useMemo(() => {
    const icons = new Map<string, string>();
    for (const folder of props.collectionFolders) {
      const icon =
        fileByPath.get(`${folder}/collection.yaml`)?.icon ?? props.folderIcons?.get(folder);
      if (icon) icons.set(folder, icon);
    }
    return icons;
  }, [props.collectionFolders, props.folderIcons, fileByPath]);
  const collectionsRefusal = props.collectionsRefusal ?? null;
  const detectedApps = useMemo<readonly SitePackageInfo[]>(
    () => (props.apps?.state.status === "ready" ? props.apps.state.apps : []),
    [props.apps?.state],
  );
  const partitionedCollections = useMemo(
    () =>
      partitionCollectionsByApp(
        props.dataCollections ?? [],
        props.collectionFolders,
        detectedApps,
        {
          includeShareApps: Boolean(props.shareView),
          collectionIcons,
        },
      ),
    [
      props.dataCollections,
      props.collectionFolders,
      detectedApps,
      props.shareView,
      collectionIcons,
    ],
  );

  const listedWithApp = useMemo(() => {
    if (
      activeTab === null ||
      activeRow === null ||
      (!dataCollectionByFolder.has(activeRow) && !props.collectionFolders.has(activeRow))
    )
      return false;
    for (const rows of partitionedCollections.byApp.values()) {
      if (rows.some((row) => row.open === activeTab)) return true;
    }
    return false;
  }, [
    activeRow,
    activeTab,
    partitionedCollections.byApp,
    dataCollectionByFolder,
    props.collectionFolders,
  ]);

  const expandedSet = useMemo(() => new Set(props.expandedFolders), [props.expandedFolders]);
  const expandedSetRef = useRef(expandedSet);
  expandedSetRef.current = expandedSet;

  // Standalone Collections that cannot appear as a single folder row in Files
  // (broken or share-omitted datasets, workspace-root datasets, multi-table
  // folders, or unlisted/archived data Collections) show in the fallback strip.
  const unplacedCollections = useMemo(
    () =>
      partitionedCollections.standalone.filter((row) => {
        if (row.unavailable || !row.menu) return true;
        const folder = row.menu.path;
        if (!folderPathSet.has(folder)) return true;
        if (row.menu.dataCollection) {
          const single = dataCollectionByFolder.get(folder);
          return !single || single.tableId !== row.menu.dataCollection.tableId;
        }
        return !props.collectionFolders.has(folder);
      }),
    [
      dataCollectionByFolder,
      folderPathSet,
      partitionedCollections.standalone,
      props.collectionFolders,
    ],
  );

  const tree = useMemo(
    () => buildTree(projected.files, projected.folders),
    [projected.files, projected.folders],
  );
  const visiblePathSet = useMemo(() => {
    const paths = new Set<string>();
    const walk = (node: TreeNode) => {
      for (const child of node.children) {
        paths.add(child.fullPath);
        if (child.file === null) walk(child);
      }
    };
    walk(tree);
    return paths;
  }, [tree]);
  const visiblePathSetRef = useRef(visiblePathSet);
  visiblePathSetRef.current = visiblePathSet;
  // Close an open Files context menu if any of its targets disappeared from
  // the visible tree (e.g. app discovery classified a selected folder as a
  // hidden backing folder while a bulk menu was open).
  if (
    menu &&
    menu.surface === "files" &&
    (menu.many ?? (menu.path !== undefined ? [menu.path] : [])).some(
      (target) => !visiblePathSet.has(target),
    )
  ) {
    menuRequests.next();
    setMenu(null);
  }
  // Intersect selection with visible tree paths synchronously during render so
  // hiding backing folders can never leave hidden paths in Delete or Drag.
  const selection = useMemo(() => {
    for (const path of rawSelection) {
      if (!visiblePathSet.has(path)) {
        return new Set([...rawSelection].filter((p) => visiblePathSet.has(p)));
      }
    }
    return rawSelection;
  }, [rawSelection, visiblePathSet]);
  // Row-callback mirror, synced during render (idempotent, so a repeated
  // render commits the same value). The row callbacks read this instead of
  // depending on the state: a selection change re-renders only the rows whose
  // flags changed, not every row via new callback identities.
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  const rows = useMemo(() => {
    const out: VisibleRow[] = [];
    const walk = (node: TreeNode, depth: number, parentPath: string | null) => {
      for (const [childIndex, child] of node.children.entries()) {
        const isFolder = child.file === null;
        const isExpanded = isFolder && expandedSet.has(child.fullPath);
        out.push({
          fullPath: child.fullPath,
          isFolder,
          isExpanded,
          depth,
          parentPath,
          kind: child.file?.kind ?? null,
          positionInSet: childIndex + 1,
          setSize: node.children.length,
          ...(child.file?.icon ? { icon: child.file.icon } : {}),
        });
        if (isFolder && isExpanded) walk(child, depth + 1, child.fullPath);
      }
    };
    walk(tree, 0, null);
    return out;
  }, [tree, expandedSet]);
  // Same mirror as selectionRef: rows already re-render when the tree changes
  // (their row objects are rebuilt), so nothing is lost by keeping them out of
  // the click callback's identity.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const renderItems = useMemo<TreeRenderItem[]>(() => {
    const items: TreeRenderItem[] = [];
    // An open new page shows where its file will go until it is written.
    const newPagesIn = (folder: string, depth: number) => {
      for (const key of newPageTabs.split("\n")) {
        const tab = parseTab(key);
        if (tab.kind === "newPage" && tab.folder === folder)
          items.push({ kind: "new-page", key, depth, folder });
      }
    };
    if (editing?.mode === "create" && editing.parentPath === "") {
      items.push({ kind: "edit", key: "edit-row", depth: 0 });
    }
    newPagesIn("", 0);
    for (const row of rows) {
      if (editing?.mode === "rename" && editing.path === row.fullPath) {
        items.push({ kind: "edit", key: "edit-row", depth: row.depth });
      } else {
        items.push({ kind: "row", key: row.fullPath, row });
      }
      if (
        editing?.mode === "create" &&
        editing.parentPath !== "" &&
        editing.parentPath === row.fullPath
      ) {
        items.push({ kind: "edit", key: "edit-row", depth: row.depth + 1 });
      }
      if (row.isExpanded) newPagesIn(row.fullPath, row.depth + 1);
    }
    return items;
  }, [editing, newPageTabs, rows]);

  const renderIndexByPath = useMemo(() => {
    const indexes = new Map<string, number>();
    for (const [index, item] of renderItems.entries()) {
      if (item.kind === "row") indexes.set(item.row.fullPath, index);
    }
    return indexes;
  }, [renderItems]);

  const tabbablePath = useMemo(() => {
    if (focusedPath && renderIndexByPath.has(focusedPath)) return focusedPath;
    for (const path of renderIndexByPath.keys()) {
      if (selection.has(path)) return path;
    }
    return renderIndexByPath.keys().next().value ?? null;
  }, [focusedPath, renderIndexByPath, selection]);

  const virtualized = renderItems.length > TREE_VIRTUALIZATION_THRESHOLD;

  const updateVirtualRange = useCallback(() => {
    if (!virtualized) return;
    const container = fileTreeRef.current;
    const list = workspaceTreeRef.current;
    if (!container || !list) return;

    const containerRect = container.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    const listTop = listRect.top - containerRect.top + container.scrollTop;
    const viewportTop = Math.max(0, container.scrollTop - listTop);
    const firstVisible = Math.min(
      renderItems.length - 1,
      Math.floor(viewportTop / TREE_ROW_HEIGHT),
    );
    const visibleCount = Math.max(1, Math.ceil(container.clientHeight / TREE_ROW_HEIGHT));
    const next = {
      start: Math.max(0, firstVisible - TREE_VIRTUAL_OVERSCAN),
      end: Math.min(renderItems.length, firstVisible + visibleCount + TREE_VIRTUAL_OVERSCAN),
    };
    setVirtualRange((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    );
  }, [renderItems.length, virtualized]);

  useLayoutEffect(() => {
    updateVirtualRange();
  }, [updateVirtualRange]);

  // The Collections band can grow or shrink above the tree, which moves
  // every row, so it is measured with the scroller.
  useEffect(() => {
    const container = fileTreeRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateVirtualRange);
    observer.observe(container);
    if (bandRef.current) observer.observe(bandRef.current);
    return () => observer.disconnect();
  }, [updateVirtualRange]);

  const isFolderPath = useCallback((path: string) => folderPathSet.has(path), [folderPathSet]);

  // A path removed or hidden (such as hiding backing folders) leaves the
  // selection, so the count, drag, and Delete name only visible rows.
  useEffect(() => {
    setSelection((current) => {
      const kept = [...current].filter((path) => visiblePathSet.has(path));
      return kept.length === current.size ? current : new Set(kept);
    });
    setAnchorPath((current) => (current && !visiblePathSet.has(current) ? null : current));
    setFocusedPath((current) => (current && !visiblePathSet.has(current) ? null : current));
  }, [visiblePathSet]);

  const registerRef = useCallback((path: string, el: HTMLButtonElement | null) => {
    if (el) rowRefs.current.set(path, el);
    else rowRefs.current.delete(path);
  }, []);

  // A row reached without taking focus only scrolls into view.
  const pendingTakesFocus = useRef(true);
  const focusRow = useCallback(
    (path: string, take = true) => {
      if (take) setFocusedPath(path);
      const element = rowRefs.current.get(path);
      if (element) {
        pendingFocusPath.current = null;
        if (take) element.focus();
        else {
          element.scrollIntoView({ block: "nearest" });
          updateVirtualRange();
        }
        return;
      }
      pendingFocusPath.current = path;
      pendingTakesFocus.current = take;
      const index = renderIndexByPath.get(path);
      if (index !== undefined) {
        setVirtualRange(rangeAroundIndex(index, renderItems.length));
      }
    },
    [renderIndexByPath, renderItems.length, updateVirtualRange],
  );

  useLayoutEffect(() => {
    const path = pendingFocusPath.current;
    const take = pendingTakesFocus.current;
    if (!path || (take && path !== focusedPath)) return;
    const element = rowRefs.current.get(path);
    if (!element) return;
    pendingFocusPath.current = null;
    if (take) element.focus();
    else element.scrollIntoView({ block: "nearest" });
  }, [focusedPath, virtualRange]);

  // A written page's tab becomes its file's before a listing has the file,
  // so its row waits as a create until a listing asked for after that.
  const bornBefore = useRef(props.bornPages);
  useLayoutEffect(() => {
    const born = [...(props.bornPages?.keys() ?? [])].filter(
      (path) => !bornBefore.current?.has(path) && !fileByPathRef.current.has(path),
    );
    bornBefore.current = props.bornPages;
    if (born.length === 0) return;
    const listing = onRefresh();
    const creates = born.map((path) => ({
      id: `born:${path}`,
      kind: "create-file" as const,
      path,
    }));
    setPending((current) => [...current, ...creates.map((change) => ({ ...change, listing }))]);
  }, [onRefresh, props.bornPages]);
  // The active new page's row, then its file's once written, scrolls into
  // view once. A written file goes by its page, as a later page can take the
  // same name.
  const shownPages = useRef(new Set<string>());
  useLayoutEffect(() => {
    const item = renderItems.find((candidate) => candidate.key === activeTab);
    const once = item?.kind === "new-page" ? item.key : props.bornPages?.get(item?.key ?? "")?.id;
    if (!item || !once || shownPages.current.has(once)) return;
    shownPages.current.add(once);
    if (item.kind === "row") {
      focusRow(item.key, false);
      return;
    }
    fileTreeRef.current
      ?.querySelector(`[data-new-page="${item.key}"]`)
      ?.scrollIntoView({ block: "nearest" });
    // Mounts the rows around it before paint, not after the scroll event.
    updateVirtualRange();
  }, [activeTab, focusRow, props.bornPages, renderItems, updateVirtualRange]);
  // New page in a folder shows the folder, so the page's row shows in it.
  const newPageIn = useCallback(
    (dir: string) => {
      for (const folder of dir ? [...ancestorsOf(dir), dir] : []) onSetFolderExpanded(folder, true);
      props.onNewPage(dir);
    },
    [onSetFolderExpanded, props.onNewPage],
  );

  const beginCreateFolder = useCallback(
    (parentPath: string) => {
      // beginPending auto-expands the target dir (old FileTree behavior) so
      // the editbox is actually visible.
      if (parentPath) {
        for (const ancestor of [...ancestorsOf(parentPath), parentPath]) {
          onSetFolderExpanded(ancestor, true);
        }
      }
      setEditValue("");
      setEditError(null);
      editDone.current = false;
      setEditPending(false);
      setEditing({ mode: "create", parentPath });
    },
    [onSetFolderExpanded],
  );

  const creationParentPath = useCallback(() => {
    const selectedPath = selection.size === 1 ? [...selection][0] : null;
    const target =
      focusedPath ??
      selectedPath ??
      (activeTab && !TAB_KINDS[parseTab(activeTab).kind].virtual ? activeTab : null);
    if (!target) return "";
    if (isFolderPath(target)) {
      return dataCollectionByFolderRef.current.has(target) ? dirnameOf(target) : target;
    }
    return dirnameOf(target);
  }, [activeTab, focusedPath, isFolderPath, selection]);

  const changes = props.changes !== false;
  // Renames in the tree. A rename from a Collections row opens the folders
  // above its row first, so the edit has a row to take.
  const beginRename = useCallback(
    (path: string, isFolder: boolean) => {
      if (!changes) return;
      for (const ancestor of ancestorsOf(path))
        if (!expandedSet.has(ancestor)) onSetFolderExpanded(ancestor, true);
      setEditValue(basenameOf(path));
      setEditError(null);
      editDone.current = false;
      setEditPending(false);
      setEditing({ mode: "rename", path, isFolder });
    },
    [changes, expandedSet, onSetFolderExpanded],
  );

  useEffect(() => {
    if (props.newFolderRequest !== null) beginCreateFolder("");
    // Re-arm on each request id; the id is the dependency on purpose.
  }, [props.newFolderRequest, beginCreateFolder]);

  useEffect(() => {
    if (editing) {
      editInputRef.current?.focus();
      if (editing.mode === "rename" && !editing.isFolder) {
        // Select the basename, not the extension (rename ergonomics).
        const dot = editValue.lastIndexOf(".");
        editInputRef.current?.setSelectionRange(0, dot > 0 ? dot : editValue.length);
      } else {
        editInputRef.current?.select();
      }
    }
    // Only when the editing TARGET changes — not per keystroke.
  }, [editing]);

  // Optimistic op runner: stage pending changes, run the IPCs, roll back the
  // failures (with a visible error), re-project shell paths for successes,
  // and ask for a listing, which settles the successes. Hands `answered`
  // each success with what its IPC returned, including a Try again's.
  // `failed` reports a failure in the caller's own words instead.
  // `mayHaveRun` says a failure may still have changed paths, such as an
  // Undo whose reply was lost, so drafts settle as they do after a change.
  const runChanges = useCallback(
    async function runChangesOnce<Result>(
      changes: PendingTreeChange[],
      run: (
        change: PendingTreeChange,
        confirmed: boolean,
        accessConfirmed: boolean,
      ) => Promise<Result>,
      options: {
        // The person agreed to change files the active version does not track.
        confirmed?: boolean;
        // The person agreed that these moves may change who can see the items.
        accessConfirmed?: boolean;
        afterBegin?: () => void;
        failed?: (change: PendingTreeChange, cause: unknown) => void;
        mayHaveRun?: (cause: unknown) => boolean;
        answered?: (succeeded: { change: PendingTreeChange; result: Result }[]) => void;
        // What a refused file change did, for its live-page words.
        action?: "move" | "rename";
      } = {},
    ): Promise<{ change: PendingTreeChange; result: Result }[]> {
      if (changes.length === 0) return [];
      const action = options.action ?? "move";
      // Land the stable active draft and drain queued collection writes
      // before paths move underneath them. The operation cannot preserve
      // text or values this begin rejected.
      let operation: TreeChangeOperation | null = null;
      try {
        operation = (await onBeginChanges?.()) ?? null;
      } catch (cause) {
        onError(ipcErrorMessage(cause, "dohc could not change these files."), cause);
        return [];
      } finally {
        options.afterBegin?.();
      }
      const succeeded: { change: PendingTreeChange; result: Result }[] = [];
      // A page live editing can refuse to delete leaves the tree only once
      // its delete succeeds, so a refusal never takes it out and back.
      const afterRun = (change: PendingTreeChange) =>
        change.kind === "delete-file" && liveDocumentKindForPath(change.path) !== null;
      try {
        setPending((current) => [...current, ...changes.filter((change) => !afterRun(change))]);
        // The rest still go when some fail, and the failures report once.
        const failed: Array<{
          change: PendingTreeChange;
          cause: unknown;
          livePage?: LivePageRefused;
          again?: () => void;
        }> = [];
        // Changes main refused because they reach files the version does not
        // track. They ask once, together, and run again if the person agrees.
        const unversioned: Array<{ change: PendingTreeChange; paths: string[] }> = [];
        // Moves main refused because they may change who can see an item.
        // They too ask once, together.
        const accessChanged: PendingTreeChange[] = [];
        let mayHaveRun = false;
        for (const change of changes) {
          try {
            const result = await run(
              change,
              options.confirmed === true,
              options.accessConfirmed === true,
            );
            if (afterRun(change)) setPending((current) => [...current, change]);
            succeeded.push({ change, result });
          } catch (cause) {
            setPending((current) => current.filter((entry) => entry.id !== change.id));
            const notVersioned = options.confirmed ? null : notVersionedPaths(cause);
            if (notVersioned?.length) {
              unversioned.push({ change, paths: notVersioned });
              continue;
            }
            if (!options.accessConfirmed && accessChangeWarning(cause)) {
              accessChanged.push(change);
              continue;
            }
            if (options.mayHaveRun?.(cause)) mayHaveRun = true;
            if (options.failed) {
              options.failed(change, cause);
              continue;
            }
            // A move onto a page this computer owns live is refused for that page.
            const replaced =
              change.kind === "file" &&
              readError(cause).title === livePageTitle(change.toPath, "replace");
            const livePage: LivePageRefused | undefined = !isLivePageOwnedRefusal(cause)
              ? undefined
              : change.kind === "file"
                ? replaced
                  ? { path: change.toPath, action: "replace" }
                  : { path: change.fromPath, action }
                : change.kind === "delete-file"
                  ? { path: change.path, action: "delete" }
                  : undefined;
            // Try again reruns a change refused for live editing, but not one
            // refused while History is off. It reruns any other failed move as
            // it was asked.
            const refused = isLiveEditingRefusal(cause);
            const isMove = change.kind === "file" || change.kind === "folder";
            const rerun = () =>
              void runChangesOnce([{ ...change, id: nextChangeId() }], run, {
                answered: options.answered,
                action,
                confirmed: options.confirmed,
                accessConfirmed: options.accessConfirmed,
              });
            const again =
              isLiveFolderRefusal(cause) || livePage
                ? rerun
                : !refused && isMove
                  ? rerun
                  : undefined;
            failed.push({
              change,
              cause,
              ...(livePage ? { livePage } : {}),
              ...(again ? { again } : {}),
            });
          }
        }
        if (unversioned.length > 0) {
          const asked = unversioned.map(({ change }) => change);
          queueNotVersioned({
            workspaceId,
            action: asked.every(({ kind }) => kind === "delete-file" || kind === "delete-folder")
              ? "delete"
              : action,
            sources: asked.map(sourcePath),
            paths: [...new Set(unversioned.flatMap(({ paths }) => paths))],
            go: () =>
              void runChangesOnce(
                asked.map((change) => ({ ...change, id: nextChangeId() })),
                run,
                { ...options, confirmed: true },
              ),
          });
        }
        if (accessChanged.length > 0) {
          const moves = accessChanged.map((change) => ({
            fromPath: sourcePath(change),
            toPath: "toPath" in change ? change.toPath : sourcePath(change),
          }));
          const go = () =>
            void runChangesOnce(
              accessChanged.map((change) => ({ ...change, id: nextChangeId() })),
              run,
              { ...options, accessConfirmed: true },
            );
          // A move asked after Not versioned joins the question still waiting,
          // so one answer runs both.
          setAccessAsk((waiting) =>
            waiting?.workspaceId === workspaceId
              ? {
                  workspaceId,
                  moves: [...waiting.moves, ...moves],
                  go: () => {
                    waiting.go();
                    go();
                  },
                }
              : { workspaceId, moves, go },
          );
        }
        // Pages live editing refused report together, with the way to Live
        // documents. Each folder it refused reports alone, so its notice keeps
        // that way too. Any other failures report together apart from them.
        const live = failed.filter(
          ({ livePage }) => livePage?.action === "delete" || livePage?.action === "move",
        );
        const folders = failed.filter(
          (entry) => !live.includes(entry) && isLiveFolderRefusal(entry.cause),
        );
        const rest = failed.filter((entry) => !live.includes(entry) && !folders.includes(entry));
        for (const group of [live, ...folders.map((entry) => [entry]), rest]) {
          const [first] = group;
          if (!first) continue;
          const verb = group.every(
            ({ change }) => change.kind === "delete-file" || change.kind === "delete-folder",
          )
            ? "delete"
            : "move";
          if (group.length === 1) {
            // A row that failed beside others names itself, since the rest went.
            const message =
              group === rest && changes.length > 1
                ? [
                    `dohc could not ${verb} ${namedList([sourcePath(first.change)])}.`,
                    ipcErrorMessage(first.cause, ""),
                  ]
                    .filter(Boolean)
                    .join(" ")
                : ipcErrorMessage(first.cause, "dohc could not change these files.");
            onError(message, first.cause, first.again, first.change, first.livePage);
            continue;
          }
          const names = group.map(({ change, livePage }) =>
            livePage && "path" in livePage ? livePage.path : sourcePath(change),
          );
          const retried = group
            .filter((entry) => entry.again)
            .map(({ change }) => ({ ...change, id: nextChangeId() }));
          // The reason, when every failure gives the same one.
          const reasons = new Set(group.map(({ cause }) => ipcErrorMessage(cause, "")));
          const reason = reasons.size === 1 ? [...reasons][0]! : "";
          onError(
            [`dohc could not ${verb} ${namedList(names)}.`, reason].filter(Boolean).join(" "),
            first.cause,
            retried.length > 0
              ? () =>
                  void runChangesOnce(retried, run, {
                    answered: options.answered,
                    action,
                    confirmed: options.confirmed,
                    accessConfirmed: options.accessConfirmed,
                  })
              : undefined,
            group.map(({ change }) => change),
            group === live ? { paths: names, action: verb } : undefined,
          );
        }
        const changedExistingPath =
          mayHaveRun ||
          succeeded.some(
            ({ change }) => change.kind !== "create-file" && change.kind !== "create-folder",
          );
        try {
          await operation?.settle(changedExistingPath ? { captureOnFailure: true } : undefined);
        } catch (cause) {
          // The disk change already completed. Surface the settlement error,
          // then project the successful paths so the shell matches storage.
          onError(
            ipcErrorMessage(cause, "dohc changed these files, but could not confirm the change."),
            cause,
          );
        }
        if (succeeded.length > 0) onPathsChanged(succeeded.map(({ change }) => change));
        const listing = onRefresh();
        const answered = new Set(succeeded.map(({ change }) => change.id));
        setPending((current) =>
          current.map((change) => (answered.has(change.id) ? { ...change, listing } : change)),
        );
      } finally {
        // Cell edits resume only after the successful paths are projected,
        // so nothing can enqueue against a path this operation just changed.
        operation?.release();
      }
      options.answered?.(succeeded);
      return succeeded;
    },
    [onBeginChanges, onError, onPathsChanged, onRefresh, queueNotVersioned, workspaceId],
  );

  // Undo runs as a tree change of its own: drafts settle first, the row
  // moves back at once, and tabs follow it back. A refusal keeps its row in
  // Notices with Try again. The shell runs it only while its workspace is
  // open, so it still works after the side panel unmounts the Explorer.
  const undoChanges = useCallback(
    (recorded: readonly RecordedTreeChange[]): void => {
      const byChange = new Map<string, RecordedTreeChange>();
      const inverse = recorded.map((entry): PendingTreeChange => {
        const id = nextChangeId();
        byChange.set(id, entry);
        const { change } = entry;
        if ("path" in change) {
          return {
            id,
            kind: change.kind === "delete-folder" ? "create-folder" : "create-file",
            path: change.path,
          };
        }
        return { id, kind: change.kind, fromPath: change.toPath, toPath: change.fromPath };
      });
      void runChanges(
        inverse,
        async (change) => {
          const entry = byChange.get(change.id)!;
          const result = await bridge().undoHistoryOperation({
            workspaceId,
            operationId: entry.operationId,
          });
          if (!result.ok) {
            throw new UndoRefusedError(
              result.reason,
              true,
              undoRefusedNotice(entry.change, result.refusal),
              result.refusal.code === "live-page-owned" ? result.refusal.path : undefined,
              result.refusal.code === "unexplained",
            );
          }
          const reasons = result.remaining.map((left) => left.reason).join(" ");
          // A move whose row went back is undone even when other pages keep
          // their links, so tabs follow the row and the links report alone.
          const moved =
            "fromPath" in entry.change ? [entry.change.fromPath, entry.change.toPath] : [];
          if (result.remaining.some((left) => moved.length === 0 || withinMove(left.path, moved))) {
            throw new UndoRefusedError(
              reasons,
              result.remaining.some((left) => left.retry),
            );
          }
          if (reasons) onError(reasons);
          // The change is undone, so it no longer waits for a listing.
          setPending((current) => current.filter((pending) => pending.id !== entry.change.id));
          return entry;
        },
        {
          // A lost reply reads as refused, though the Undo may have run.
          mayHaveRun: (cause) => !(cause instanceof UndoRefusedError) || cause.mayHaveRun,
          failed: (change, cause) => {
            const entry = byChange.get(change.id)!;
            const refused = cause instanceof UndoRefusedError;
            const report = [
              refused
                ? cause.words
                : ipcErrorMessage(cause, `dohc could not undo the ${operationWord(entry.change)}.`),
              refused && cause.words === cause.message ? undefined : cause,
              !refused || cause.retry ? () => undoChanges([entry]) : undefined,
            ] as const;
            // A page this computer owns live also offers Live documents.
            if (refused && cause.livePage !== undefined)
              onError(...report, undefined, { path: cause.livePage, action: "undo" });
            else onError(...report);
          },
        },
      ).then((succeeded) => {
        if (succeeded.length > 0) onNotice(undoneNotice(succeeded.map(({ result }) => result)));
      });
    },
    [onError, onNotice, runChanges, workspaceId],
  );

  // The tree's latest change, while main can still undo it. Older ones stay
  // with their notices: main refuses an older rename of a file renamed since.
  const undoable = useRef<(() => void) | null>(null);
  // A finished rename, move or delete says so, with Undo while main can
  // reverse every change in it. Results that are not History operations,
  // such as a share view's, say nothing new.
  const announce = useCallback(
    (done: { change: PendingTreeChange; result: OperationAnswer | undefined }[]) => {
      const recorded = done.flatMap(({ change, result }) => {
        if (!undoableKind(change)) return [];
        const entry = recordedChange(change, result);
        return entry ? [entry] : [];
      });
      if (recorded.length === 0) return;
      const notice = doneNotice(recorded);
      if (!notice.undoable) {
        undoable.current = null;
        onNotice(notice.message);
        return;
      }
      // The notice's Undo and ⌘Z undo the change once, and either ends the notice.
      let used = false;
      const undo = () => {
        if (used) return;
        used = true;
        if (undoable.current === undo) undoable.current = null;
        dismiss?.();
        undoChanges(recorded);
      };
      undoable.current = undo;
      const dismiss = onNotice(notice.message, undo);
    },
    [onNotice, undoChanges],
  );

  // ⌘Z and Edit > Undo in the tree undo its last rename, move, or delete.
  useEffect(() => {
    const tree = fileTreeRef.current;
    if (!tree) return;
    return onEditHistory(tree, (command) => {
      const undo = command === "undo" ? undoable.current : null;
      undo?.();
      return undo !== null;
    });
  }, []);

  // In a version, a change that reaches files it does not track asks first,
  // since those files have one copy and the change happens in Main too.
  const askedNotVersioned = useCallback(
    (
      action: AskNotVersioned["action"],
      sources: string[],
      confirmed: boolean,
      go: () => void,
    ): boolean => {
      if (confirmed) return false;
      const paths = notVersionedMarks.under(sources);
      if (paths.length === 0) return false;
      queueNotVersioned({ workspaceId, action, sources, paths, go });
      return true;
    },
    [notVersionedMarks, queueNotVersioned, workspaceId],
  );

  // A Collections row's Show in workspace asks for a reveal of its own, and so
  // does a move that lands; the shell's comes in revealPaths.
  const [ownReveal, setOwnReveal] = useState<readonly string[] | null>(null);
  const quietReveal = useRef<readonly string[] | null>(null);
  // A move lands where it went: its folders open, the first moved row comes
  // into view, and every moved row washes once.
  const [landed, setLanded] = useState<ReadonlySet<string>>(() => new Set());
  const landedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(landedTimer.current), []);
  const land = useCallback(
    (done: { change: PendingTreeChange }[]) => {
      const paths = done.flatMap(({ change }) => ("toPath" in change ? [change.toPath] : []));
      if (paths.length === 0) return;
      for (const path of paths)
        for (const ancestor of ancestorsOf(path)) onSetFolderExpanded(ancestor, true);
      setLanded(new Set(paths));
      clearTimeout(landedTimer.current);
      landedTimer.current = setTimeout(() => setLanded(new Set()), TARGET_FLASH_MS);
      quietReveal.current = paths;
      setOwnReveal(paths);
    },
    [onSetFolderExpanded],
  );

  const performMoves = useCallback(
    function performMovesAs(sources: DragSource[], targetDir: string, confirmed = false) {
      const changes: PendingTreeChange[] = [];
      for (const source of sources) {
        const action = planDrop(source, { parentDir: targetDir });
        if (action.kind === "noop") continue;
        changes.push({
          id: nextChangeId(),
          kind: source.kind,
          fromPath: action.fromPath,
          toPath: action.toPath,
        });
      }
      if (
        askedNotVersioned("move", changes.map(sourcePath), confirmed, () =>
          performMovesAs(sources, targetDir, true),
        )
      )
        return;
      if (changes.length > 0) setSelection(new Set());
      void runChanges(
        changes,
        (change, confirmedRun, accessConfirmedRun) =>
          change.kind === "file" || change.kind === "folder"
            ? bridge().moveWorkspacePath({
                workspaceId,
                fromPath: change.fromPath,
                toPath: change.toPath,
                ...(confirmedRun ? { confirmNotVersioned: true as const } : {}),
                ...(accessConfirmedRun ? { confirmAccessChange: true as const } : {}),
              })
            : Promise.resolve(undefined),
        {
          answered: (done) => {
            announce(done);
            land(done);
          },
          confirmed,
        },
      );
    },
    [announce, askedNotVersioned, land, runChanges, workspaceId],
  );

  const commitRename = useCallback(
    function commitRenameAs(
      edit: Extract<EditingState, { mode: "rename" }>,
      value: string,
      confirmed = false,
    ) {
      const { path, isFolder } = edit;
      const typed = resolveTypedPath(value, dirnameOf(path));
      const toPath = typed && !isFolder ? withRenameDefault(path, typed) : typed;
      if (!toPath || toPath === path) {
        setEditing(null);
        return;
      }
      if (askedNotVersioned("rename", [path], confirmed, () => commitRenameAs(edit, value, true))) {
        setEditing((current) => (current === edit ? null : current));
        return;
      }
      void runChanges(
        [
          {
            id: nextChangeId(),
            kind: isFolder ? "folder" : "file",
            fromPath: path,
            toPath,
          },
        ],
        async (_change, confirmedRun, accessConfirmedRun) => {
          try {
            return await bridge().moveWorkspacePath({
              workspaceId,
              fromPath: path,
              toPath,
              ...(confirmedRun ? { confirmNotVersioned: true as const } : {}),
              ...(accessConfirmedRun ? { confirmAccessChange: true as const } : {}),
            });
          } catch (cause) {
            if (document.activeElement === rowRefs.current.get(toPath)) {
              renameFocus.current = { from: toPath, to: path };
            }
            throw cause;
          }
        },
        // Remove this input in the same commit that stages the renamed row.
        {
          afterBegin: () => setEditing((current) => (current === edit ? null : current)),
          answered: announce,
          action: "rename",
          confirmed,
        },
      );
    },
    [announce, askedNotVersioned, runChanges, workspaceId],
  );

  const startsWithPage = props.creates !== undefined;
  const commitCreateFolder = useCallback(
    (parentPath: string, value: string) => {
      const path = resolveTypedPath(value, parentPath);
      setEditing(null);
      if (!path) return;
      for (const ancestor of ancestorsOf(path)) onSetFolderExpanded(ancestor, true);
      onSetFolderExpanded(path, true);
      const change: PendingTreeChange = { id: nextChangeId(), kind: "create-folder", path };
      if (startsWithPage) {
        props.onNewPage(path);
        return;
      }
      void runChanges([change], async () => {
        await bridge().createWorkspaceFolder({ workspaceId, relativePath: path });
      });
    },
    [runChanges, workspaceId, onSetFolderExpanded, startsWithPage, props.onNewPage],
  );

  const performDeletes = useCallback(
    function performDeletesAs(paths: string[], confirmed = false) {
      if (askedNotVersioned("delete", paths, confirmed, () => performDeletesAs(paths, true)))
        return;
      const changes: PendingTreeChange[] = paths.map((path) => ({
        id: nextChangeId(),
        kind: isFolderPath(path) ? "delete-folder" : "delete-file",
        path,
      }));
      setSelection(new Set());
      void runChanges(
        changes,
        (change, confirmedRun) =>
          "path" in change
            ? bridge().deleteWorkspacePath({
                workspaceId,
                relativePath: change.path,
                ...(confirmedRun ? { confirmNotVersioned: true as const } : {}),
              })
            : Promise.resolve(undefined),
        { answered: announce, confirmed },
      );
    },
    [announce, askedNotVersioned, runChanges, workspaceId, isFolderPath],
  );

  // A delete goes to the trash with a recovery record, so it runs at once
  // and its notice offers Undo, one for every row it deleted. A share view's
  // delete has no trash and no Undo; it still asks first and names how the
  // change can be taken back. A selected folder carries its selected
  // contents, so neither the delete nor the dialog names them.
  const requestDelete = useCallback(
    (paths: string[]) => {
      if (!changes) return;
      const tops = topLevelPaths(paths);
      if (props.shareView) setConfirmDelete(tops);
      else performDeletes(tops);
    },
    [changes, performDeletes, props.shareView],
  );

  const exportZip = useCallback(
    (relativePath?: string) => {
      void bridge()
        .exportWorkspaceZip({ workspaceId, relativePath })
        .catch((cause) =>
          onError(ipcErrorMessage(cause, "dohc could not export this workspace."), cause),
        );
    },
    [onError, workspaceId],
  );

  // ---- selection + clicks ----

  const selectSingle = useCallback((path: string) => {
    pendingFocusPath.current = null;
    setSelection(new Set([path]));
    setAnchorPath(path);
    setFocusedPath(path);
  }, []);

  // A selection that is only the open file goes when another editor becomes
  // active, so the tree marks nothing for a page it does not list. A
  // selection made on purpose, of other rows, stays.
  const [selectionTab, setSelectionTab] = useState(activeRow);
  if (selectionTab !== activeRow) {
    setSelectionTab(activeRow);
    if (selectionTab !== null && selection.size === 1 && selection.has(selectionTab)) {
      setSelection(new Set());
    }
  }
  const selectionIsOpenFile =
    activeRow !== null && selection.size === 1 && selection.has(activeRow);

  const reveal = revealPaths ?? ownReveal;
  useEffect(() => {
    if (!reveal) return;
    // A landing move neither selects nor takes focus from outside the tree.
    const quiet = reveal === quietReveal.current;
    const done = () => {
      setOwnReveal(null);
      onRevealed?.();
    };
    // A path the tree does not list never gets a row; drop the request so it
    // cannot take focus later when that path appears.
    if (!reveal.some((path) => fileByPath.has(path) || isFolderPath(path))) {
      done();
      return;
    }
    const shown = reveal.filter((path) => renderIndexByPath.has(path));
    if (shown.length === 0) return;
    const first = shown.reduce((a, b) =>
      renderIndexByPath.get(a)! <= renderIndexByPath.get(b)! ? a : b,
    );
    const focus = document.activeElement;
    if (!quiet) {
      setSelection(new Set(shown));
      setAnchorPath(first);
    }
    focusRow(first, !quiet || focus === document.body || !!fileTreeRef.current?.contains(focus));
    done();
  }, [fileByPath, focusRow, isFolderPath, onRevealed, renderIndexByPath, reveal]);

  // Selects these paths in the tree, opening the folders that hold them.
  const showInTree = useCallback(
    (paths: readonly string[]) => {
      for (const path of paths)
        for (const ancestor of ancestorsOf(path)) onSetFolderExpanded(ancestor, true);
      setOwnReveal(paths);
    },
    [onSetFolderExpanded],
  );

  // A tab path from Pinned or Collections, opened as the tree would open it.
  const openTabPath = useCallback(
    (path: string) => {
      const tab = parseTab(path);
      if (tab.kind === "collection" && tab.collectionPath !== null)
        onOpenCollection(tab.collectionPath);
      else if (tab.kind === "transactionalCollection")
        onOpenDataCollection?.(tab.datasetPath, tab.tableId);
      else onOpenFile(path);
    },
    [onOpenCollection, onOpenDataCollection, onOpenFile],
  );

  const appsState = props.apps?.state;
  const pinnedAppDetails = props.apps?.pinnedAppDetails;
  const pinnedAppsProp = props.apps?.pinnedApps;
  const pinnedLookup = useMemo<HomeLookup>(() => {
    const ready = appsState?.status === "ready" && appsState.workspaceId === workspaceId;
    const apps = new Map<string, { title: string; icon?: string; missing?: boolean }>(
      ready ? appsState.apps.map((app) => [app.root, { title: app.title, icon: app.icon }]) : [],
    );
    for (const detail of pinnedAppDetails ?? []) {
      if (!apps.has(detail.root)) {
        apps.set(detail.root, {
          title: detail.label,
          ...(detail.missing || ready ? { missing: true } : {}),
        });
      }
    }
    if (ready) {
      for (const root of [
        ...(pinnedAppsProp ?? []),
        ...props.pinned.flatMap((pin) => {
          const parsed = appRootFromPin(pin);
          return parsed === null ? [] : [parsed];
        }),
      ]) {
        if (!apps.has(root)) {
          apps.set(root, {
            title: root === "." || root === "" ? "Workspace" : basenameOf(root),
            missing: true,
          });
        }
      }
    }
    return {
      files: fileByPath,
      folders: folderPathSet,
      collectionFolders: props.collectionFolders,
      apps,
      dataCollections: props.dataCollections ?? [],
    };
  }, [
    appsState,
    fileByPath,
    folderPathSet,
    pinnedAppDetails,
    pinnedAppsProp,
    props.collectionFolders,
    props.dataCollections,
    props.pinned,
    workspaceId,
  ]);
  const pinned = useMemo(
    () => pinnedRows(props.apps?.pinnedApps ?? [], props.pinned, pinnedLookup),
    [pinnedLookup, props.apps?.pinnedApps, props.pinned],
  );
  const pinnedAppRows = useMemo(() => pinned.filter((row) => row.glyph?.glyph === "app"), [pinned]);
  const pinnedNonApps = useMemo(() => pinned.filter((row) => row.glyph?.glyph !== "app"), [pinned]);
  // A pinned folder opens nothing, so it shows its row in the tree, open.
  const openPinned = useCallback(
    (row: HomeRowModel) => {
      if (row.open !== null) openTabPath(row.open);
      else if (row.menu) {
        onSetFolderExpanded(row.menu.path, true);
        showInTree([row.menu.path]);
      }
    },
    [onSetFolderExpanded, openTabPath, showInTree],
  );
  const workspaceHeadingId = useId();

  const onRowClick = useCallback(
    (path: string, event: MouseEvent) => {
      pendingFocusPath.current = null;
      const rowList = rowsRef.current;
      const isFolder = rowList.find((row) => row.fullPath === path)?.isFolder ?? false;
      if (hasPrimaryModifier(event, window.dohcDesktop?.platform)) {
        setSelection((current) => {
          const next = new Set(current);
          if (next.has(path)) next.delete(path);
          else next.add(path);
          return next;
        });
        setAnchorPath(path);
        setFocusedPath(path);
        return;
      }
      const anchor = anchorPathRef.current;
      const range =
        event.shiftKey && anchor
          ? rangeBetween(
              rowList.map((row) => row.fullPath),
              anchor,
              path,
            )
          : null;
      if (range) {
        setSelection(new Set(range));
        setFocusedPath(path);
        return;
      }
      selectSingle(path);
      // An App, Collection or data folder opens its object. The chevron and
      // arrow keys still expand it in place.
      if (!isFolder) onOpenFile(path);
      else if (!openObject(path)) onToggleFolder(path);
    },
    [selectSingle, onOpenFile, onToggleFolder, openObject],
  );

  const onRowChevronClick = useCallback(
    (path: string, event: MouseEvent) => {
      event.stopPropagation();
      onToggleFolder(path);
    },
    [onToggleFolder],
  );

  // ---- context menu (main decides the entries, the Menu part draws them) ----

  // An App folder's pin can live in settings (pinnedApps) or legacy workspace
  // pins (root or siteTabPath); treat any of those spellings as pinned.
  const pinnedApps = props.apps?.pinnedApps;
  const isPinned = useCallback(
    (path: string) =>
      props.pinned.includes(path) ||
      (appFoldersRef.current?.has(path)
        ? (pinnedApps?.includes(path) ?? false) || props.pinned.includes(siteTabPath(path))
        : false),
    [pinnedApps, props.pinned],
  );

  // Ends when this Explorer shows another workspace or unmounts. A reveal's
  // failure from an earlier lifetime says nothing, even after the window
  // comes back to this workspace.
  const revealLifetime = useRequestSequence([workspaceId]);

  // Show in File Explorer. main checks the path is inside the workspace
  // before the OS sees it. A failure says so, and Try again repeats it.
  const revealPath = useCallback(
    function reveal(path: string) {
      const lifetime = revealLifetime.current();
      void bridge()
        .revealExplorerPath({ workspaceId, path })
        .catch((cause) => {
          if (!revealLifetime.isCurrent(lifetime)) return;
          const fileManager = fileManagerName(window.dohcDesktop?.platform);
          onError(
            withErrorWords(`dohc could not show ${basenameOf(path)} in ${fileManager}.`, cause),
            cause,
            () => {
              if (revealLifetime.isCurrent(lifetime)) reveal(path);
            },
          );
        });
    },
    [revealLifetime, onError, workspaceId],
  );

  const onMiddleOpen = useCallback(
    ({ fullPath: path, isFolder }: VisibleRow) => {
      if (!isFolder) onOpenFile(path);
      else openObject(path);
    },
    [onOpenFile, openObject],
  );
  const [iconPicker, setIconPicker] = useState<{
    workspaceId: string;
    target: IconPickerTarget;
    at: OpenMenu["at"];
    origin: HTMLElement | null;
  } | null>(null);
  const closeIconPicker = useCallback(() => setIconPicker(null), []);
  const saveObjectIcon = useCallback(
    (target: IconPickerTarget, icon: string | undefined) => {
      setIconPicker(null);
      const save = () => {
        const write =
          target.kind === "app"
            ? writeAppConfig({
                workspaceId,
                root: target.path,
                key: "icon",
                value: icon,
                listed: fileByPathRef.current.has(
                  target.path === "." ? "dohc.json" : `${target.path}/dohc.json`,
                ),
              })
            : target.kind === "document-collection"
              ? rewriteCollectionSchema({
                  workspaceId,
                  collectionPath: target.path,
                  mutate: (schema) => {
                    const { icon: _previous, ...rest } = schema;
                    return icon === undefined ? rest : { ...rest, icon };
                  },
                }).then((result) => {
                  if (result.status === "conflict")
                    throw new Error(
                      "This Collection changed while the icon was saving. Try again.",
                    );
                  if (result.status === "error")
                    throw new Error(result.detail ?? "dohc could not save the icon.");
                })
              : writeTableIcon({
                  workspaceId,
                  datasetId: target.datasetId,
                  tableId: target.tableId,
                  icon,
                  listed: fileByPathRef.current.has(
                    tableViewsPath(target.datasetId, target.tableId),
                  ),
                });
        return write.catch((cause: unknown) =>
          onError(ipcErrorMessage(cause, "dohc could not save the icon."), cause, save),
        );
      };
      void save();
    },
    [onError, workspaceId],
  );

  const openMenu = useCallback(
    (
      kind: OpenMenu["kind"],
      path: string | undefined,
      at: OpenMenu["at"],
      keyboard: boolean,
      surface: ExplorerMenuSurface,
      dataCollection?: { datasetId: string; datasetPath: string; tableId: string },
    ) => {
      const selected = selectionRef.current;
      const many =
        surface === "files" && path !== undefined && selected.size > 1 && selected.has(path)
          ? [...selected]
          : undefined;
      const singleData =
        !many &&
        !dataCollection &&
        kind === "folder" &&
        path !== undefined &&
        !appFoldersRef.current?.has(path) &&
        !collectionFoldersRef.current.has(path)
          ? dataCollectionByFolderRef.current.get(path)
          : undefined;
      const resolvedData =
        dataCollection ??
        (singleData?.datasetPath
          ? {
              datasetId: singleData.datasetId,
              datasetPath: singleData.datasetPath,
              tableId: singleData.tableId,
            }
          : undefined);
      const pinPath =
        !many && resolvedData
          ? transactionalCollectionTabPath(resolvedData.datasetPath, resolvedData.tableId)
          : undefined;
      const pinnedRow = many
        ? many.every(isPinned)
        : pinPath !== undefined
          ? isPinned(pinPath)
          : path !== undefined && isPinned(path);
      // What the row opens, as a tab: the file, or the folder's object.
      const opens =
        many || path === undefined
          ? null
          : (pinPath ?? (kind === "file" ? path : kind === "folder" ? objectTab(path) : null));
      const lead: MenuEntry[] = [];
      if (!many && kind === "folder" && path !== undefined && appFoldersRef.current?.has(path)) {
        lead.push({
          id: "show-source",
          label: "Show source",
          testId: "explorer-menu-item-show-source",
          icon: <Code2 size={14} aria-hidden />,
          onSelect: () => {
            if (!expandedSetRef.current.has(path)) onSetFolderExpanded(path, true);
            showInTree([path]);
          },
        });
      }
      if (opens !== null && onOpenBeside) {
        lead.push({
          id: "open-beside",
          label: "Open beside",
          testId: "explorer-menu-item-open-beside",
          icon: <Columns2 size={14} aria-hidden />,
          onSelect: () => onOpenBeside(opens),
        });
      }
      const request = menuRequests.next();
      const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      let menuObject: "app" | "collection" | "data-collection" | undefined;
      let iconTarget: IconPickerTarget | undefined;
      if (kind === "folder" && path !== undefined) {
        if (resolvedData) {
          menuObject = "data-collection";
          iconTarget = {
            kind: "data-collection",
            path,
            datasetId: resolvedData.datasetId,
            tableId: resolvedData.tableId,
          };
        } else if (appFoldersRef.current?.has(path)) {
          menuObject = "app";
          iconTarget = { kind: "app", path };
        } else if (collectionFoldersRef.current.has(path)) {
          menuObject = "collection";
          iconTarget = { kind: "document-collection", path };
        }
      }
      // Escape or a press anywhere before main answers retires this open, as
      // either would close the menu once drawn.
      const waiting = new AbortController();
      const retire = () => {
        if (menuRequests.isCurrent(request)) menuRequests.next();
      };
      window.addEventListener("pointerdown", retire, { capture: true, signal: waiting.signal });
      window.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Escape") retire();
        },
        { capture: true, signal: waiting.signal },
      );
      void bridge()
        .readExplorerMenu({
          workspaceId,
          ...(path !== undefined ? { path } : {}),
          kind,
          surface,
          pinned: pinnedRow,
          ...(many ? { count: many.length } : {}),
          ...(menuObject ? { object: menuObject } : {}),
        })
        .finally(() => waiting.abort())
        .then(
          (entries) => {
            if (!menuRequests.isCurrent(request) || entries.length === 0) return;
            if (
              surface === "files" &&
              (many ?? (path !== undefined ? [path] : [])).some(
                (target) => !visiblePathSetRef.current.has(target),
              )
            ) {
              return;
            }
            if (entries.some((entry) => entry.kind !== "separator" && entry.id === "share")) {
              onShareIntent?.();
            }
            setMenu({
              id: request,
              workspaceId,
              surface,
              kind,
              ...(path !== undefined ? { path } : {}),
              ...(many ? { many } : {}),
              ...(iconTarget ? { iconTarget } : {}),
              ...(pinPath ? { pinPath } : {}),
              ...(surface === "home-object" && menuObject === "app"
                ? { appTitleRename: true as const }
                : {}),
              at,
              keyboard,
              lead,
              entries,
              origin,
            });
          },
          (cause) => {
            if (menuRequests.isCurrent(request)) {
              onError(ipcErrorMessage(cause, "dohc could not open this menu."), cause);
            }
          },
        );
    },
    [
      isPinned,
      menuRequests,
      objectTab,
      onError,
      onOpenBeside,
      onSetFolderExpanded,
      onShareIntent,
      showInTree,
      workspaceId,
    ],
  );
  const onAppFolderMenu = useCallback(
    (root: string, at: { x: number; y: number }, keyboard: boolean) =>
      openMenu("folder", root, at, keyboard, "home-object"),
    [openMenu],
  );

  const closeMenu = useCallback(() => {
    menuRequests.next();
    setMenu(null);
  }, [menuRequests]);

  const runMenuCommand = useCallback(
    (
      kind: OpenMenu["kind"],
      path: string | undefined,
      many: string[] | undefined,
      command: ExplorerMenuCommand,
      at: OpenMenu["at"],
      origin: HTMLElement | null,
      iconTarget?: IconPickerTarget,
      pinPath?: string,
      appTitleRename?: true,
      surface?: ExplorerMenuSurface,
    ) => {
      if (
        surface === "files" &&
        (many ?? (path !== undefined ? [path] : [])).some(
          (target) => !visiblePathSetRef.current.has(target),
        )
      ) {
        return;
      }
      const targetDir =
        kind === "root" ? "" : kind === "folder" ? (path ?? "") : dirnameOf(path ?? "");
      switch (command) {
        case "new-file":
          newPageIn(targetDir);
          break;
        case "new-folder":
          beginCreateFolder(targetDir);
          break;
        case "new-collection":
          props.onNewCollection(targetDir);
          break;
        case "rename":
          if (path) {
            if (appTitleRename) {
              setAppRename({ workspaceId, root: path });
            } else {
              beginRename(path, kind === "folder");
            }
          }
          break;
        case "set-icon":
          if (!path) break;
          if (kind === "file") (props.onSetPageIcon ?? onOpenFile)(path);
          else if (iconTarget) setIconPicker({ workspaceId, target: iconTarget, at, origin });
          break;
        case "delete":
          if (path) requestDelete(many ?? [path]);
          break;
        case "pin":
        case "unpin":
          for (const target of many ?? (pinPath ? [pinPath] : path ? [path] : [])) {
            if (isPinned(target) !== (command === "pin")) onTogglePin(target);
          }
          break;
        case "export-zip":
          exportZip(kind === "root" ? undefined : path);
          break;
        case "import-files":
          props.onImportFiles(undefined, targetDir);
          break;
        case "share":
          if (path) props.onShare(path);
          break;
        case "show-history":
          if (path) props.onOpenFolderHistory?.(path);
          break;
        case "refresh-share-mount":
          props.onRefreshShareMounts();
          break;
        case "unmount-share":
          if (path) props.onUnmountShare(path);
          break;
        case "copy-path":
          if (path) void navigator.clipboard?.writeText(path);
          break;
        case "open-externally":
          if (path) revealPath(path);
          break;
      }
    },
    [
      workspaceId,
      onOpenFile,
      revealPath,
      beginCreateFolder,
      beginRename,
      requestDelete,
      isPinned,
      onTogglePin,
      exportZip,
      props.onImportFiles,
      props.onShare,
      props.onOpenFolderHistory,
      props.onRefreshShareMounts,
      props.onUnmountShare,
      props.onNewCollection,
      newPageIn,
      props.onSetPageIcon,
    ],
  );

  // A right-click focuses its row first, so the menu gives focus back to it.
  const onRowContextMenu = useCallback(
    (path: string, event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (fromMenuKey(keyboardMenu)) return;
      if (!selectionRef.current.has(path)) selectSingle(path);
      rowRefs.current.get(path)?.focus({ preventScroll: true });
      openMenu(
        isFolderPath(path) ? "folder" : "file",
        path,
        {
          x: event.clientX,
          y: event.clientY,
        },
        false,
        "files",
      );
    },
    [selectSingle, isFolderPath, openMenu],
  );

  // A Collections row's menu is main's for its folder, without the rows that
  // create inside it. The row leaves the tree's selection alone.
  const openBandMenu = useCallback(
    (row: HTMLElement, at: OpenMenu["at"], keyboard: boolean) => {
      const path = row.dataset.path;
      const kind = row.dataset.menuKind;
      if (path === undefined || (kind !== "file" && kind !== "folder")) return;
      const dataCollection =
        row.dataset.datasetId && row.dataset.datasetPath && row.dataset.tableId
          ? {
              datasetId: row.dataset.datasetId,
              datasetPath: row.dataset.datasetPath,
              tableId: row.dataset.tableId,
            }
          : undefined;
      const surface: ExplorerMenuSurface =
        row.dataset.menuObject === "true" ? "home-object" : "home";
      openMenu(kind, path, at, keyboard, surface, dataCollection);
    },
    [openMenu],
  );

  const onBandRowMenu = useCallback(
    (_row: HomeRowModel, event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (fromMenuKey(keyboardMenu)) return;
      if (event.currentTarget instanceof HTMLElement)
        openBandMenu(event.currentTarget, { x: event.clientX, y: event.clientY }, false);
    },
    [openBandMenu],
  );

  const onContainerContextMenu = useCallback(
    (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (fromMenuKey(keyboardMenu)) return;
      if (
        event.target instanceof Element &&
        event.target.closest("[data-explorer-section-header], [data-explorer-section]")
      )
        return;
      openMenu("root", undefined, { x: event.clientX, y: event.clientY }, false, "files");
    },
    [openMenu],
  );

  // The Menu key and Shift+F10 open the focused row's menu under the row,
  // or the workspace's menu when no row has one.
  const openMenuFromKeyboard = useCallback(
    (target: EventTarget) => {
      // A right-click presses a pointer before its contextmenu event; the
      // browser's event for these keys comes without one.
      if (!keyboardMenu.current) {
        keyboardMenu.current = true;
        window.addEventListener(
          "pointerdown",
          () => {
            keyboardMenu.current = false;
          },
          { capture: true, once: true },
        );
      }
      const band =
        target instanceof Element ? target.closest<HTMLElement>("[data-band-key]") : null;
      if (band) {
        // A row with its own menu, such as a Collection that can't open, opens
        // it itself. A row with no menu, such as a Collection a share leaves
        // out, opens none, as a right-click does.
        if (band.dataset.ownMenu !== undefined) return;
        const box = band.getBoundingClientRect();
        openBandMenu(band, { x: box.left, y: box.bottom }, true);
        return;
      }
      if (
        target instanceof Element &&
        target.closest("[data-explorer-section-header], [data-explorer-section]")
      )
        return;
      const row =
        target instanceof Element ? target.closest<HTMLElement>('[data-testid="tree-row"]') : null;
      const path = row?.dataset.path;
      if (row && path !== undefined) {
        const box = row.getBoundingClientRect();
        if (!selectionRef.current.has(path)) selectSingle(path);
        openMenu(
          isFolderPath(path) ? "folder" : "file",
          path,
          { x: box.left, y: box.bottom },
          true,
          "files",
        );
        return;
      }
      const box = fileTreeRef.current?.getBoundingClientRect();
      openMenu("root", undefined, { x: box?.left ?? 0, y: box?.top ?? 0 }, true, "files");
    },
    [selectSingle, isFolderPath, openBandMenu, openMenu],
  );

  // ---- drag and drop ----

  const onRowDragStart = useCallback(
    (path: string, event: DragEvent) => {
      const selected = selectionRef.current;
      const paths = selected.has(path) ? topLevelPaths(selected) : [path];
      draggedRows.current = selected.has(path) ? selected : new Set([path]);
      dragSources.current = paths.map((p) => ({
        path: p,
        kind: isFolderPath(p) ? "folder" : "file",
      }));
      setDragOriginPath(path);
      event.dataTransfer.effectAllowed = "move";
      // Some platforms require data for a drag to start.
      event.dataTransfer.setData("text/plain", paths.join("\n"));
    },
    [isFolderPath],
  );

  const clearDragPreview = useCallback(() => {
    setDropPreview(null);
    if (hoverExpandTimer.current) {
      clearTimeout(hoverExpandTimer.current);
      hoverExpandTimer.current = null;
    }
  }, []);

  const targetDirFor = useCallback(
    (path: string): string => (isFolderPath(path) ? path : dirnameOf(path)),
    [isFolderPath],
  );

  // A drag over a file lands in its folder, so that folder lights and is
  // named. Over a row being dragged, nothing lights or is said.
  const previewForDrop = useCallback(
    (event: DragEvent, dir: string, over: string | null): DropPreview | null => {
      // Nothing moves or imports here, so no row or folder takes a drop.
      if (!changes) return null;
      const place = dir === "" ? "Files" : basenameOf(dir);
      const sources = dragSources.current;
      if (!sources) {
        return externalDragHasFiles(event)
          ? { dir, kind: "copy", words: `Import to ${place}` }
          : null;
      }
      if (over !== null && draggedRows.current.has(over)) return null;
      const actions = sources.map((source) => planDrop(source, { parentDir: dir }));
      const moving = actions.filter((action) => action.kind !== "noop").length;
      if (moving > 0) {
        const words = moving === 1 ? `Move to ${place}` : `Move ${moving} items to ${place}`;
        return { dir, kind: "move", words };
      }
      const inside = actions.some(
        (action) => action.kind === "noop" && action.reason === "inside-itself",
      );
      return {
        dir,
        kind: "blocked",
        words: inside ? "A folder can't go inside itself" : `Already in ${place}`,
      };
    },
    [changes],
  );

  // The words sit below and right of the pointer, so they never cover the
  // row aimed at, and above or left of it where the window ends.
  const dropWords = useRef<HTMLDivElement | null>(null);
  const pointerAt = useRef({ x: 0, y: 0 });
  const placeDropWords = useCallback((element: HTMLDivElement | null = dropWords.current) => {
    dropWords.current = element;
    if (!element) return;
    const { x, y } = pointerAt.current;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const beside = x + 14 + width > window.innerWidth ? x - 14 - width : x + 14;
    const left = Math.max(8, Math.min(beside, window.innerWidth - 8 - width));
    const top = y + 20 + height > window.innerHeight ? y - 8 - height : y + 20;
    element.style.transform = `translate(${left}px, ${top}px)`;
  }, []);
  useLayoutEffect(() => placeDropWords(), [placeDropWords, dropPreview?.words]);

  const showDropPreview = useCallback(
    (event: DragEvent, preview: DropPreview | null) => {
      if (preview) event.preventDefault();
      event.dataTransfer.dropEffect =
        !preview || preview.kind === "blocked" ? "none" : preview.kind === "copy" ? "copy" : "move";
      pointerAt.current = { x: event.clientX, y: event.clientY };
      placeDropWords();
      setDropPreview((current) =>
        current?.dir === preview?.dir &&
        current?.kind === preview?.kind &&
        current?.words === preview?.words
          ? current
          : preview,
      );
    },
    [placeDropWords],
  );

  const onRowDragOver = useCallback(
    (path: string, event: DragEvent) => {
      event.stopPropagation();
      const preview = previewForDrop(event, targetDirFor(path), path);
      showDropPreview(event, preview);
      // Auto-expand a collapsed folder under a hovering drag.
      if (preview && preview.kind !== "blocked" && isFolderPath(path) && !expandedSet.has(path)) {
        if (hoverExpandTimer.current) clearTimeout(hoverExpandTimer.current);
        hoverExpandTimer.current = setTimeout(() => {
          onSetFolderExpanded(path, true);
        }, 600);
      }
    },
    [targetDirFor, previewForDrop, isFolderPath, showDropPreview, expandedSet, onSetFolderExpanded],
  );

  const onRowDragLeave = useCallback(() => {
    if (hoverExpandTimer.current) {
      clearTimeout(hoverExpandTimer.current);
      hoverExpandTimer.current = null;
    }
  }, []);

  const handleDrop = useCallback(
    (targetDir: string, event: DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      clearDragPreview();
      if (!changes) return;
      if (dragSources.current) {
        const sources = dragSources.current;
        dragSources.current = null;
        setDragOriginPath(null);
        performMoves(sources, targetDir);
        return;
      }
      // OS drag-in: map dropped Files to absolute paths in the PRELOAD
      // (webUtils) and import through the picker-grade main-side path.
      // Files land where they were dropped (targetDir), not the root.
      const files = [...event.dataTransfer.files];
      if (files.length > 0) {
        const paths = bridge().getDroppedFilePaths(files);
        if (paths.length > 0) props.onImportFiles(paths, targetDir);
      }
    },
    [changes, clearDragPreview, performMoves, props.onImportFiles],
  );

  const onRowDrop = useCallback(
    (path: string, event: DragEvent) => handleDrop(targetDirFor(path), event),
    [handleDrop, targetDirFor],
  );

  const onRowDragEnd = useCallback(() => {
    dragSources.current = null;
    setDragOriginPath(null);
    clearDragPreview();
  }, [clearDragPreview]);

  const onContainerDragOver = useCallback(
    (event: DragEvent) => {
      if (event.target instanceof Node && bandRef.current?.contains(event.target)) {
        clearDragPreview();
        return;
      }
      showDropPreview(event, previewForDrop(event, "", null));
    },
    [clearDragPreview, previewForDrop, showDropPreview],
  );

  const onContainerDrop = useCallback(
    (event: DragEvent) => {
      if (event.target instanceof Node && bandRef.current?.contains(event.target)) {
        clearDragPreview();
        return;
      }
      handleDrop("", event);
    },
    [clearDragPreview, handleDrop],
  );

  const onContainerDragLeave = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      clearDragPreview();
    },
    [clearDragPreview],
  );

  // ---- keyboard ----

  const onTreeKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (editing || event.defaultPrevented) return;
      // Leave typing, Escape, and context-menu keys alone inside inputs (such as
      // an expanded App card's inline Collections filter or rename field).
      if (
        event.target instanceof HTMLElement &&
        (event.target.tagName === "INPUT" ||
          event.target.tagName === "TEXTAREA" ||
          event.target.isContentEditable)
      ) {
        return;
      }
      if (isContextMenuKey(event)) {
        event.preventDefault();
        openMenuFromKeyboard(event.target);
        return;
      }
      // The tree's keys belong to the tree and the frame around it. A row in
      // another section, such as Collections, keeps its own Enter, Space and
      // arrows.
      if (
        event.target !== event.currentTarget &&
        !workspaceTreeRef.current?.contains(event.target as Node)
      ) {
        return;
      }
      if (event.key === "Escape" && selection.size > 1) {
        event.preventDefault();
        event.stopPropagation();
        setSelection(new Set());
        return;
      }
      if (
        event.key.toLowerCase() === "a" &&
        hasPrimaryModifier(event, window.dohcDesktop?.platform) &&
        !event.shiftKey &&
        !event.altKey
      ) {
        event.preventDefault();
        setSelection(new Set(rows.map((row) => row.fullPath)));
        if (anchorPathRef.current === null) setAnchorPath(focusedPath ?? rows[0]?.fullPath ?? null);
        return;
      }
      if (event.key === "F2") {
        event.preventDefault();
        const target = focusedPath ?? [...selection][0];
        if (target) beginRename(target, isFolderPath(target));
        return;
      }
      if (isDeleteKey(event)) {
        event.preventDefault();
        // The selection, or the focused row alone when it is outside the
        // selection, as a row's menu acts.
        const targets =
          focusedPath !== null && !selection.has(focusedPath) ? [focusedPath] : [...selection];
        if (targets.length > 0) requestDelete(targets);
        return;
      }
      const action = navigateTree(rows, focusedPath, event.key);
      if (!action) return;
      event.preventDefault();
      switch (action.kind) {
        case "focus":
          if (event.shiftKey && RANGE_KEYS.has(event.key)) {
            const order = rows.map((row) => row.fullPath);
            const kept = anchorPathRef.current;
            const anchor =
              kept !== null && order.includes(kept) ? kept : (focusedPath ?? action.path);
            setAnchorPath(anchor);
            setSelection(new Set(rangeBetween(order, anchor, action.path) ?? [action.path]));
          }
          focusRow(action.path);
          break;
        case "expand":
          onSetFolderExpanded(action.path, true);
          break;
        case "collapse":
          onSetFolderExpanded(action.path, false);
          break;
        case "toggle":
          // An App or Collection opens, as a click does. The arrows expand it.
          if (!openObject(action.path)) onToggleFolder(action.path);
          break;
        case "open":
          selectSingle(action.path);
          onOpenFile(action.path);
          break;
      }
    },
    [
      editing,
      rows,
      focusedPath,
      selection,
      beginRename,
      openMenuFromKeyboard,
      requestDelete,
      isFolderPath,
      focusRow,
      onSetFolderExpanded,
      onToggleFolder,
      openObject,
      selectSingle,
      onOpenFile,
    ],
  );

  // ---- render ----

  // The edit target keeps its species: a folder rename shows the folder icon
  // and its chevron (current expansion state) — the row must not morph into
  // a file for the duration of the edit. A create is always a folder.
  const fileRename = editing?.mode === "rename" && !editing.isFolder ? editing : null;
  const folderEditExpanded =
    editing?.mode === "rename" && editing.isFolder && expandedSet.has(editing.path);

  const editRow = (depth: number): ReactNode => (
    <li role="none" key="edit-row" className="relative px-1">
      <div style={{ height: TREE_ROW_HEIGHT }} className="flex items-center gap-2 px-2">
        <IndentGuides depth={depth} />
        {editing?.mode === "rename" && editing.isFolder ? (
          <ChevronRight
            size={12}
            aria-hidden
            className={`shrink-0 ${CHEVRON_TONE} transition-transform ${folderEditExpanded ? "rotate-90" : ""}`}
          />
        ) : (
          <span aria-hidden className="w-3 shrink-0" />
        )}
        {fileRename ? (
          <KindGlyph
            kind={
              // An untouched rename is still the listed file, so the listing
              // keeps deciding whether it is a database.
              editValue.trim() === basenameOf(fileRename.path)
                ? listedFileKind(fileRename.path, fileByPath.get(fileRename.path)?.kind)
                : draftFileKind(editValue, fileRename.path)
            }
            size={GLYPH_SIZE}
            className={glyphTone(false)}
          />
        ) : folderEditExpanded ? (
          <FolderOpen size={GLYPH_SIZE} aria-hidden className={`shrink-0 ${glyphTone(false)}`} />
        ) : (
          <Folder size={GLYPH_SIZE} aria-hidden className={`shrink-0 ${glyphTone(false)}`} />
        )}
        <input
          spellCheck={false}
          ref={editInputRef}
          type="text"
          data-testid="tree-edit-input"
          aria-label={editing?.mode === "create" ? "New folder name" : "New name"}
          value={editValue}
          aria-invalid={editError ? true : undefined}
          aria-describedby={editError ? "tree-name-error" : undefined}
          readOnly={editPending}
          onChange={(event) => {
            setEditValue(event.target.value);
            setEditError(null);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (isComposingKey(event)) return;
            if (event.key !== "Escape" && event.key !== "Enter") return;
            // Focus returns to the row during this keydown. The key's default
            // action would press that row and open a path the move has not made.
            event.preventDefault();
            finishEdit(event.key === "Enter", true);
          }}
          onBlur={() => {
            renameFocus.current = null;
            finishEdit(true);
          }}
          // The name field takes the text menu, not the tree's menu.
          onContextMenu={(event) => event.stopPropagation()}
          // The name keeps the row's exact type (13px sans, square) — F2
          // must not morph the label into a web-input pill — and the strong
          // border IS the focus affordance (the input is focused while open;
          // VS Code's rename input signals the same way with focusBorder).
          className={`-ml-1 min-w-0 flex-1 rounded-sm border ${editError ? "border-danger focus:border-danger! focus:shadow-[inset_0_-1px_0_var(--dohc-danger)]!" : "border-ink/50"} bg-bg px-1 py-0.5 text-[13px] text-ink outline-none`}
        />
      </div>
      {editError && (
        <div
          ref={editErrorRef}
          id="tree-name-error"
          role="alert"
          className="absolute left-6 right-2 top-full z-20 rounded-md border border-danger bg-panel px-2 py-1.5 text-[12px] text-danger"
        >
          {editError}
        </div>
      )}
    </li>
  );

  function finishEdit(commit: boolean, returnFocus = false): void {
    if (editDone.current || !editing) return;
    if (commit && editValue.trim()) {
      const platform = window.dohcDesktop?.platform ?? "";
      const typed = resolveTypedPath(
        editValue,
        editing.mode === "rename" ? dirnameOf(editing.path) : editing.parentPath,
      );
      const destination =
        editing.mode === "rename" && !editing.isFolder
          ? withRenameDefault(editing.path, typed)
          : typed;
      const error =
        workspaceDestinationError(editValue, platform) ??
        workspaceDestinationError(destination, platform) ??
        treeNameError(
          destination,
          editing.mode === "rename" ? editing : null,
          [...fileByPath.keys(), ...folderPathSet],
          platform,
        );
      if (error) {
        setEditError(error);
        return;
      }
    }
    editDone.current = true;
    setEditPending(true);
    renameFocus.current = null;
    if (editing.mode === "rename" && returnFocus) {
      const typed = commit ? resolveTypedPath(editValue, dirnameOf(editing.path)) : null;
      renameFocus.current = {
        from: editing.path,
        to: typed
          ? editing.isFolder
            ? typed
            : withRenameDefault(editing.path, typed)
          : editing.path,
      };
    }
    if (!commit || editValue.trim() === "") {
      setEditing(null);
      return;
    }
    if (editing.mode === "create") {
      commitCreateFolder(editing.parentPath, editValue);
    } else {
      commitRename(editing, editValue);
    }
  }

  // Two or more selected rows take the selection's tint and the count bar.
  const multi = selection.size > 1;
  const rootDropTarget = dropPreview?.dir === "" && dropPreview.kind !== "blocked";
  const dropPreviewFor = (path: string): RowDropPreview | null => {
    if (!dropPreview || dropPreview.dir === "") return null;
    if (dropPreview.dir === path) return { kind: dropPreview.kind, role: "target" };
    if (dropPreview.kind !== "blocked" && path.startsWith(`${dropPreview.dir}/`)) {
      return { kind: dropPreview.kind, role: "contained" };
    }
    return null;
  };

  // Keep the DOM proportional to the viewport. The full flattened row list
  // remains authoritative for keyboard navigation and range selection; only
  // its fixed-height presentation is windowed. The tabbable row stays mounted
  // outside the viewport so wheel scrolling never destroys the roving tab
  // stop or drops browser focus.
  const mountedIndexes = new Set<number>();
  const range = virtualized
    ? {
        start: Math.max(0, Math.min(virtualRange.start, renderItems.length)),
        end: Math.max(0, Math.min(virtualRange.end, renderItems.length)),
      }
    : { start: 0, end: renderItems.length };
  for (let index = range.start; index < range.end; index += 1) {
    mountedIndexes.add(index);
  }
  if (virtualized && tabbablePath) {
    const tabbableIndex = renderIndexByPath.get(tabbablePath);
    if (tabbableIndex !== undefined) mountedIndexes.add(tabbableIndex);
  }
  if (virtualized && dragOriginPath) {
    const dragOriginIndex = renderIndexByPath.get(dragOriginPath);
    if (dragOriginIndex !== undefined) mountedIndexes.add(dragOriginIndex);
  }
  if (virtualized && editing) {
    const editIndex = renderItems.findIndex((item) => item.kind === "edit");
    if (editIndex !== -1) mountedIndexes.add(editIndex);
  }
  if (virtualized && newPageTabs) {
    const pageIndex = renderItems.findIndex((item) => item.key === activeTab);
    if (renderItems[pageIndex]?.kind === "new-page") mountedIndexes.add(pageIndex);
  }

  const renderedRows: ReactNode[] = [];
  let nextIndex = 0;
  for (const index of [...mountedIndexes].sort((left, right) => left - right)) {
    if (index > nextIndex) {
      renderedRows.push(
        <li
          key={`virtual-space-${nextIndex}-${index}`}
          role="none"
          aria-hidden
          style={{ height: (index - nextIndex) * TREE_ROW_HEIGHT }}
        />,
      );
    }
    const item = renderItems[index];
    if (!item) continue;
    if (item.kind === "edit") {
      renderedRows.push(editRow(item.depth));
    } else if (item.kind === "new-page") {
      const { key, folder } = item;
      const active = key === activeTab;
      renderedRows.push(
        // Not a tree item, so it never takes focus: the page's tab is the
        // keyboard's way to it.
        <li key={key} role="none" aria-hidden className="px-1">
          <div
            data-new-page={key}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const holds = (each: EditorGroup) => each.tabs.some((t) => t.path === key);
              const group =
                props.editorGroups.find(
                  (each) => each.id === props.activeEditorGroup && holds(each),
                ) ?? props.editorGroups.find(holds);
              if (!group) return;
              props.onActivateTab(group.id, key);
              // Keys go to the page's split, not a row or page focused before.
              const split = document.querySelector<HTMLElement>(
                `[data-editor-group-id="${group.id}"]`,
              );
              if (!split?.contains(document.activeElement)) focusSurface(split);
            }}
            onDragOver={(event) => onRowDragOver(folder, event)}
            onDrop={(event) => onRowDrop(folder, event)}
            style={{ height: TREE_ROW_HEIGHT }}
            className={`relative flex items-center gap-2 rounded-md px-2 text-[13px] ${!active ? "text-muted hover:bg-hover hover:text-ink" : selection.size > 0 ? "font-medium text-ink hover:bg-hover" : "bg-selected font-medium text-ink"}`}
          >
            {/* Picked rows hold the fill, as for an open file's row. */}
            {active && selection.size > 0 ? (
              <span className="absolute bottom-1.5 left-0.5 top-1.5 w-0.5 rounded-full bg-ink" />
            ) : null}
            <IndentGuides depth={item.depth} />
            <span className="-ml-1 w-5 shrink-0" />
            <FileGlyph
              kind={FILE_KIND_RECORDS.markdown}
              icon={undefined}
              size={GLYPH_SIZE}
              className={glyphTone(active)}
            />
            <MiddleCutName name={editorTitle(key, props.tabLabels?.get(key))} />
          </div>
        </li>,
      );
    } else {
      const row = item.row;
      const singleData = row.isFolder ? dataCollectionByFolder.get(row.fullPath) : undefined;
      renderedRows.push(
        <TreeRow
          key={item.key}
          row={row}
          collection={
            row.isFolder && (props.collectionFolders.has(row.fullPath) || singleData !== undefined)
          }
          app={row.isFolder && (props.appFolders?.has(row.fullPath) ?? false)}
          tableName={singleData?.name}
          detail={singleData?.archived ? "Archived" : undefined}
          preloadPath={
            singleData?.datasetPath
              ? transactionalCollectionTabPath(singleData.datasetPath, singleData.tableId)
              : undefined
          }
          objectIcon={
            row.isFolder
              ? (props.folderIcons?.get(row.fullPath) ??
                (props.collectionFolders.has(row.fullPath)
                  ? fileByPath.get(`${row.fullPath}/collection.yaml`)?.icon
                  : singleData?.icon))
              : undefined
          }
          selected={selection.has(row.fullPath)}
          picked={!selectionIsOpenFile && selection.has(row.fullPath)}
          markedElsewhere={
            activeRow === row.fullPath &&
            (listedWithApp || (!selectionIsOpenFile && selection.size > 0))
          }
          active={activeRow === row.fullPath}
          tabbable={tabbablePath === row.fullPath}
          dropPreview={dropPreviewFor(row.fullPath)}
          landed={landed.has(row.fullPath)}
          registerRef={registerRef}
          onRowFocus={setFocusedPath}
          onRowPointed={props.onRowPointed}
          onRowClick={onRowClick}
          onMiddleOpen={onMiddleOpen}
          onRowChevronClick={onRowChevronClick}
          onRowContextMenu={onRowContextMenu}
          movable={changes}
          onRowDragStart={onRowDragStart}
          onRowDragOver={onRowDragOver}
          onRowDrop={onRowDrop}
          onRowDragLeave={onRowDragLeave}
          onRowDragEnd={onRowDragEnd}
        />,
      );
    }
    nextIndex = index + 1;
  }
  if (virtualized && nextIndex < renderItems.length) {
    renderedRows.push(
      <li
        key={`virtual-space-${nextIndex}-${renderItems.length}`}
        role="none"
        aria-hidden
        style={{ height: (renderItems.length - nextIndex) * TREE_ROW_HEIGHT }}
      />,
    );
  }

  const addIsland = props.apps?.onAddWorkshopIsland;
  const islandName = (path: string) => path.toLowerCase() === ISLAND_APP_ROOT;
  const addWorkshopIsland =
    addIsland &&
    props.listed &&
    !props.shareView &&
    !projected.files.some(({ path }) => islandName(path)) &&
    !projected.folders.some(islandName)
      ? addIsland
      : undefined;

  const collectionActions: MenuEntry[] = [];
  if (!collectionsRefusal && props.onIncludeArchivedCollections) {
    const archived = props.includeArchivedCollections ?? false;
    collectionActions.push({
      id: "archived",
      label: "Show archived Collections",
      checked: archived,
      testId: "collections-show-archived",
      onSelect: () => props.onIncludeArchivedCollections?.(!archived),
    });
  }
  const hasCollectionCommands =
    !collectionsRefusal &&
    (!!props.onShowConnections ||
      (!!props.onRestoreCollection && !props.shareView) ||
      !!props.onMoreDataCollections);
  if (collectionActions.length > 0 && hasCollectionCommands) {
    collectionActions.push(MENU_SEPARATOR);
  }
  if (!collectionsRefusal && props.onMoreDataCollections) {
    collectionActions.push({
      id: "load-more-collections",
      label: "Load more Collections",
      testId: "collections-load-more",
      onSelect: props.onMoreDataCollections,
    });
  }
  if (!collectionsRefusal && props.onShowConnections) {
    collectionActions.push({
      id: "connections",
      label: "Show connections",
      testId: "collections-connections",
      onSelect: props.onShowConnections,
    });
  }
  if (!collectionsRefusal && props.onRestoreCollection && !props.shareView) {
    collectionActions.push({
      id: "restore",
      label: "Restore from recovery file…",
      testId: "collections-restore",
      onSelect: props.onRestoreCollection,
    });
  }

  const empty = renderItems.length === 0;

  return (
    <>
      <section
        data-testid="explorer-files-section"
        aria-labelledby={workspaceHeadingId}
        className="flex min-h-0 flex-1 flex-col"
      >
        <nav
          ref={fileTreeRef}
          tabIndex={-1}
          data-focus-surface="tree"
          data-testid="file-tree"
          aria-label="Workspace"
          onKeyDown={onTreeKeyDown}
          onScroll={updateVirtualRange}
          onDragOver={onContainerDragOver}
          onDrop={onContainerDrop}
          onDragLeave={onContainerDragLeave}
          onContextMenu={onContainerContextMenu}
          className={`min-h-0 flex-1 overflow-y-auto pb-2 ${
            rootDropTarget ? "outline outline-2 -outline-offset-2 outline-ink/40" : ""
          }`}
        >
          <div ref={bandRef}>
            <PinnedSection
              key={`pinned:${workspaceId}`}
              rows={pinnedNonApps}
              activeTab={activeTab}
              onOpen={openPinned}
              onOpenBeside={onOpenBeside}
              onUnpin={props.onUnpin}
            />
            {props.apps ? (
              <AppsSection
                key={`apps:${workspaceId}`}
                apps={props.apps}
                pinnedRows={pinnedAppRows}
                collectionsByApp={partitionedCollections.byApp}
                onMoreCollections={props.onMoreDataCollections}
                activeTab={activeTab}
                shareView={Boolean(props.shareView)}
                addWorkshopIsland={addWorkshopIsland}
                onOpen={openTabPath}
                onOpenBeside={onOpenBeside}
                onUnpin={props.onUnpin}
                onFolderMenu={onAppFolderMenu}
                onCollectionMenu={onBandRowMenu}
                onShowInTree={showInTree}
                onCollectionPointed={props.onRowPointed}
                renamingRoot={appRenameRoot}
                onStartRename={
                  changes && !props.shareView
                    ? (root) => setAppRename({ workspaceId, root })
                    : undefined
                }
                onCommitRename={(root, name) => {
                  setAppRename(null);
                  saveAppName(root, name);
                }}
                onCancelRename={() => setAppRename(null)}
              />
            ) : null}
            <CollectionsStrip
              explorer={props}
              rows={unplacedCollections}
              activeTab={activeTab}
              onOpenTab={openTabPath}
              onOpenBeside={onOpenBeside}
              onRowMenu={onBandRowMenu}
              onShowInTree={showInTree}
            />
            <header
              data-testid="explorer-files-header"
              data-explorer-section-header="true"
              className="group mt-3 mb-1 flex h-6 shrink-0 items-center gap-1 px-1"
            >
              <h3
                id={workspaceHeadingId}
                className="m-0 flex h-full min-w-0 flex-1 items-center px-1.5 text-[12px] font-semibold text-muted"
              >
                <span className="truncate">Files</span>
              </h3>
              <div className="flex shrink-0 items-center gap-0.5">
                <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  <SectionActionButton label="Refresh files" onClick={props.onRefresh}>
                    <RefreshCw size={13} aria-hidden />
                  </SectionActionButton>
                  <SectionActionButton label="Collapse folders" onClick={props.onCollapseFolders}>
                    <ChevronsUp size={13} aria-hidden />
                  </SectionActionButton>
                </span>
                {props.creates?.pages !== false ? (
                  <SectionActionButton
                    label="New page"
                    onClick={() => newPageIn(creationParentPath())}
                  >
                    <FilePlus2 size={13} aria-hidden />
                  </SectionActionButton>
                ) : null}
                {props.creates?.folders !== false ? (
                  <SectionActionButton
                    label="New folder"
                    onClick={() => beginCreateFolder(creationParentPath())}
                  >
                    <FolderPlus size={13} aria-hidden />
                  </SectionActionButton>
                ) : null}
                {!props.shareView ? (
                  <SectionActionButton
                    testId="explorer-collections-add"
                    label="New Collection"
                    onClick={() => props.onNewCollection(creationParentPath())}
                  >
                    <ObjectGlyph kind="collection" size={13} />
                  </SectionActionButton>
                ) : null}
                {collectionActions.length > 0 ? (
                  <SectionActions
                    label="Collections actions"
                    testId="explorer-collections-actions"
                    items={collectionActions}
                  />
                ) : null}
              </div>
            </header>
          </div>
          {empty ? (
            props.listed ? (
              <p className="m-0 px-3 py-1.5 text-[12px] leading-4 text-muted">No files yet.</p>
            ) : null
          ) : (
            <ul
              ref={workspaceTreeRef}
              role="tree"
              aria-label="Workspace files"
              className="m-0 list-none p-0"
            >
              {renderedRows}
            </ul>
          )}
        </nav>
      </section>

      {/* Outside the tree, so a right-click on the menu never reaches the
          tree's own menu. Each open is its own Menu, which takes focus back
          to what had it when it opened. */}
      {menu ? (
        <Menu
          key={menu.id}
          label={menu.path === undefined ? "Workspace" : basenameOf(menu.path)}
          at={menu.at}
          fromKeyboard={menu.keyboard}
          open
          onOpenChange={(open) => {
            if (!open) closeMenu();
          }}
          items={[
            ...menu.lead,
            ...(menu.lead.length > 0 && menu.entries.length > 0 ? ([MENU_SEPARATOR] as const) : []),
            ...explorerMenuItems(menu.entries, (id) =>
              runMenuCommand(
                menu.kind,
                menu.path,
                menu.many,
                id,
                menu.at,
                menu.origin,
                menu.iconTarget,
                menu.pinPath,
                menu.appTitleRename,
                menu.surface,
              ),
            ),
          ]}
          width={EXPLORER_MENU_WIDTH}
          menuTestId="explorer-menu"
        />
      ) : null}
      {dropPreview
        ? createPortal(
            <div
              ref={placeDropWords}
              data-testid="explorer-drop-words"
              aria-hidden
              className="dohc-popover pointer-events-none fixed left-0 top-0 z-50 max-w-[min(20rem,calc(100vw-1rem))] truncate rounded-lg border border-line bg-panel px-2 py-1 text-[12px] text-ink"
            >
              {dropPreview.words}
            </div>,
            document.body,
          )
        : null}
      {iconPicker && iconPicker.workspaceId === workspaceId
        ? createPortal(
            <IconPicker
              icon={(() => {
                const { target } = iconPicker;
                if (target.kind === "app") return props.folderIcons?.get(target.path);
                if (target.kind === "document-collection") {
                  return (
                    fileByPath.get(`${target.path}/collection.yaml`)?.icon ??
                    props.folderIcons?.get(target.path)
                  );
                }
                return (
                  fileByPath.get(tableViewsPath(target.datasetId, target.tableId))?.icon ??
                  props.dataCollections?.find(
                    (entry) =>
                      entry.datasetId === target.datasetId && entry.tableId === target.tableId,
                  )?.icon
                );
              })()}
              style={{
                position: "fixed",
                left: Math.max(8, Math.min(iconPicker.at.x, window.innerWidth - 280)),
                top: Math.max(8, Math.min(iconPicker.at.y, window.innerHeight - 280)),
              }}
              onChoose={(icon) => saveObjectIcon(iconPicker.target, icon)}
              onRemove={() => saveObjectIcon(iconPicker.target, undefined)}
              onClose={closeIconPicker}
              returnFocus={() =>
                iconPicker.origin?.isConnected
                  ? iconPicker.origin
                  : rowRefs.current.get(iconPicker.target.path)
              }
            />,
            document.body,
          )
        : null}

      {/* Below the scroller, so the rows stay where they were. */}
      {multi ? (
        <div
          data-testid="explorer-selection-bar"
          className="flex h-8 shrink-0 items-center gap-2 border-t border-line px-3 text-[12px] text-muted"
        >
          <span className="min-w-0 flex-1 truncate tabular-nums">{selection.size} selected</span>
          <IconButton
            aria-label="Clear selection"
            title="Clear selection"
            onClick={() => setSelection(new Set())}
          >
            <X size={13} aria-hidden />
          </IconButton>
        </div>
      ) : null}

      {confirmDelete && props.shareView ? (
        <ConfirmDialog
          {...deleteConfirmText(confirmDelete, props.shareView, fileByPath, isFolderPath)}
          icon={Trash2}
          testId="delete-confirm"
          cancelTestId="cancel-delete"
          confirmTestId="confirm-delete"
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => {
            performDeletes(confirmDelete);
            setConfirmDelete(null);
          }}
        />
      ) : null}

      {accessAsk && !askNotVersioned ? (
        <ConfirmDialog
          title={accessChangeConfirmText(accessAsk.moves).title}
          icon={FolderInput}
          confirmLabel="Move"
          testId="access-change-confirm"
          cancelTestId="cancel-access-change"
          confirmTestId="confirm-access-change"
          onCancel={() => setAccessAsk(null)}
          onConfirm={() => {
            setAccessAsk(null);
            accessAsk.go();
          }}
        >
          {accessChangeConfirmText(accessAsk.moves).body}
        </ConfirmDialog>
      ) : null}

      {askNotVersioned ? (
        <NotVersionedConfirm
          ask={askNotVersioned}
          onCancel={answerNotVersioned}
          onConfirm={() => {
            answerNotVersioned();
            askNotVersioned.go();
          }}
        />
      ) : null}
    </>
  );
});

function NotVersionedConfirm({
  ask,
  onCancel,
  onConfirm,
}: {
  ask: AskNotVersioned;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { title, body, confirmLabel } = notVersionedConfirmText(ask.action, ask.sources, ask.paths);
  const listed = !(
    ask.paths.length === 1 &&
    ask.sources.length === 1 &&
    ask.paths[0] === ask.sources[0]
  );
  return (
    <ConfirmDialog
      title={title}
      icon={NOT_VERSIONED_ICON[ask.action]}
      intent="danger"
      confirmLabel={confirmLabel}
      testId="not-versioned-confirm"
      cancelTestId="cancel-not-versioned"
      confirmTestId="confirm-not-versioned"
      onCancel={onCancel}
      onConfirm={onConfirm}
      details={
        listed ? (
          // Seven rows show; the rest scroll.
          <ul className="m-0 max-h-[204px] list-none overflow-auto rounded-lg border border-line bg-bg p-1">
            {ask.paths.map((path) => (
              <li key={path} title={path} className="flex h-7 items-center gap-2 rounded-md px-2">
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">
                  {basenameOf(path)}
                </span>
                <span className="max-w-[45%] shrink-0 truncate text-[12px] text-subtle">
                  {dirnameOf(path)}
                </span>
              </li>
            ))}
          </ul>
        ) : undefined
      }
    >
      {body}
    </ConfirmDialog>
  );
}
