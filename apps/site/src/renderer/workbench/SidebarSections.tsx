import { Tooltip, useTooltip } from "@dohc/collection-views/tooltip";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  Laptop,
  MoreHorizontal,
  Pencil,
  CircleArrowUp,
  Pin,
  PinOff,
  Search,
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
import {
  HELD_COLLECTIONS_REFUSALS,
  KEEPABLE_COLLECTIONS_REFUSALS,
  LASTING_COLLECTIONS_REFUSALS,
  USE_THIS_COMPUTER,
  type CollectionsRefusalRead,
} from "../../../../desktop/src/ipc/errorWords";
import {
  RetryRow,
  ROW_PRESS,
  SecondaryButton,
  SectionActionButton,
} from "../../../../desktop/src/renderer/ui/controls";
import { isComposingKey, isContextMenuKey } from "../../../../desktop/src/renderer/ui/keys";
import { MENU_SEPARATOR, Menu, type MenuEntry } from "../../../../desktop/src/renderer/ui/Menu";
import { middleClick } from "../../../../desktop/src/renderer/ui/middleClick";
import { ISLAND_APP_ROOT } from "../../../../desktop/src/ipc/bridgeConstants";
import { AppMarks, type ExplorerApps } from "./AppsSection";
import type { ExplorerProps } from "./Explorer";
import { appRootFromPin, type HomeGlyph, type HomeRowModel } from "./explorerHomeModel";
import { pinnedAppInitial } from "./pinnedApps";
import { TabGlyph } from "./tabGlyph";
import { siteTabPath } from "../../../../desktop/src/renderer/workbench/workbenchState";

// The parts of the Files sidebar above the workspace tree: Pinned chips,
// bigger accordion App cards with searchable hairline Collection ledgers, and
// a conditional strip for Collections that cannot render as a single Files row.

const SIDEBAR_SECTION_LIMIT = 5;
const APP_LEDGER_LIMIT = 4;
const APP_LEDGER_SEARCH_THRESHOLD = APP_LEDGER_LIMIT + 1;
const HEADING = "flex h-6 min-w-0 items-center px-1.5 text-[12px] font-semibold text-muted";
const EMPTY_ROWS: readonly HomeRowModel[] = [];
const MORE_KEY = "collections:more";

function capRows<T>(
  rows: readonly T[],
  keep: (row: T) => boolean,
  showAll: boolean,
  limit = SIDEBAR_SECTION_LIMIT,
) {
  const visible =
    !showAll && rows.length > limit + 1
      ? rows.filter((row, index) => index < limit || keep(row))
      : rows;
  return { visible, hiddenCount: rows.length - visible.length };
}

function ShowMoreButton(props: {
  testId: string;
  showAll: boolean;
  total: number;
  hiddenCount: number;
  limit?: number;
  className?: string;
  onToggle: () => void;
}) {
  const limit = props.limit ?? SIDEBAR_SECTION_LIMIT;
  if (props.hiddenCount === 0 && !(props.showAll && props.total > limit + 1)) return null;
  return (
    <button
      type="button"
      data-testid={props.testId}
      onClick={props.onToggle}
      className={
        props.className ??
        "dohc-focus-row mx-1 mt-0.5 flex h-7 w-[calc(100%-8px)] cursor-pointer items-center rounded-md px-2 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
      }
    >
      {props.hiddenCount === 0 ? "Show less" : `Show ${props.hiddenCount} more`}
    </button>
  );
}

// An App's tile takes one of the identity hues, from its folder, so the same
// App keeps its color across workspaces and restarts.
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

/** 32×32 App icon tile: custom emoji on neutral fill, or hue initial fallback. */
export function AppIconTile(props: {
  root: string;
  label: string;
  icon?: string | undefined;
  missing?: boolean;
  testId?: string;
}) {
  if (props.icon && !props.missing) {
    return (
      <span
        aria-hidden
        data-testid={props.testId}
        className="grid size-8 shrink-0 place-items-center rounded-lg bg-panel-2"
      >
        <TabGlyph glyph="app" icon={props.icon} size={16} className="text-ink" />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      data-testid={props.testId}
      className={`grid size-8 shrink-0 place-items-center rounded-lg text-[13px] font-semibold leading-none ${props.missing ? "bg-hover text-subtle" : appTileHue(props.root)}`}
    >
      {pinnedAppInitial(props.label)}
    </span>
  );
}

function RowGlyph({ glyph, size, tone }: { glyph: HomeGlyph; size: number; tone: string }) {
  if (glyph.glyph === "folder")
    return <Folder size={size} aria-hidden className={`shrink-0 ${tone}`} />;
  return <TabGlyph glyph={glyph.glyph} icon={glyph.icon} size={size} className={tone} />;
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

// Track when the Menu key or Shift+F10 opened a local menu so the browser's
// follow-up contextmenu event does not reopen it at the pointer.
function useKeyedMenuGuard() {
  const keyed = useRef(false);
  return useCallback(
    (
      onOpen: (at: { x: number; y: number }, keyboard: boolean) => void,
      extraKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void,
    ) => ({
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        extraKeyDown?.(event);
        if (event.defaultPrevented || !isContextMenuKey(event)) return;
        event.preventDefault();
        if (!keyed.current) {
          keyed.current = true;
          window.addEventListener(
            "pointerdown",
            () => {
              keyed.current = false;
            },
            { capture: true, once: true },
          );
        }
        const box = event.currentTarget.getBoundingClientRect();
        onOpen({ x: box.left, y: box.bottom }, true);
      },
      onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
        event.preventDefault();
        event.stopPropagation();
        if (keyed.current) {
          keyed.current = false;
          return;
        }
        onOpen({ x: event.clientX, y: event.clientY }, false);
      },
    }),
    [],
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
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
  const menuTrigger = useKeyedMenuGuard();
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
      className="px-1 pt-2"
    >
      <h3 data-explorer-section-header="true" className={`m-0 ${HEADING}`}>
        Pinned
      </h3>
      <div className="flex flex-wrap gap-1 px-1.5 pt-1">
        {visible.map((row) => {
          const missing = Boolean(row.unavailable);
          const active = row.open !== null && row.open === props.activeTab;
          const menuOpen = menu?.key === row.key;
          return (
            <button
              key={row.key}
              type="button"
              data-testid="sidebar-pinned-row"
              data-pin={row.pin ?? ""}
              data-path={row.menu?.path}
              data-missing={missing ? "true" : undefined}
              data-active={active ? "true" : "false"}
              aria-current={active ? "page" : undefined}
              aria-haspopup="menu"
              title={missing ? `${row.label}\n${row.unavailable}` : (row.menu?.path ?? row.label)}
              onClick={() => {
                if (row.open !== null || row.menu !== null) props.onOpen(row);
              }}
              {...middleClick(
                row.open !== null && props.onOpenBeside
                  ? () => props.onOpenBeside!(row.open!)
                  : row.open !== null || row.menu !== null
                    ? () => props.onOpen(row)
                    : undefined,
              )}
              {...menuTrigger((at, keyboard) => setMenu({ key: row.key, at, keyboard }))}
              className={`dohc-focus-row inline-flex h-6 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-[12px] transition-colors ${ROW_PRESS} ${
                active
                  ? "bg-selected font-medium text-ink"
                  : menuOpen
                    ? "bg-hover text-ink"
                    : missing
                      ? "bg-panel-2 text-muted hover:bg-hover"
                      : "bg-panel-2 text-ink hover:bg-hover"
              }`}
            >
              {row.glyph ? (
                <RowGlyph glyph={row.glyph} size={12} tone={active ? "text-ink" : "text-subtle"} />
              ) : null}
              <span className="min-w-0 truncate">{row.label}</span>
              {row.detail ? (
                <span className="shrink-0 text-[11px] text-subtle">{row.detail}</span>
              ) : null}
            </button>
          );
        })}
      </div>
      <ShowMoreButton
        testId="sidebar-pinned-more"
        showAll={showAll}
        total={props.rows.length}
        hiddenCount={hiddenCount}
        onToggle={() => setShowAll((open) => !open)}
      />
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

// One vertical ledger row, shared by expanded App cards and the fallback
// Collections strip. Keeps every Explorer band menu and broken-row contract.
const CollectionLedgerRow = memo(function CollectionLedgerRow(props: {
  row: HomeRowModel;
  active: boolean;
  tabbable: boolean;
  registerRef: (key: string, element: HTMLElement | null) => void;
  onFocus: (key: string) => void;
  onPoint?: (path: string, collection: boolean) => void;
  onClick: (row: HomeRowModel) => void;
  onOpenBeside?: (path: string) => void;
  onContextMenu: (row: HomeRowModel, event: MouseEvent) => void;
}) {
  const { row, active } = props;
  const [fixMenu, setFixMenu] = useState<"pointer" | "keyboard" | null>(null);
  const rowButton = useRef<HTMLButtonElement | null>(null);
  const rowBox = useRef<HTMLDivElement | null>(null);
  const cause = row.unavailable ? row.detail : undefined;
  const tone = active ? "text-ink" : "text-subtle";
  const point = () => {
    if (row.open) props.onPoint?.(row.open, false);
  };
  const buttonProps = {
    type: "button" as const,
    ref: (element: HTMLButtonElement | null) => {
      rowButton.current = element;
      props.registerRef(row.key, element);
    },
    "data-band-key": row.key,
    "data-testid": "collection-row",
    "data-path": row.menu?.path,
    "data-menu-kind": row.menu?.kind,
    "data-menu-object": row.menu?.object ? "true" : undefined,
    "data-dataset-id": row.menu?.dataCollection?.datasetId,
    "data-dataset-path": row.menu?.dataCollection?.datasetPath,
    "data-table-id": row.menu?.dataCollection?.tableId,
    // The Explorer leaves the Menu key and Shift+F10 to a row with its own menu.
    "data-own-menu": row.fix ? "" : undefined,
    "aria-current": active ? ("page" as const) : undefined,
    "aria-disabled": row.unavailable && !row.fix ? true : undefined,
    title: row.unavailable ?? row.menu?.path,
    tabIndex: props.tabbable ? 0 : -1,
    onPointerEnter: point,
    onFocus: () => {
      point();
      props.onFocus(row.key);
    },
    onClick: () => props.onClick(row),
  };

  if (cause) {
    return (
      <li>
        <div
          ref={rowBox}
          className="group relative flex w-full items-center text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <button
            {...buttonProps}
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
              if (row.fix) setFixMenu((current) => current ?? "pointer");
            }}
            className={`dohc-focus-row grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 py-1.5 pl-2.5 text-left text-[12px] ${
              row.fix ? "pr-8" : "pr-2.5"
            }`}
          >
            {row.glyph ? <RowGlyph glyph={row.glyph} size={13} tone={tone} /> : null}
            <span title={row.label} className="min-w-0 truncate text-ink">
              {row.label}
            </span>
            <span className="col-start-2 min-w-0 truncate text-[11px] leading-4 text-warning">
              {cause}
            </span>
          </button>
          {row.fix ? (
            <span className="absolute right-1 top-1 flex items-center">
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
                anchor={rowBox}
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
  }

  return (
    <li>
      <button
        {...buttonProps}
        {...middleClick(
          row.open !== null
            ? () => (props.onOpenBeside ? props.onOpenBeside(row.open!) : props.onClick(row))
            : undefined,
        )}
        onContextMenu={(event) => props.onContextMenu(row, event)}
        className={`dohc-focus-row flex h-7 w-full cursor-pointer items-center gap-2 px-2.5 text-left text-[12px] transition-colors ${ROW_PRESS} ${
          active
            ? "bg-selected font-medium text-ink"
            : row.detail
              ? "text-muted hover:bg-hover hover:text-ink"
              : "text-ink hover:bg-hover"
        }`}
      >
        {row.glyph ? <RowGlyph glyph={row.glyph} size={13} tone={tone} /> : null}
        <span className="min-w-0 flex-1 truncate">{row.label}</span>
        {row.detail ? <span className="shrink-0 text-[11px] text-subtle">{row.detail}</span> : null}
      </button>
    </li>
  );
});

// Hairline-divided vertical list of Collections with roving keyboard nav,
// soft row cap, optional inline search (when large), and server paging.
function CollectionLedger(props: {
  rows: readonly HomeRowModel[];
  activeTab: string | null;
  ariaLabel: string;
  limit: number;
  searchThreshold?: number;
  searchPlaceholder?: string;
  showMoreTestId: string;
  onMoreFromServer?: () => void;
  onPoint?: (path: string, collection: boolean) => void;
  onOpen: (row: HomeRowModel) => void;
  onOpenBeside?: (path: string) => void;
  onRowMenu: (row: HomeRowModel, event: MouseEvent) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");
  const showSearch =
    props.searchThreshold !== undefined && props.rows.length >= props.searchThreshold;
  const trimmed = showSearch ? query.trim().toLowerCase() : "";
  const filtered = useMemo(
    () =>
      trimmed ? props.rows.filter((row) => row.label.toLowerCase().includes(trimmed)) : props.rows,
    [props.rows, trimmed],
  );
  const { visible: visibleRows, hiddenCount } = useMemo(
    () =>
      trimmed
        ? { visible: filtered, hiddenCount: 0 }
        : capRows(
            filtered,
            (row) => row.open !== null && row.open === props.activeTab,
            showAll,
            props.limit,
          ),
    [filtered, props.activeTab, props.limit, showAll, trimmed],
  );
  const more = hiddenCount > 0 ? undefined : props.onMoreFromServer;

  const navKeys = useMemo(() => {
    const out = visibleRows.map((row) => row.key);
    if (more) out.push(MORE_KEY);
    return out;
  }, [visibleRows, more]);
  const rowByKey = useMemo(() => new Map(visibleRows.map((row) => [row.key, row])), [visibleRows]);

  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const tabbableKey =
    focusedKey !== null && (rowByKey.has(focusedKey) || focusedKey === MORE_KEY)
      ? focusedKey
      : (navKeys[0] ?? null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const registerRef = useCallback((key: string, element: HTMLElement | null) => {
    if (element) rowRefs.current.set(key, element);
    else rowRefs.current.delete(key);
  }, []);
  const focusKey = (key: string) => {
    setFocusedKey(key);
    rowRefs.current.get(key)?.focus();
  };

  const live = useRef(props);
  live.current = props;
  const onRowClick = useCallback((row: HomeRowModel) => {
    setFocusedKey(row.key);
    live.current.onOpen(row);
  }, []);
  const onRowMenu = useCallback((row: HomeRowModel, event: MouseEvent) => {
    setFocusedKey(row.key);
    if (row.menu) live.current.onRowMenu(row, event);
    else {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || navKeys.length === 0) return;
    const targetKey =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-band-key]")?.dataset.bandKey
        : undefined;
    const current = targetKey ?? focusedKey;
    const at = current ? navKeys.indexOf(current) : -1;
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        focusKey(navKeys[at === -1 ? 0 : Math.min(navKeys.length - 1, at + 1)]!);
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        focusKey(navKeys[at === -1 ? navKeys.length - 1 : Math.max(0, at - 1)]!);
        break;
      }
      case "Home":
        event.preventDefault();
        focusKey(navKeys[0]!);
        break;
      case "End":
        event.preventDefault();
        focusKey(navKeys[navKeys.length - 1]!);
        break;
      case "Enter":
      case " ": {
        if (!targetKey) return;
        event.preventDefault();
        if (targetKey === MORE_KEY) more?.();
        else {
          const row = rowByKey.get(targetKey);
          if (row) live.current.onOpen(row);
        }
        break;
      }
    }
  };

  return (
    <div className="bg-panel">
      {showSearch ? (
        <div className="border-b border-line p-1.5">
          <div className="flex h-6 items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-subtle focus-within:border-ink">
            <Search size={12} aria-hidden className="shrink-0" />
            <input
              type="text"
              data-testid="sidebar-app-collections-filter"
              aria-label={props.searchPlaceholder ?? "Filter Collections"}
              placeholder={props.searchPlaceholder ?? "Filter Collections…"}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-[11px] text-ink outline-none placeholder:text-subtle"
            />
          </div>
        </div>
      ) : null}
      {visibleRows.length === 0 && trimmed ? (
        <p className="m-0 px-2.5 py-2 text-[11px] text-subtle">
          {props.onMoreFromServer ? "No loaded Collections match." : "No matching Collections."}
        </p>
      ) : null}
      {navKeys.length > 0 ? (
        <ul
          aria-label={props.ariaLabel}
          onKeyDown={onKeyDown}
          className="m-0 list-none divide-y divide-line p-0"
        >
          {visibleRows.map((row) => (
            <CollectionLedgerRow
              key={row.key}
              row={row}
              active={row.open !== null && row.open === props.activeTab}
              tabbable={tabbableKey === row.key}
              registerRef={registerRef}
              onFocus={setFocusedKey}
              onPoint={props.onPoint}
              onClick={onRowClick}
              onOpenBeside={props.onOpenBeside}
              onContextMenu={onRowMenu}
            />
          ))}
          {more ? (
            <li>
              <button
                type="button"
                ref={(element) => registerRef(MORE_KEY, element)}
                data-band-key={MORE_KEY}
                data-testid="collections-more"
                tabIndex={tabbableKey === MORE_KEY ? 0 : -1}
                onFocus={() => setFocusedKey(MORE_KEY)}
                onClick={more}
                className="dohc-focus-row flex h-7 w-full cursor-pointer items-center px-2.5 text-left text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                Show more Collections
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
      {!trimmed ? (
        <ShowMoreButton
          testId={props.showMoreTestId}
          showAll={showAll}
          total={filtered.length}
          hiddenCount={hiddenCount}
          limit={props.limit}
          className="dohc-focus-row flex h-7 w-full cursor-pointer items-center border-t border-line px-2.5 text-left text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
          onToggle={() => setShowAll((open) => !open)}
        />
      ) : null}
    </div>
  );
}

export function AppsSection(props: {
  apps: ExplorerApps;
  pinnedRows: readonly HomeRowModel[];
  collectionsByApp?: ReadonlyMap<string, readonly HomeRowModel[]>;
  onMoreCollections?: () => void;
  activeTab: string | null;
  shareView: boolean;
  addWorkshopIsland?: () => void;
  onOpen: (tabPath: string) => void;
  onOpenBeside?: (tabPath: string) => void;
  onUnpin?: (pin: string) => void;
  onFolderMenu: (root: string, at: { x: number; y: number }, keyboard: boolean) => void;
  onCollectionMenu?: (row: HomeRowModel, event: MouseEvent) => void;
  onShowInTree?: (paths: readonly string[]) => void;
  onCollectionPointed?: (path: string, collection: boolean) => void;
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
  const menuTrigger = useKeyedMenuGuard();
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
          summary: site?.summary,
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
        summary: site.summary,
        tabPath: siteTabPath(site.root) as string | null,
        detail: undefined as string | undefined,
        unavailable: undefined as string | undefined,
      }));
    return [...pinned, ...unpinned];
  }, [detected, props.pinnedRows]);

  const activeCollectionOwner = useMemo(() => {
    if (!props.activeTab || !props.collectionsByApp) return null;
    for (const row of rows) {
      const owned = props.collectionsByApp.get(row.root);
      if (owned?.some((c) => c.open !== null && c.open === props.activeTab)) return row.root;
    }
    return null;
  }, [props.activeTab, props.collectionsByApp, rows]);

  // Single-open accordion: closed by default, auto-opens the owner card when
  // an App's Collection becomes active, while manual toggles still win.
  const [openRoot, setOpenRoot] = useState<string | null>(() => activeCollectionOwner);
  const lastAutoOpened = useRef<string | null>(
    activeCollectionOwner ? `${props.activeTab ?? ""}|${activeCollectionOwner}` : null,
  );
  useEffect(() => {
    if (!activeCollectionOwner || !props.activeTab) {
      lastAutoOpened.current = null;
      return;
    }
    const token = `${props.activeTab}|${activeCollectionOwner}`;
    if (lastAutoOpened.current === token) return;
    lastAutoOpened.current = token;
    setOpenRoot(activeCollectionOwner);
  }, [activeCollectionOwner, props.activeTab]);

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

  const live = useRef(props);
  live.current = props;
  const openCollection = useCallback((row: HomeRowModel) => {
    if (row.open !== null) live.current.onOpen(row.open);
    else if (row.fix) live.current.onShowInTree?.(row.fix);
  }, []);
  const onCollectionMenu = useCallback((row: HomeRowModel, event: MouseEvent) => {
    if (row.menu && live.current.onCollectionMenu) live.current.onCollectionMenu(row, event);
    else {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  if (!failed && rows.length === 0 && props.shareView) return null;

  const collapsible = failed || rows.length > 0;
  const collectionsFor = (root: string) => props.collectionsByApp?.get(root) ?? EMPTY_ROWS;
  const keepApp = (row: (typeof rows)[number]) =>
    row.pinned ||
    row.root === renamingRoot ||
    (row.tabPath !== null && row.tabPath === props.activeTab) ||
    collectionsFor(row.root).some((c) => c.open !== null && c.open === props.activeTab);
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
  const openAppMenu = (
    row: (typeof rows)[number],
    at: { x: number; y: number },
    keyboard: boolean,
  ) => {
    if (!row.missing && row.site && row.root !== "." && row.root !== "") {
      props.onFolderMenu(row.root, at, keyboard);
    } else {
      setMenu({ key: row.root, at, keyboard });
    }
  };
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
      className="px-1 pt-2"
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
            className={`dohc-focus-row flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 text-left font-semibold text-muted transition-colors ${ROW_PRESS} hover:bg-hover`}
          >
            <Chevron size={13} aria-hidden />
            <span className="truncate">Apps</span>
          </button>
        ) : (
          <h3 className={`m-0 flex-1 ${HEADING}`}>
            <span className="truncate">Apps</span>
          </h3>
        )}
        {props.addWorkshopIsland || props.apps.onNewApp ? (
          <SectionActions
            label="Apps actions"
            testId="explorer-apps-actions"
            items={[
              ...(props.apps.onNewApp
                ? [{ id: "new-app", label: "New app", onSelect: props.apps.onNewApp }]
                : []),
              ...(props.addWorkshopIsland
                ? [
                    {
                      id: "add-workshop-island",
                      label: "Add Workshop Island",
                      onSelect: props.addWorkshopIsland,
                    },
                  ]
                : []),
            ]}
          />
        ) : null}
      </div>
      {collapsible ? (
        <div id={listId}>
          {failed ? (
            <RetryRow testId="sites-failed" onRetry={props.apps.retry}>
              dohc could not load apps.
            </RetryRow>
          ) : null}
          {visible.length > 0 ? (
            <div className="flex flex-wrap gap-1 px-1 pt-1">
              {visible.map((row) => {
                const owned = collectionsFor(row.root);
                const appActive = row.tabPath !== null && row.tabPath === props.activeTab;
                const trayOpen = owned.length > 0 && openRoot === row.root;
                const menuOpen = menu?.key === row.root;
                const tile =
                  row.pinned &&
                  !expanded &&
                  !row.missing &&
                  row.site?.authority.kind !== "share" &&
                  !row.site?.diagnostics.length &&
                  !owned.length &&
                  renamingRoot !== row.root &&
                  !(row.root === ISLAND_APP_ROOT && props.apps.islandUpdate);
                const icon = (
                  <AppIconTile
                    root={row.root}
                    label={row.label}
                    icon={row.icon}
                    missing={row.missing}
                    testId="sidebar-app-tile"
                  />
                );
                const summary = row.missing ? undefined : row.summary;
                const collectionCountLabel =
                  owned.length > 0 ? `${owned.length}${props.onMoreCollections ? "+" : ""}` : null;
                const subtitle = row.missing
                  ? (row.detail ?? "Missing")
                  : summary
                    ? summary
                    : owned.length > 0
                      ? `${collectionCountLabel} ${owned.length === 1 && !props.onMoreCollections ? "Collection" : "Collections"}`
                      : "App";
                const baseTitle = row.missing
                  ? `${row.label}\n${row.unavailable}`
                  : row.root === "." || row.root === ""
                    ? row.label
                    : row.root;
                const appTitle = summary ? `${baseTitle}\n${summary}` : baseTitle;
                return (
                  <div
                    key={row.root}
                    data-testid="sidebar-app-card"
                    data-app-root={row.root}
                    className={`min-w-0 overflow-hidden rounded-lg transition-colors ${tile ? "" : "w-full"} ${
                      appActive ? "forced-colors:outline" : ""
                    }`}
                  >
                    {renamingRoot === row.root ? (
                      <div
                        data-testid="sidebar-app-rename-row"
                        className="flex min-h-12 items-center gap-2.5 bg-selected px-2.5 py-2"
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
                    ) : (
                      <div
                        className={`group/nav flex items-center gap-0.5 transition-colors ${
                          appActive ? "bg-selected" : menuOpen ? "bg-hover" : "hover:bg-hover"
                        }`}
                      >
                        <button
                          ref={(el) => {
                            if (el) rowRefs.current.set(row.root, el);
                            else rowRefs.current.delete(row.root);
                          }}
                          type="button"
                          data-testid="sidebar-app-row"
                          data-active={appActive ? "true" : "false"}
                          data-app-root={row.root}
                          data-pinned={row.pinned ? "true" : undefined}
                          data-missing={row.missing ? "true" : undefined}
                          aria-label={
                            row.missing && subtitle !== "Missing"
                              ? `${row.label}, ${subtitle}, Missing`
                              : undefined
                          }
                          aria-current={appActive ? "page" : undefined}
                          aria-haspopup="menu"
                          title={tile ? row.label : appTitle}
                          onClick={() => {
                            if (row.tabPath) props.onOpen(row.tabPath);
                          }}
                          {...middleClick(
                            row.tabPath
                              ? () =>
                                  props.onOpenBeside
                                    ? props.onOpenBeside(row.tabPath!)
                                    : props.onOpen(row.tabPath!)
                              : undefined,
                          )}
                          {...menuTrigger(
                            (at, keyboard) => openAppMenu(row, at, keyboard),
                            (event) => {
                              if (
                                props.onStartRename &&
                                !row.missing &&
                                row.site &&
                                event.key === "F2"
                              ) {
                                event.preventDefault();
                                props.onStartRename(row.root);
                              }
                            },
                          )}
                          className={`dohc-focus-row flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left ${tile ? "p-1" : "py-1 pl-1.5 pr-1"} ${ROW_PRESS}`}
                        >
                          {icon}
                          <span className={tile ? "sr-only" : "min-w-0 flex-1"}>
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`min-w-0 truncate text-[13px] leading-4 ${
                                  row.missing ? "text-muted" : "font-medium text-ink"
                                }`}
                              >
                                {row.label}
                              </span>
                              {row.site ? <AppMarks app={row.site} /> : null}
                              {row.root === ISLAND_APP_ROOT && props.apps.islandUpdate ? (
                                <span
                                  data-testid="island-update-mark"
                                  role="img"
                                  aria-label="Update available"
                                  title="Update available"
                                  className="shrink-0 text-warning"
                                >
                                  <CircleArrowUp size={13} aria-hidden />
                                </span>
                              ) : null}
                              {row.pinned && !row.missing ? (
                                <Pin size={11} aria-hidden className="shrink-0 text-subtle" />
                              ) : null}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] leading-4 text-subtle">
                              {subtitle}
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          hidden={tile}
                          aria-label={`More actions for ${row.label}`}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          title="More actions"
                          onClick={(event) => {
                            event.stopPropagation();
                            const box = event.currentTarget.getBoundingClientRect();
                            openAppMenu(row, { x: box.left, y: box.bottom }, event.detail === 0);
                          }}
                          className={`grid size-6 shrink-0 cursor-pointer place-items-center rounded text-subtle transition-opacity hover:bg-hover hover:text-ink ${
                            menuOpen
                              ? "opacity-100"
                              : "opacity-0 group-hover/nav:opacity-100 group-focus-within/nav:opacity-100"
                          }`}
                        >
                          <MoreHorizontal size={13} aria-hidden />
                        </button>
                        {owned.length > 0 ? (
                          <button
                            type="button"
                            data-testid="sidebar-app-collections-toggle"
                            aria-expanded={trayOpen}
                            aria-label={`${trayOpen ? "Hide" : "Show"} ${plural(owned.length, "Collection", "Collections")} for ${row.label}`}
                            title={
                              trayOpen
                                ? `Hide ${plural(owned.length, "Collection", "Collections")}`
                                : `Show ${plural(owned.length, "Collection", "Collections")}`
                            }
                            onClick={() =>
                              setOpenRoot((current) => (current === row.root ? null : row.root))
                            }
                            className={`dohc-focus-row shrink-0 cursor-pointer rounded-md text-subtle transition-colors hover:bg-panel-2 hover:text-ink ${
                              summary
                                ? "inline-flex h-6 items-center justify-center gap-0.5 px-1"
                                : "grid size-6 place-items-center"
                            }`}
                          >
                            {summary && collectionCountLabel ? (
                              <span
                                aria-hidden
                                data-testid="sidebar-app-collection-count"
                                className="text-[11px] tabular-nums"
                              >
                                {collectionCountLabel}
                              </span>
                            ) : null}
                            {trayOpen ? (
                              <ChevronDown size={13} aria-hidden />
                            ) : (
                              <ChevronRight size={13} aria-hidden />
                            )}
                          </button>
                        ) : null}
                      </div>
                    )}
                    {trayOpen ? (
                      <div data-testid="sidebar-app-collections" className="border-t border-line">
                        <CollectionLedger
                          rows={owned}
                          activeTab={props.activeTab}
                          ariaLabel={`${row.label} Collections`}
                          limit={APP_LEDGER_LIMIT}
                          searchThreshold={APP_LEDGER_SEARCH_THRESHOLD}
                          searchPlaceholder={`Filter ${owned.length}${props.onMoreCollections ? "+" : ""} Collections…`}
                          showMoreTestId="sidebar-app-collections-more"
                          onMoreFromServer={props.onMoreCollections}
                          onPoint={props.onCollectionPointed}
                          onOpen={openCollection}
                          onOpenBeside={props.onOpenBeside}
                          onRowMenu={onCollectionMenu}
                        />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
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
        <SectionActionButton {...trigger} testId={props.testId} label={props.label}>
          <MoreHorizontal size={13} aria-hidden />
        </SectionActionButton>
      )}
    />
  );
}

// Conditional strip above Files for Collections states that cannot appear as a
// single folder row in the tree: host refusals, failed reads, broken or
// share-omitted datasets, workspace-root datasets, and multi-table standalone
// datasets. Renders nothing in ordinary workspaces.
export function CollectionsStrip(props: {
  explorer: ExplorerProps;
  rows: readonly HomeRowModel[];
  activeTab: string | null;
  onOpenTab: (path: string) => void;
  onOpenBeside?: (path: string) => void;
  onRowMenu: (row: HomeRowModel, event: MouseEvent) => void;
  onShowInTree: (paths: readonly string[]) => void;
}) {
  const { explorer, rows } = props;
  const refusal = explorer.collectionsRefusal ?? null;
  const unknown = refusal ? undefined : explorer.collectionsUnknown;
  const showFailed = !refusal && unknown === "failed" && !!explorer.onRetryCollections;
  const showReading = !refusal && unknown === "reading" && rows.length === 0;
  const showRows = !refusal && rows.length > 0;
  if (!refusal && !showFailed && !showReading && !showRows) return null;

  const openRow = (row: HomeRowModel) => {
    if (row.open !== null) props.onOpenTab(row.open);
    else if (row.fix) props.onShowInTree(row.fix);
  };

  return (
    <section
      data-testid="explorer-collections"
      data-explorer-section="collections"
      aria-label="Collections"
      className="px-2 pt-1.5"
    >
      {refusal ? (
        <CollectionsRefusalRow
          refusal={refusal}
          onKeep={explorer.onKeepCollections}
          onRetry={explorer.onRetryCollections}
        />
      ) : null}
      {showFailed ? (
        <RetryRow testId="collections-failed" onRetry={explorer.onRetryCollections!} />
      ) : null}
      {showReading ? <div aria-hidden className="h-7" /> : null}
      {showRows ? (
        <div className="overflow-hidden rounded-[10px] border border-line bg-bg">
          <CollectionLedger
            rows={rows}
            activeTab={props.activeTab}
            ariaLabel="Collections"
            limit={SIDEBAR_SECTION_LIMIT}
            showMoreTestId="sidebar-collections-more"
            onMoreFromServer={explorer.onMoreDataCollections}
            onPoint={explorer.onRowPointed}
            onOpen={openRow}
            onOpenBeside={props.onOpenBeside}
            onRowMenu={props.onRowMenu}
          />
        </div>
      ) : null}
    </section>
  );
}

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
      className="@container flex flex-col items-start gap-1.5 px-1 py-1"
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
