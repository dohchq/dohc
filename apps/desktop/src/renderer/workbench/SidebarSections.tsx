import { Tooltip, useTooltip } from "@dohc/collection-views/tooltip";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  Laptop,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  TriangleAlert,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import type { SitePackageInfo, WorkspaceFileEntry } from "../../ipc/bridgeContract";
import {
  HELD_COLLECTIONS_REFUSALS,
  KEEPABLE_COLLECTIONS_REFUSALS,
  LASTING_COLLECTIONS_REFUSALS,
  USE_THIS_COMPUTER,
  type CollectionsRefusalRead,
} from "../../ipc/errorWords";
import { RetryRow, ROW_PRESS, SecondaryButton } from "../ui/controls";
import { isComposingKey, isContextMenuKey } from "../ui/keys";
import { MENU_SEPARATOR, Menu, type MenuEntry } from "../ui/Menu";
import { middleClick } from "../ui/middleClick";
import { AppMarks, type ExplorerApps } from "./AppsSection";
import { NavRow, SectionActionButton } from "./ChatNavRow";
import type { ExplorerProps } from "./Explorer";
import {
  appRootFromPin,
  collectionRows,
  type HomeGlyph,
  type HomeRowModel,
} from "./explorerHomeModel";
import { navigateTree, type FlatRow } from "./file-tree-nav";
import { pinnedAppInitial } from "./pinnedApps";
import { TabGlyph } from "./tabGlyph";
import { siteTabPath } from "./workbenchState";

// The parts of the Files sidebar above the workspace tree: Pinned, Apps, and
// the Collections band.

const GLYPH_SIZE = 14;
const SIDEBAR_SECTION_LIMIT = 5;
const HEADING = "flex h-6 min-w-0 items-center px-1.5 text-[12px] font-medium text-ink";
const HEADER_BUTTON =
  "grid size-6 shrink-0 place-items-center rounded text-subtle group-hover:text-muted hover:bg-hover hover:text-ink";

function capRows<T>(rows: readonly T[], keep: (row: T) => boolean, showAll: boolean) {
  const visible =
    !showAll && rows.length > SIDEBAR_SECTION_LIMIT + 1
      ? rows.filter((row, index) => index < SIDEBAR_SECTION_LIMIT || keep(row))
      : rows;
  return { visible, hiddenCount: rows.length - visible.length };
}

function ShowMoreButton(props: {
  testId: string;
  showAll: boolean;
  total: number;
  hiddenCount: number;
  onToggle: () => void;
}) {
  if (props.hiddenCount === 0 && !(props.showAll && props.total > SIDEBAR_SECTION_LIMIT + 1))
    return null;
  return (
    <button
      type="button"
      data-testid={props.testId}
      onClick={props.onToggle}
      className="dohc-focus-row mx-1 flex h-7 w-[calc(100%-8px)] items-center rounded-md px-2 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
    >
      {props.hiddenCount === 0 ? "Show less" : `Show ${props.hiddenCount} more`}
    </button>
  );
}

// A pinned App's tile takes one of the identity hues, from its folder, so
// the same App keeps its color across workspaces and restarts.
const APP_TILE_HUES = [
  "bg-hue-rust/15 text-hue-rust",
  "bg-hue-amber/15 text-hue-amber",
  "bg-hue-teal/15 text-hue-teal",
  "bg-hue-blue/15 text-hue-blue",
  "bg-hue-indigo/15 text-hue-indigo",
  "bg-hue-plum/15 text-hue-plum",
  "bg-hue-rose/15 text-hue-rose",
] as const;

export function appTileHue(root: string): string {
  let hash = 0;
  for (const char of root) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return APP_TILE_HUES[hash % APP_TILE_HUES.length]!;
}

function RowGlyph({ glyph, tone }: { glyph: HomeGlyph; tone: string }) {
  if (glyph.glyph === "folder")
    return <Folder size={GLYPH_SIZE} aria-hidden className={`shrink-0 ${tone}`} />;
  return <TabGlyph glyph={glyph.glyph} icon={glyph.icon} size={GLYPH_SIZE} className={tone} />;
}

type LocalRowMenu = { key: string; at: { x: number; y: number }; keyboard: boolean };

function localMenuItems(opts: {
  prefix: string;
  open: string | null;
  canOpen: boolean;
  onOpen: () => void;
  onOpenBeside?: (path: string) => void;
  onPin?: () => void;
  onUnpin?: () => void;
}): MenuEntry[] {
  const items: MenuEntry[] = [];
  if (opts.canOpen)
    items.push({ id: "open", label: "Open", testId: `${opts.prefix}-open`, onSelect: opts.onOpen });
  if (opts.open !== null && opts.onOpenBeside) {
    const path = opts.open;
    items.push({
      id: "open-beside",
      label: "Open beside",
      testId: `${opts.prefix}-open-beside`,
      onSelect: () => opts.onOpenBeside!(path),
    });
  }
  if (opts.onUnpin || opts.onPin) {
    if (items.length > 0) items.push(MENU_SEPARATOR);
    items.push(
      opts.onUnpin
        ? {
            id: "unpin",
            label: "Unpin",
            testId: `${opts.prefix}-unpin`,
            icon: <PinOff size={14} aria-hidden />,
            onSelect: opts.onUnpin,
          }
        : {
            id: "pin",
            label: "Pin",
            testId: `${opts.prefix}-pin`,
            icon: <Pin size={14} aria-hidden />,
            onSelect: opts.onPin!,
          },
    );
  }
  return items;
}

export function PinnedSection(props: {
  rows: readonly HomeRowModel[];
  activeTab: string | null;
  onOpen: (row: HomeRowModel) => void;
  onOpenBeside?: (path: string) => void;
  onUnpin?: (pin: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [menu, setMenu] = useState<LocalRowMenu | null>(null);
  const menuRow = menu ? props.rows.find((row) => row.key === menu.key) : undefined;
  if (props.rows.length === 0) return null;
  const { visible, hiddenCount } = capRows(
    props.rows,
    (row) => row.open !== null && row.open === props.activeTab,
    showAll,
  );
  const items = menuRow
    ? localMenuItems({
        prefix: "sidebar-pinned",
        open: menuRow.open,
        canOpen: menuRow.open !== null || menuRow.menu !== null,
        onOpen: () => props.onOpen(menuRow),
        onOpenBeside: props.onOpenBeside,
        onUnpin:
          menuRow.pin !== undefined && props.onUnpin
            ? () => props.onUnpin!(menuRow.pin!)
            : undefined,
      })
    : [];
  return (
    <section
      aria-label="Pinned"
      data-testid="sidebar-pinned"
      data-explorer-section="pinned"
      className="px-1 pt-1"
    >
      <h3 data-explorer-section-header="true" className={`m-0 ${HEADING}`}>
        Pinned
      </h3>
      <div>
        {visible.map((row) => {
          const missing = Boolean(row.unavailable);
          return (
            <NavRow
              key={row.key}
              testId="sidebar-pinned-row"
              data={{
                "data-pin": row.pin ?? "",
                ...(row.menu ? { "data-path": row.menu.path } : {}),
                ...(missing ? { "data-missing": "true" } : {}),
              }}
              label={row.label}
              detail={row.detail}
              muted={missing}
              title={missing ? `${row.label}\n${row.unavailable}` : (row.menu?.path ?? row.label)}
              active={row.open !== null && row.open === props.activeTab}
              className={`rounded-md ${ROW_PRESS}`}
              icon={row.glyph ? <RowGlyph glyph={row.glyph} tone="text-subtle" /> : null}
              onClick={() => {
                if (row.open !== null || row.menu !== null) props.onOpen(row);
              }}
              menuOpen={menu?.key === row.key}
              onMenu={(at, keyboard) => setMenu({ key: row.key, at, keyboard })}
            />
          );
        })}
        <ShowMoreButton
          testId="sidebar-pinned-more"
          showAll={showAll}
          total={props.rows.length}
          hiddenCount={hiddenCount}
          onToggle={() => setShowAll((open) => !open)}
        />
      </div>
      {menu && menuRow && items.length > 0 ? (
        <Menu
          key={`${menu.key}:${menu.at.x}:${menu.at.y}`}
          label={menuRow.label}
          items={items}
          at={menu.at}
          fromKeyboard={menu.keyboard}
          open
          onOpenChange={(open) => {
            if (!open) setMenu(null);
          }}
          menuTestId="sidebar-pinned-menu"
        />
      ) : null}
    </section>
  );
}

export function AppsSection(props: {
  apps: ExplorerApps;
  pinnedRows: readonly HomeRowModel[];
  activeTab: string | null;
  shareView: boolean;
  addWorkshopIsland?: () => void;
  onOpen: (tabPath: string) => void;
  onOpenBeside?: (tabPath: string) => void;
  onUnpin?: (pin: string) => void;
  onFolderMenu: (root: string, at: { x: number; y: number }, keyboard: boolean) => void;
  renamingRoot?: string | null;
  onStartRename?: (root: string) => void;
  onCommitRename?: (root: string, name: string) => void;
  onCancelRename?: () => void;
}) {
  const listId = useId();
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [menu, setMenu] = useState<LocalRowMenu | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameDoneRef = useRef(false);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRoot = useRef<string | null>(null);
  const detected = props.apps.state.status === "ready" ? props.apps.state.apps : [];
  const failed = props.apps.state.status === "failed";
  const rows = useMemo(() => {
    const byRoot = new Map(detected.map((site) => [site.root, site]));
    const pinnedRoots = new Set<string>();
    const pinned = props.pinnedRows.flatMap((row) => {
      const root = row.pin ? appRootFromPin(row.pin) : null;
      if (root === null || pinnedRoots.has(root)) return [];
      pinnedRoots.add(root);
      const site = byRoot.get(root);
      const missing = Boolean(row.unavailable);
      return [
        {
          root,
          label: site?.title ?? row.label,
          site,
          pinned: true,
          missing,
          pin: row.pin,
          icon: site?.icon ?? (row.glyph?.glyph === "app" ? row.glyph.icon : undefined),
          tabPath: missing ? null : (row.open ?? siteTabPath(root)),
          detail: row.detail,
          unavailable: row.unavailable,
        },
      ];
    });
    const unpinned = detected
      .filter((site) => !pinnedRoots.has(site.root))
      .map((site) => ({
        root: site.root,
        label: site.title,
        site,
        pinned: false,
        missing: false,
        pin: undefined as string | undefined,
        icon: site.icon,
        tabPath: siteTabPath(site.root) as string | null,
        detail: undefined as string | undefined,
        unavailable: undefined as string | undefined,
      }));
    return [...pinned, ...unpinned];
  }, [detected, props.pinnedRows]);

  const renamingRoot = props.renamingRoot ?? null;
  const renamingRow = renamingRoot ? rows.find((row) => row.root === renamingRoot) : undefined;
  const seededRenameRef = useRef<string | null>(null);
  useEffect(() => {
    if (!renamingRoot) {
      seededRenameRef.current = null;
      return;
    }
    if (!renamingRow) {
      seededRenameRef.current = null;
      props.onCancelRename?.();
      return;
    }
    if (seededRenameRef.current !== renamingRoot) {
      seededRenameRef.current = renamingRoot;
      renameDoneRef.current = false;
      setRenameValue(renamingRow.label);
    }
  }, [props.onCancelRename, renamingRoot, renamingRow]);
  useEffect(() => {
    if (!renamingRoot || !renamingRow) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renamingRoot]);
  useLayoutEffect(() => {
    const target = pendingFocusRoot.current;
    if (!target || renamingRoot === target) return;
    pendingFocusRoot.current = null;
    rowRefs.current.get(target)?.focus({ preventScroll: true });
  }, [renamingRoot, rows]);

  if (!failed && rows.length === 0 && props.shareView) return null;

  const collapsible = failed || rows.length > 0;
  const keepApp = (row: (typeof rows)[number]) =>
    row.pinned ||
    row.root === renamingRoot ||
    (row.tabPath !== null && row.tabPath === props.activeTab);
  const { visible, hiddenCount } = expanded
    ? capRows(rows, keepApp, showAll)
    : { visible: rows.filter(keepApp), hiddenCount: 0 };
  const menuRow = menu ? rows.find((row) => row.root === menu.key) : undefined;
  const items: MenuEntry[] = menuRow
    ? [
        ...localMenuItems({
          prefix: "sidebar-apps",
          open: menuRow.tabPath,
          canOpen: menuRow.tabPath !== null,
          onOpen: () => menuRow.tabPath && props.onOpen(menuRow.tabPath),
          onOpenBeside: props.onOpenBeside,
          onUnpin: menuRow.pinned
            ? () =>
                props.onUnpin
                  ? props.onUnpin(menuRow.pin ?? siteTabPath(menuRow.root))
                  : props.apps.onSetPinned(menuRow.root, false)
            : undefined,
          onPin: !menuRow.pinned ? () => props.apps.onSetPinned(menuRow.root, true) : undefined,
        }),
        ...(props.onStartRename && !menuRow.missing && menuRow.site
          ? ([
              MENU_SEPARATOR,
              {
                id: "rename",
                label: "Rename",
                testId: "sidebar-apps-menu-rename",
                icon: <Pencil size={14} aria-hidden />,
                onSelect: () => props.onStartRename?.(menuRow.root),
              },
            ] satisfies MenuEntry[])
          : []),
      ]
    : [];
  const finishAppRename = (row: (typeof rows)[number], commit: boolean, returnFocus = false) => {
    if (renameDoneRef.current) return;
    renameDoneRef.current = true;
    if (returnFocus) pendingFocusRoot.current = row.root;
    const trimmed = renameValue.trim();
    if (commit && trimmed && trimmed !== row.label) {
      props.onCommitRename?.(row.root, trimmed);
    } else {
      props.onCancelRename?.();
    }
  };
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <section
      aria-label="Apps"
      data-testid="sidebar-apps"
      data-explorer-section="apps"
      className="px-1 pt-1"
    >
      <div
        data-explorer-section-header="true"
        className="group flex h-6 items-center gap-0.5 text-[12px]"
      >
        {collapsible ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded((open) => !open)}
            className={`dohc-focus-row flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 text-left font-medium text-ink transition-colors ${ROW_PRESS} hover:bg-hover`}
          >
            <Chevron size={13} aria-hidden />
            <span className="truncate">Apps</span>
          </button>
        ) : (
          <h3 className={`m-0 flex-1 ${HEADING}`}>
            <span className="truncate">Apps</span>
          </h3>
        )}
        {props.apps.onNewApp ? (
          <SectionActionButton label="New app" onClick={props.apps.onNewApp}>
            <Plus size={13} aria-hidden />
          </SectionActionButton>
        ) : null}
        {props.addWorkshopIsland ? (
          <SectionActions
            label="Apps actions"
            testId="explorer-apps-actions"
            items={[
              {
                id: "add-workshop-island",
                label: "Add Workshop Island",
                onSelect: props.addWorkshopIsland,
              },
            ]}
          />
        ) : null}
      </div>
      {collapsible ? (
        <div id={listId}>
          {failed ? <RetryRow testId="sites-failed" onRetry={props.apps.retry} /> : null}
          {visible.map((row) => {
            const icon =
              row.icon && !row.missing ? (
                <TabGlyph glyph="app" icon={row.icon} size={GLYPH_SIZE} className="text-subtle" />
              ) : (
                <span
                  aria-hidden
                  data-testid="sidebar-app-tile"
                  className={`grid size-4 shrink-0 place-items-center rounded-[4px] text-[10px] font-semibold leading-none ${row.missing ? "bg-hover text-subtle" : appTileHue(row.root)}`}
                >
                  {pinnedAppInitial(row.label)}
                </span>
              );
            if (renamingRoot === row.root) {
              return (
                <div
                  key={row.root}
                  data-testid="sidebar-app-rename-row"
                  className="mx-1 flex h-8 items-center gap-2 rounded-md bg-selected px-2"
                >
                  {icon}
                  <input
                    ref={renameInputRef}
                    type="text"
                    aria-label="New name"
                    data-testid="sidebar-app-rename-input"
                    value={renameValue}
                    onChange={(event) => setRenameValue(event.target.value)}
                    onKeyDown={(event) => {
                      if (isComposingKey(event)) return;
                      if (event.key === "Enter" || event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        finishAppRename(row, event.key === "Enter", true);
                      }
                    }}
                    onBlur={() => finishAppRename(row, true)}
                    className="min-w-0 flex-1 rounded border border-line bg-bg px-1.5 py-0.5 text-[13px] text-ink focus:border-ink"
                  />
                </div>
              );
            }
            return (
              <NavRow
                key={row.root}
                testId="sidebar-app-row"
                label={row.label}
                detail={row.detail}
                muted={row.missing}
                buttonRef={(el) => {
                  if (el) rowRefs.current.set(row.root, el);
                  else rowRefs.current.delete(row.root);
                }}
                onKeyDown={
                  props.onStartRename && !row.missing && row.site
                    ? (event) => {
                        if (event.key === "F2") {
                          event.preventDefault();
                          props.onStartRename?.(row.root);
                        }
                      }
                    : undefined
                }
                data={{
                  "data-app-root": row.root,
                  ...(row.pinned ? { "data-pinned": "true" } : {}),
                  ...(row.missing ? { "data-missing": "true" } : {}),
                }}
                title={
                  row.missing
                    ? `${row.label}\n${row.unavailable}`
                    : row.root === "." || row.root === ""
                      ? row.label
                      : row.root
                }
                active={row.tabPath !== null && row.tabPath === props.activeTab}
                className={`rounded-md ${ROW_PRESS}`}
                icon={icon}
                mark={row.site ? <AppMarks app={row.site} /> : null}
                trailing={
                  row.pinned && !row.missing ? (
                    <Pin size={11} aria-hidden className="shrink-0 text-subtle" />
                  ) : null
                }
                onClick={() => {
                  if (row.tabPath) props.onOpen(row.tabPath);
                }}
                onMiddleClick={
                  row.tabPath && props.onOpenBeside
                    ? () => props.onOpenBeside!(row.tabPath!)
                    : undefined
                }
                menuOpen={menu?.key === row.root}
                onMenu={(at, keyboard) =>
                  !row.missing && row.site && row.root !== "." && row.root !== ""
                    ? props.onFolderMenu(row.root, at, keyboard)
                    : setMenu({ key: row.root, at, keyboard })
                }
              />
            );
          })}
          {expanded ? (
            <ShowMoreButton
              testId="sidebar-apps-more"
              showAll={showAll}
              total={rows.length}
              hiddenCount={hiddenCount}
              onToggle={() => setShowAll((open) => !open)}
            />
          ) : null}
        </div>
      ) : null}
      {menu && menuRow && items.length > 0 ? (
        <Menu
          key={`${menu.key}:${menu.at.x}:${menu.at.y}`}
          label={menuRow.label}
          items={items}
          at={menu.at}
          fromKeyboard={menu.keyboard}
          open
          menuTestId="sidebar-apps-menu"
          onOpenChange={(open) => {
            if (!open) setMenu(null);
          }}
        />
      ) : null}
    </section>
  );
}

export function SectionActions(props: {
  label: string;
  testId: string;
  items: readonly MenuEntry[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <Menu
      label={props.label}
      items={props.items}
      open={open}
      onOpenChange={setOpen}
      width={248}
      trigger={(trigger) => (
        <button
          {...trigger}
          type="button"
          data-testid={props.testId}
          aria-label={props.label}
          title={props.label}
          className={HEADER_BUTTON}
        >
          <MoreHorizontal size={13} aria-hidden />
        </button>
      )}
    />
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

const EMPTY_GROUPS: ReadonlySet<string> = new Set();
const NO_FOLDERS: ReadonlySet<string> = new Set();
const MORE_KEY = "collections:more";

function capCollectionRows(
  rows: readonly HomeRowModel[],
  activeTab: string | null,
  limit: number,
): { rows: readonly HomeRowModel[]; hiddenCount: number } {
  const items = rows.filter((row) => row.groupId === undefined);
  if (items.length <= limit + 1) return { rows, hiddenCount: 0 };
  const kept = new Set<string>();
  const keptGroups = new Set<string>();
  let seen = 0;
  for (const row of items) {
    const active = row.open !== null && row.open === activeTab;
    if (seen < limit || active) {
      kept.add(row.key);
      if (row.parentKey !== "collections") keptGroups.add(row.parentKey);
      seen += 1;
    }
  }
  const visible = rows.filter((row) =>
    row.groupId !== undefined ? !row.expanded || keptGroups.has(row.key) : kept.has(row.key),
  );
  return { rows: visible, hiddenCount: items.length - kept.size };
}

// The workspace's Collections, above the tree: those kept in a dataset, which
// the tree shows only as a folder or a file, and those kept in a folder.
// Grouped by the App that uses them, with the section's own controls.
export function CollectionsBand(props: {
  explorer: ExplorerProps;
  fileByPath: ReadonlyMap<string, WorkspaceFileEntry>;
  activeTab: string | null;
  onOpenTab: (path: string) => void;
  // Main's menu for the row's folder.
  onRowMenu: (row: HomeRowModel, event: MouseEvent) => void;
  // Selects these paths in the tree, opening the folders that hold them.
  onShowInTree: (paths: readonly string[]) => void;
}) {
  const { explorer, fileByPath } = props;
  const apps = explorer.apps;
  const appList = useMemo<readonly SitePackageInfo[]>(
    () => (apps?.state.status === "ready" ? apps.state.apps : []),
    [apps?.state],
  );
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState<{ workspaceId: string; all: boolean }>(() => ({
    workspaceId: explorer.workspaceId,
    all: false,
  }));
  const showingAll = showAll.workspaceId === explorer.workspaceId && showAll.all;
  const [collapsedGroups, setCollapsedGroups] = useState<{
    workspaceId: string;
    ids: ReadonlySet<string>;
  }>(() => ({ workspaceId: explorer.workspaceId, ids: EMPTY_GROUPS }));
  const collapsed =
    collapsedGroups.workspaceId === explorer.workspaceId ? collapsedGroups.ids : EMPTY_GROUPS;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const collectionFolders = explorer.collectionFolders ?? NO_FOLDERS;
  const collectionIcons = useMemo(() => {
    const icons = new Map<string, string>();
    for (const folder of collectionFolders) {
      const icon =
        fileByPath.get(`${folder}/collection.yaml`)?.icon ?? explorer.folderIcons?.get(folder);
      if (icon) icons.set(folder, icon);
    }
    return icons;
  }, [collectionFolders, explorer.folderIcons, fileByPath]);

  const dataCollections = explorer.dataCollections;
  const refusal = explorer.collectionsRefusal ?? null;
  const unknown = refusal ? undefined : explorer.collectionsUnknown;
  const groupBy = explorer.shareView ? "none" : (explorer.collectionsGroupBy ?? "app");
  const count = (dataCollections?.length ?? 0) + collectionFolders.size;
  const waitingForApps =
    groupBy === "app" && apps?.state.status === "loading" && !refusal && !unknown && count > 0;
  const rows = useMemo(
    () =>
      waitingForApps
        ? []
        : collectionRows(
            dataCollections ?? [],
            collectionFolders,
            { groupBy, apps: appList, collapsedGroups: collapsed },
            collectionIcons,
          ),
    [
      waitingForApps,
      dataCollections,
      collectionFolders,
      groupBy,
      appList,
      collapsed,
      collectionIcons,
    ],
  );
  const grouped = rows.some((row) => row.groupId !== undefined);
  const totalItems = rows.filter((row) => row.groupId === undefined).length;
  const { rows: visibleRows, hiddenCount } = useMemo(
    () =>
      showingAll
        ? { rows, hiddenCount: 0 }
        : capCollectionRows(rows, props.activeTab, SIDEBAR_SECTION_LIMIT),
    [props.activeTab, rows, showingAll],
  );
  const more = refusal || hiddenCount > 0 ? undefined : explorer.onMoreDataCollections;

  const navRows = useMemo(() => {
    const out: FlatRow[] = visibleRows.map((row) => ({
      fullPath: row.key,
      isFolder: row.folder,
      isExpanded: row.expanded,
      depth: row.depth - 1,
      parentPath: row.parentKey === "collections" ? null : row.parentKey,
    }));
    if (more)
      out.push({
        fullPath: MORE_KEY,
        isFolder: false,
        isExpanded: false,
        depth: 0,
        parentPath: null,
      });
    return out;
  }, [visibleRows, more]);
  const rowByKey = useMemo(() => new Map(visibleRows.map((row) => [row.key, row])), [visibleRows]);

  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const tabbableKey =
    focusedKey !== null && (rowByKey.has(focusedKey) || focusedKey === MORE_KEY)
      ? focusedKey
      : (navRows[0]?.fullPath ?? null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const registerRef = useCallback((key: string, element: HTMLElement | null) => {
    if (element) rowRefs.current.set(key, element);
    else rowRefs.current.delete(key);
  }, []);
  const pendingFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const key = pendingFocus.current;
    const element = key ? rowRefs.current.get(key) : undefined;
    if (!element) return;
    pendingFocus.current = null;
    element.focus();
  });
  const focusKey = (key: string) => {
    setFocusedKey(key);
    const element = rowRefs.current.get(key);
    if (element) element.focus();
    else pendingFocus.current = key;
  };

  const workspaceId = explorer.workspaceId;
  const toggleGroup = useCallback(
    (groupId: string, expand?: boolean) => {
      if (expand !== false && collapsedRef.current.has(groupId))
        setShowAll({ workspaceId, all: true });
      setCollapsedGroups((current) => {
        const ids = current.workspaceId === workspaceId ? current.ids : EMPTY_GROUPS;
        const isOpen = !ids.has(groupId);
        if (expand === isOpen) return current;
        const next = new Set(ids);
        if (isOpen) next.add(groupId);
        else next.delete(groupId);
        return { workspaceId, ids: next };
      });
    },
    [workspaceId],
  );

  // Rows keep one callback each across renders and read these through it.
  const live = useRef({ props, toggleGroup });
  live.current = { props, toggleGroup };
  const openRow = useCallback((row: HomeRowModel) => {
    const { props: current, toggleGroup: toggle } = live.current;
    if (row.groupId) {
      toggle(row.groupId);
      return;
    }
    if (row.open !== null) current.onOpenTab(row.open);
    else if (row.fix) current.onShowInTree(row.fix);
  }, []);
  const onRowClick = useCallback(
    (row: HomeRowModel) => {
      setFocusedKey(row.key);
      openRow(row);
    },
    [openRow],
  );
  const onRowMenu = useCallback((row: HomeRowModel, event: MouseEvent) => {
    setFocusedKey(row.key);
    if (row.menu) live.current.props.onRowMenu(row, event);
    else {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  const onKeyDown = (event: KeyboardEvent) => {
    const action = navigateTree(navRows, focusedKey, event.key);
    if (!action) return;
    event.preventDefault();
    const row = rowByKey.get(action.path);
    switch (action.kind) {
      case "focus":
        focusKey(action.path);
        break;
      case "expand":
      case "collapse":
        if (row?.groupId) toggleGroup(row.groupId, action.kind === "expand");
        break;
      case "toggle":
      case "open":
        if (action.path === MORE_KEY) more?.();
        else if (row) openRow(row);
        break;
    }
  };

  const showBand =
    count > 0 ||
    !!explorer.onIncludeArchivedCollections ||
    !!explorer.onRestoreCollection ||
    !!refusal;
  if (!showBand) return null;

  const actions: MenuEntry[] = [];
  if (
    !refusal &&
    !explorer.shareView &&
    explorer.onCollectionsGroupByChange &&
    (count > 0 || groupBy === "app")
  ) {
    actions.push({
      id: "group-by-app",
      label: "Group by app",
      checked: groupBy === "app",
      testId: "collections-group-by-app",
      onSelect: () => explorer.onCollectionsGroupByChange?.(groupBy === "app" ? "none" : "app"),
    });
  }
  if (!refusal && explorer.onIncludeArchivedCollections) {
    const archived = explorer.includeArchivedCollections ?? false;
    actions.push({
      id: "archived",
      label: "Show archived Collections",
      checked: archived,
      testId: "collections-show-archived",
      onSelect: () => explorer.onIncludeArchivedCollections?.(!archived),
    });
  }
  const commands =
    !refusal &&
    (!!explorer.onShowConnections || (!!explorer.onRestoreCollection && !explorer.shareView));
  if (actions.length > 0 && commands) actions.push(MENU_SEPARATOR);
  if (!refusal && explorer.onShowConnections) {
    actions.push({
      id: "connections",
      label: "Show connections",
      testId: "collections-connections",
      onSelect: explorer.onShowConnections,
    });
  }
  if (!refusal && explorer.onRestoreCollection && !explorer.shareView) {
    actions.push({
      id: "restore",
      label: "Restore from recovery file…",
      testId: "collections-restore",
      onSelect: explorer.onRestoreCollection,
    });
  }

  // A read on its way holds one row's height and says nothing, so the tree
  // under it stays put and the band does not claim to be empty too soon.
  const body = refusal ? null : unknown === "failed" && explorer.onRetryCollections ? (
    <RetryRow testId="collections-failed" onRetry={explorer.onRetryCollections} />
  ) : unknown || waitingForApps ? (
    <div aria-hidden className="h-7" />
  ) : null;
  const countLabel = explorer.onMoreDataCollections
    ? `${count} or more Collections`
    : plural(count, "Collection", "Collections");

  return (
    <section
      data-testid="explorer-collections"
      data-explorer-section="collections"
      aria-label="Collections"
      className="pt-1"
    >
      <header
        data-testid="explorer-collections-header"
        data-explorer-section-header="true"
        className="group mx-1 flex h-6 items-center gap-1 rounded-md hover:bg-hover"
      >
        <button
          type="button"
          data-testid="explorer-collections-toggle"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
          className="dohc-focus-row flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left dohc-section-label group-hover:text-muted"
        >
          <ChevronRight
            size={12}
            aria-hidden
            className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
          />
          <span className="min-w-0 truncate">Collections</span>
          {!refusal && count > 0 ? (
            <span
              aria-label={countLabel}
              className="rounded bg-line/70 px-1.5 py-0.5 text-[10px] leading-none text-subtle"
            >
              {count}
              {explorer.onMoreDataCollections ? "+" : null}
            </span>
          ) : null}
        </button>
        {actions.length > 0 ? (
          <SectionActions
            label="Collections actions"
            testId="explorer-collections-actions"
            items={actions}
          />
        ) : null}
        {explorer.shareView ? null : (
          <button
            type="button"
            data-testid="explorer-collections-add"
            aria-label="New Collection"
            title="New Collection"
            onClick={() => explorer.onNewCollection("")}
            className={HEADER_BUTTON}
          >
            <Plus size={13} aria-hidden />
          </button>
        )}
      </header>
      {refusal ? (
        <div className="px-1">
          <CollectionsRefusalRow
            refusal={refusal}
            onKeep={explorer.onKeepCollections}
            onRetry={explorer.onRetryCollections}
          />
        </div>
      ) : null}
      {open ? (
        <>
          {body ? <div className="px-1">{body}</div> : null}
          {navRows.length > 0 ? (
            <ul aria-label="Collections" onKeyDown={onKeyDown} className="m-0 list-none p-0">
              {visibleRows.map((row) => (
                <BandRow
                  key={row.key}
                  row={row}
                  active={row.open !== null && row.open === props.activeTab}
                  tabbable={tabbableKey === row.key}
                  chevronSlot={grouped}
                  registerRef={registerRef}
                  onFocus={setFocusedKey}
                  onPoint={explorer.onRowPointed}
                  onClick={onRowClick}
                  onOpen={openRow}
                  onContextMenu={onRowMenu}
                />
              ))}
              {more ? (
                <li className="px-1">
                  <button
                    type="button"
                    ref={(element) => registerRef(MORE_KEY, element)}
                    data-band-key={MORE_KEY}
                    data-testid="collections-more"
                    tabIndex={tabbableKey === MORE_KEY ? 0 : -1}
                    onFocus={() => setFocusedKey(MORE_KEY)}
                    onClick={more}
                    className="dohc-focus-row flex h-7 w-full items-center rounded-md px-2 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    Show more Collections
                  </button>
                </li>
              ) : null}
            </ul>
          ) : null}
          <ShowMoreButton
            testId="sidebar-collections-more"
            showAll={showingAll}
            total={totalItems}
            hiddenCount={hiddenCount}
            onToggle={() => setShowAll({ workspaceId: explorer.workspaceId, all: !showingAll })}
          />
        </>
      ) : null}
    </section>
  );
}

// One Collections row. Primitives and stable callbacks, so a focus change
// re-renders only the rows it touches.
const BandRow = memo(function BandRow(props: {
  row: HomeRowModel;
  active: boolean;
  tabbable: boolean;
  chevronSlot: boolean;
  registerRef: (key: string, element: HTMLElement | null) => void;
  onFocus: (key: string) => void;
  onPoint?: (path: string, collection: boolean) => void;
  onClick: (row: HomeRowModel) => void;
  onOpen: (row: HomeRowModel) => void;
  onContextMenu: (row: HomeRowModel, event: MouseEvent) => void;
}) {
  const { row, active } = props;
  const [fixMenu, setFixMenu] = useState<"pointer" | "keyboard" | null>(null);
  const rowButton = useRef<HTMLButtonElement | null>(null);
  const rowBox = useRef<HTMLDivElement | null>(null);
  // A cause takes its own line under the name, so the name never gives way
  // to it. The first line keeps the row's 28px, so the mark stays on it.
  const cause = row.unavailable ? row.detail : undefined;
  const fill = active
    ? "bg-selected font-medium text-ink"
    : "text-muted hover:bg-hover hover:text-ink";
  const tone = active ? "text-ink" : "text-subtle";
  const point = () => {
    if (row.open) props.onPoint?.(row.open, false);
  };
  return (
    <li className="px-1">
      <div
        ref={rowBox}
        className={`group relative flex items-center rounded-md transition-colors ${cause ? "" : "h-7"} ${fill}`}
      >
        <button
          type="button"
          ref={(element) => {
            rowButton.current = element;
            props.registerRef(row.key, element);
          }}
          data-band-key={row.key}
          data-testid="collection-row"
          data-path={row.menu?.path}
          data-menu-kind={row.menu?.kind}
          data-menu-object={row.menu?.object ? "true" : undefined}
          data-dataset-id={row.menu?.dataCollection?.datasetId}
          data-dataset-path={row.menu?.dataCollection?.datasetPath}
          data-table-id={row.menu?.dataCollection?.tableId}
          // The Explorer leaves the Menu key and Shift+F10 to a row with its own menu.
          data-own-menu={row.fix ? "" : undefined}
          aria-current={active ? "page" : undefined}
          {...(row.folder ? { "aria-expanded": row.expanded } : {})}
          title={
            row.unavailable ??
            (row.groupId?.startsWith("app:") ? row.groupId.slice(4) : row.menu?.path)
          }
          aria-disabled={row.unavailable && !row.fix ? true : undefined}
          tabIndex={props.tabbable ? 0 : -1}
          onPointerEnter={point}
          onFocus={() => {
            point();
            props.onFocus(row.key);
          }}
          onClick={() => props.onClick(row)}
          {...middleClick(row.open !== null ? () => props.onOpen(row) : undefined)}
          onKeyDown={
            row.fix
              ? (event) => {
                  if (!isContextMenuKey(event)) return;
                  event.preventDefault();
                  setFixMenu("keyboard");
                }
              : undefined
          }
          onContextMenu={(event) => {
            props.onContextMenu(row, event);
            // The browser's own event after the Menu key keeps the keyboard's open.
            if (row.fix) setFixMenu((current) => current ?? "pointer");
          }}
          style={{ paddingLeft: 8 + (row.depth - 1) * 20, paddingRight: row.fix ? 32 : 8 }}
          className={`dohc-focus-row min-w-0 flex-1 items-center rounded-md text-left text-[13px] ${
            cause
              ? `grid grid-rows-[28px_auto] gap-x-2 pb-1 ${props.chevronSlot ? "grid-cols-[auto_auto_minmax(0,1fr)]" : "grid-cols-[auto_minmax(0,1fr)]"}`
              : "flex h-full gap-2"
          }`}
        >
          {props.chevronSlot ? (
            row.folder ? (
              <ChevronRight
                size={12}
                aria-hidden
                className={`-ml-0.5 w-4 shrink-0 text-subtle transition-transform ${row.expanded ? "rotate-90" : ""}`}
              />
            ) : (
              <span aria-hidden className="-ml-0.5 w-4 shrink-0" />
            )
          ) : null}
          {row.glyph ? <RowGlyph glyph={row.glyph} tone={tone} /> : null}
          {/* A row with a cause keeps its sentence as the row's title, so its name has its own. */}
          <span title={cause ? row.label : undefined} className="min-w-0 flex-auto truncate">
            {row.label}
          </span>
          {row.detail ? (
            <span
              className={`min-w-0 truncate text-[12px] ${cause ? "col-[-2/-1] row-start-2 -mt-1 leading-4 text-warning" : "shrink-[999] text-subtle"}`}
            >
              {row.detail}
            </span>
          ) : null}
        </button>
        {row.fix ? (
          <span className="absolute right-1 top-0.5 flex items-center">
            <Menu
              label={`More actions for ${row.label}`}
              items={[
                {
                  id: "show-in-workspace",
                  label: "Show in workspace",
                  testId: "collection-row-show-in-workspace",
                  onSelect: () => props.onClick(row),
                },
              ]}
              open={fixMenu !== null}
              fromKeyboard={fixMenu === "keyboard"}
              // Under the cause line, so the list never covers what it acts on.
              anchor={cause ? rowBox : undefined}
              // Focus goes back to the row, where the arrows and Enter work.
              onOpenChange={(shown) => {
                setFixMenu(shown ? "pointer" : null);
                if (!shown) rowButton.current?.focus();
              }}
              trigger={(trigger) => (
                <button
                  {...trigger}
                  type="button"
                  data-testid="collection-row-menu"
                  aria-label={`More actions for ${row.label}`}
                  title="More actions"
                  tabIndex={-1}
                  className="grid size-6 place-items-center rounded text-subtle opacity-0 hover:bg-hover hover:text-ink aria-expanded:opacity-100 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100"
                >
                  <MoreHorizontal size={13} aria-hidden />
                </button>
              )}
            />
          </span>
        ) : null}
      </div>
    </li>
  );
});

// A Collections row's mark and words. Given a `detail`, the words take focus
// and show it as a tooltip on hover or keyboard focus. The row that holds
// this is the `@container` the tooltip's width keeps within, so the sidebar
// never scrolls sideways to show it.
function CollectionsNote({
  icon: Icon,
  iconClassName,
  words,
  detail,
}: {
  icon: typeof Laptop;
  iconClassName: string;
  words: string;
  detail: string | null;
}) {
  const tooltip = useTooltip();
  return (
    <p {...tooltip.hoverProps} className="relative m-0 flex gap-1.5 text-[12px] text-muted">
      <Icon
        size={12}
        strokeWidth={1.9}
        aria-hidden
        className={`mt-0.5 shrink-0 ${iconClassName}`}
      />
      {detail === null ? (
        <span className="wrap-anywhere">{words}</span>
      ) : (
        <>
          <span {...tooltip.focusProps} tabIndex={0} className="wrap-anywhere rounded">
            {words}
          </span>
          {/* 18px: the tooltip's padding and border, around these words. */}
          <Tooltip {...tooltip.tooltipProps}>
            <span className="block max-w-[calc(100cqw-18px)]">{detail}</span>
          </Tooltip>
        </>
      )}
    </p>
  );
}

// The Collections band when this computer cannot use them: where they are,
// or what went wrong, and the one step that helps. Where another computer
// keeps them, the whole sentence is the row's tooltip, or the row itself
// when main named no computer.
export function CollectionsRefusalRow({
  refusal,
  onKeep,
  onRetry,
}: {
  refusal: CollectionsRefusalRead;
  onKeep?: () => void;
  onRetry?: () => void;
}) {
  const held = HELD_COLLECTIONS_REFUSALS.includes(refusal.kind);
  const named =
    refusal.kind === "elsewhere" && refusal.computer !== null
      ? refusal.computer
      : refusal.kind === "joined"
        ? "another computer"
        : null;
  const words =
    refusal.kind === "unclaimed"
      ? "Choose which computer keeps these Collections"
      : named !== null
        ? `On ${named}`
        : refusal.words;
  return (
    <div
      role="status"
      data-testid="collections-refusal"
      className="@container flex flex-col items-start gap-1.5 px-2 py-1"
    >
      <CollectionsNote
        icon={held ? Laptop : TriangleAlert}
        iconClassName={held ? "text-warning" : "text-danger"}
        words={words}
        detail={named === null ? null : refusal.words}
      />
      <div className="flex flex-wrap gap-1.5">
        {KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind) && onKeep && (
          <SecondaryButton data-testid="collections-keep-here" onClick={() => onKeep()}>
            {USE_THIS_COMPUTER}
          </SecondaryButton>
        )}
        {!LASTING_COLLECTIONS_REFUSALS.includes(refusal.kind) && onRetry && (
          <SecondaryButton onClick={() => onRetry()}>Try again</SecondaryButton>
        )}
      </div>
    </div>
  );
}
