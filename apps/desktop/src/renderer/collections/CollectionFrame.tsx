import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  CalendarDays,
  ChevronDown,
  Copy,
  Keyboard,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  SquareKanban,
  Table,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import {
  FieldError,
  GhostButton,
  IconButton,
  PrimaryButton,
  SecondaryButton,
} from "../ui/controls";
import { MENU_EDGE_PX, MENU_GAP_PX, Menu, type MenuEntry, type MenuItem } from "../ui/Menu";
import { useDismiss } from "../ui/useDismiss";
import { ObjectGlyph } from "../ui/KindGlyph";
import { IconPicker } from "../IconPicker";
import { PortalOverlays } from "../Overlay";
import { inputClass, selectClass } from "./FieldForm";
import "./collectionFrame.css";

// The page both kinds of Collection draw in: the name and its status, the
// view tabs, the toolbar, and one actions menu. The frame owns the layout and
// the controls. Each page gives it what to show and what each control does,
// and keeps its own records, views and writes.
//
// Open menus and popovers are the frame's own state, so they draw the frame
// again and never the page: the page's children keep their identity.

export type CollectionViewKind = "table" | "board" | "calendar";

const VIEW_KINDS: ReadonlyArray<{ kind: CollectionViewKind; name: string; icon: typeof Table }> = [
  { kind: "table", name: "Table", icon: Table },
  { kind: "board", name: "Board", icon: SquareKanban },
  { kind: "calendar", name: "Calendar", icon: CalendarDays },
];
const kindOf = (kind: CollectionViewKind) =>
  VIEW_KINDS.find((entry) => entry.kind === kind) ?? VIEW_KINDS[0]!;

export interface CollectionFrameTab {
  id: string;
  name: string;
  kind: CollectionViewKind;
  /** A saved view, which its menu renames, edits or deletes. */
  saved?: boolean;
}

export interface CollectionFrameField {
  id: string;
  name: string;
}

export interface NewCollectionView {
  name: string;
  kind: CollectionViewKind;
  groupBy?: string;
  dateField?: string;
}

/** What someone who can save views does with them. Without it, the tabs only switch. */
export interface CollectionFrameViews {
  groupFields: readonly CollectionFrameField[];
  dateFields: readonly CollectionFrameField[];
  onAddDateField?: () => void;
  nameMaxLength?: number;
  /** Saves a new view and opens it. Answers what went wrong as a sentence, or null. */
  create: (view: NewCollectionView) => Promise<string | null>;
  rename: (id: string, name: string) => Promise<string | null>;
  /** Duplicates a saved view and opens the copy. */
  duplicate?: (id: string) => void;
  /** Deletes a view. The page reports a failure, and offers Undo where it has one. */
  remove: (id: string) => void;
  /** Opens the page's editor for a view's search, sort and filters. */
  onEdit?: (id: string) => void;
}

/** The field the open view groups or places records by, which its menu changes. */
export interface CollectionFrameViewField {
  /** What the choice is, such as "Group board by": the menu's name and the control's tooltip. */
  label: string;
  prefix: string;
  value: string | undefined;
  options: readonly CollectionFrameField[];
  onChange: (id: string) => void;
}

export interface CollectionFrameCommand {
  id: string;
  label: string;
  icon?: ReactNode;
  count?: number;
  onSelect: () => void;
  disabled?: boolean;
  /** Why a disabled command cannot run, on a second line. */
  reason?: string;
  testId?: string;
}

export interface CollectionFrameMenuSection {
  label: string;
  /** A command this person cannot use is left out, as null, false or undefined. */
  commands: ReadonlyArray<CollectionFrameCommand | null | false | undefined>;
}

export interface CollectionFrameAction {
  atTitle?: boolean;
  id: string;
  label: string;
  icon?: ReactNode;
  onClick: (opener: HTMLButtonElement) => void;
  disabled?: boolean;
}

export interface CollectionFrameQueryChip {
  id: string;
  label: string;
  onEdit?: (opener: HTMLButtonElement) => void;
  onRemove?: () => void;
}

export interface CollectionFrameActiveQuery {
  items: readonly CollectionFrameQueryChip[];
  disabled?: boolean;
  onClearAll?: () => void;
}

export interface CollectionFrameProps extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  name: string;
  icon?: string;
  onSetIcon?: (icon: string | undefined) => void;
  /** How many records, in the page's own true words, such as "7 records" or "50 records on this page". */
  count?: string;
  /** What the page says beside the name: a failed read with its Retry, paused writes, a failed write. */
  status?: ReactNode;
  showTabs?: boolean;
  /** A canvas widget's head and … menu hold every control but Filter and search, which show with `tools`. */
  widget?: { tools: boolean };
  tabs: readonly CollectionFrameTab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onTabPointed?: (tab: CollectionFrameTab) => void;
  /** Holds the tabs and their controls, as while a form is open. */
  tabsDisabled?: boolean;
  views?: CollectionFrameViews;
  viewField?: CollectionFrameViewField;
  activeQuery?: CollectionFrameActiveQuery;
  search?: {
    hint?: string;
    value: string;
    onChange: (value: string) => void;
    onSubmit: (value?: string) => void;
    disabled?: boolean;
  };
  actions?: readonly CollectionFrameAction[];
  /** `disabled`: what holds the side panel must end before the ⚡ panel can take it. */
  automations?: { open: boolean; count: number; onToggle: () => void; disabled?: boolean };
  newRecord?: { onClick: (opener: HTMLElement) => void; disabled?: boolean };
  /** The actions menu's accessible name and tooltip. */
  menuLabel: string;
  menu: readonly CollectionFrameMenuSection[];
  /** A panel docked at the right of the view: automations, or the open record. */
  panel?: ReactNode;
  children: ReactNode;
}

export function CollectionFrame({
  name,
  icon,
  onSetIcon,
  count,
  status,
  showTabs = true,
  widget,
  tabs,
  activeTabId,
  onSelectTab,
  onTabPointed,
  tabsDisabled = false,
  views,
  viewField,
  activeQuery,
  search,
  actions,
  automations,
  newRecord,
  menuLabel,
  menu,
  panel,
  children,
  className,
  ...rest
}: CollectionFrameProps) {
  const [iconPickerAt, setIconPickerAt] = useState<{ x: number; y: number } | null>(null);
  const iconButtonRef = useRef<HTMLButtonElement | null>(null);
  const openIconPicker = () => {
    if (iconPickerAt) {
      setIconPickerAt(null);
      return;
    }
    const box = iconButtonRef.current?.getBoundingClientRect();
    setIconPickerAt({ x: box?.left ?? 20, y: (box?.bottom ?? 52) + 4 });
  };
  return (
    <section
      {...rest}
      data-testid="collection-page"
      aria-label={name}
      className={`dohc-collection-frame @container/collection flex min-h-0 min-w-0 flex-1 flex-col bg-bg${className ? ` ${className}` : ""}`}
    >
      {!widget && (
        <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 pt-3 @min-[520px]/collection:px-4 @min-[520px]/collection:pt-4">
          <div className="flex min-w-0 flex-[999_1_224px] items-center gap-x-2.5 @max-[520px]/collection:grid @max-[520px]/collection:flex-[999_1_125px] @max-[520px]/collection:grid-cols-[auto_minmax(0,1fr)] @max-[520px]/collection:gap-x-2">
            {onSetIcon ? (
              <>
                <button
                  ref={iconButtonRef}
                  type="button"
                  data-testid="collection-icon"
                  aria-label={icon ? "Change icon" : "Set icon"}
                  title={icon ? "Change icon" : "Set icon"}
                  aria-expanded={iconPickerAt !== null}
                  aria-haspopup="dialog"
                  onClick={openIconPicker}
                  className="dohc-focus-row row-span-2 grid size-8 shrink-0 place-items-center rounded-lg bg-hue-teal/10 text-hue-teal transition-colors hover:bg-hover hover:text-ink"
                >
                  <ObjectGlyph kind="collection" icon={icon} size={16} />
                </button>
                {iconPickerAt
                  ? createPortal(
                      <IconPicker
                        icon={icon}
                        style={{
                          position: "fixed",
                          left: Math.max(8, Math.min(iconPickerAt.x, window.innerWidth - 280)),
                          top: Math.max(8, Math.min(iconPickerAt.y, window.innerHeight - 280)),
                        }}
                        onChoose={(next) => {
                          setIconPickerAt(null);
                          onSetIcon(next);
                        }}
                        onRemove={() => {
                          setIconPickerAt(null);
                          onSetIcon(undefined);
                        }}
                        onClose={() => setIconPickerAt(null)}
                        returnFocus={() => iconButtonRef.current}
                      />,
                      document.body,
                    )
                  : null}
              </>
            ) : (
              <span
                aria-hidden
                data-testid="collection-icon"
                className="row-span-2 grid size-8 shrink-0 place-items-center rounded-lg bg-hue-teal/10 text-hue-teal"
              >
                <ObjectGlyph kind="collection" icon={icon} size={16} />
              </span>
            )}
            <h1 className="m-0 flex min-w-0 items-center gap-2 text-xl font-semibold tracking-tight text-ink @max-[520px]/collection:text-base">
              <span className="truncate" title={name}>
                {name}
              </span>
            </h1>
            {count !== undefined ? (
              <span
                data-testid="collection-record-count"
                className="shrink-0 text-[12px] tabular-nums text-muted @max-[520px]/collection:col-start-2"
              >
                {count}
              </span>
            ) : null}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {actions
              ?.filter((action) => action.atTitle)
              .map((action) => (
                <SecondaryButton
                  key={action.id}
                  aria-label={action.label}
                  title={action.label}
                  disabled={action.disabled}
                  onClick={(event) => action.onClick(event.currentTarget)}
                  className="inline-flex shrink-0 items-center gap-1.5 @max-[540px]/collection:px-2"
                >
                  {action.icon}
                  <span className={action.icon ? "@max-[540px]/collection:sr-only" : ""}>
                    {action.label}
                  </span>
                </SecondaryButton>
              ))}
            {newRecord ? (
              <PrimaryButton
                data-testid="collection-new-record"
                aria-label="New record"
                title="New record"
                // A table with a new row open keeps the row through this press, and moves the cursor to it.
                data-starts-new-record=""
                disabled={newRecord.disabled}
                onClick={(event) => newRecord.onClick(event.currentTarget)}
                className="inline-flex shrink-0 items-center gap-1.5 pl-2"
              >
                <Plus size={14} strokeWidth={1.9} aria-hidden />
                <span className="@max-[380px]/collection:sr-only">New record</span>
              </PrimaryButton>
            ) : null}

            <ActionsMenu label={menuLabel} sections={menu} />
          </div>
        </header>
      )}
      {status ? (
        <div
          className={`flex min-w-0 shrink-0 items-center gap-2 px-4 empty:hidden ${widget ? "py-1.5" : "pt-1.5"}`}
        >
          {status}
        </div>
      ) : null}
      {/*
        One rule for every width: the toolbar sits at the right of the tabs, and takes a row under them once
        fewer than 192px would be left for the tabs. The tabs take the row's spare room, so they scroll last.
        Each part draws the hairline under itself, so the line is whole on one row and on two.
      */}
      {(!widget || widget.tools) && (
        <div data-view-tools="" className="flex shrink-0 flex-wrap items-stretch pt-2">
          {(showTabs || viewField) && (
            <div className="flex min-w-48 flex-[999_1_0%] items-center gap-1 border-b border-line pl-3">
              {showTabs && (
                <ViewTabs
                  tabs={tabs}
                  activeId={activeTabId}
                  onSelect={onSelectTab}
                  onPoint={onTabPointed}
                  disabled={tabsDisabled}
                  views={views}
                />
              )}
              {showTabs && <span className="flex-1" />}
              {viewField && viewField.options.length > 0 ? (
                <ViewFieldControl field={viewField} disabled={tabsDisabled} />
              ) : null}
            </div>
          )}
          <div className="flex grow flex-wrap items-center justify-end gap-1 border-b border-line py-1 pl-2 pr-3">
            {actions
              ?.filter((action) => !action.atTitle)
              .map((action) => (
                <GhostButton
                  key={action.id}
                  size="toolbar"
                  disabled={action.disabled}
                  onClick={(event) => action.onClick(event.currentTarget)}
                  title={action.label}
                  aria-label={action.label}
                  className="inline-flex shrink-0 items-center gap-1.5"
                >
                  {action.icon}
                  <span className={action.icon ? "@max-[740px]/collection:sr-only" : ""}>
                    {action.label}
                  </span>
                </GhostButton>
              ))}
            {automations && (automations.count > 0 || automations.open) ? (
              <GhostButton
                size="toolbar"
                data-testid="collection-automations-button"
                aria-pressed={automations.open}
                disabled={automations.disabled}
                onClick={automations.onToggle}
              >
                <Zap size={14} strokeWidth={1.9} aria-hidden />
                Automations
                {automations.count > 0 ? (
                  <span className="text-[12px] tabular-nums text-subtle">{automations.count}</span>
                ) : null}
              </GhostButton>
            ) : null}
            {!widget && tabs.some((tab) => tab.id === activeTabId && tab.kind === "table") && (
              <TableShortcuts />
            )}
            {search ? (
              <SearchBox search={search} contextKey={activeTabId} autoFocus={!!widget} />
            ) : null}
          </div>
        </div>
      )}
      {activeQuery && activeQuery.items.length > 0 ? (
        <div
          data-testid="collection-active-query"
          className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-auto border-b border-line bg-panel/40 px-4 py-1.5"
        >
          {activeQuery.items.map((item) => (
            <span
              key={item.id}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-line bg-bg px-2 text-[12px] text-ink"
            >
              {item.onEdit ? (
                <button
                  type="button"
                  className="max-w-56 truncate rounded-sm enabled:hover:text-hue-teal enabled:active:text-ink disabled:text-subtle"
                  title={item.label}
                  aria-label={`Edit filter ${item.label}`}
                  disabled={activeQuery.disabled}
                  onClick={(event) => item.onEdit?.(event.currentTarget)}
                >
                  {item.label}
                </button>
              ) : (
                <span className="max-w-56 truncate" title={item.label}>
                  {item.label}
                </span>
              )}
              {item.onRemove ? (
                <button
                  type="button"
                  aria-label={`Remove ${item.label}`}
                  title={`Remove ${item.label}`}
                  disabled={activeQuery.disabled}
                  onClick={item.onRemove}
                  className="-mr-1.5 grid size-5 place-items-center rounded text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-ink enabled:active:bg-selected disabled:text-subtle"
                >
                  <X size={12} strokeWidth={2} aria-hidden />
                </button>
              ) : null}
            </span>
          ))}
          {activeQuery.onClearAll && !(widget && activeQuery.items.length === 1) ? (
            <button
              type="button"
              disabled={activeQuery.disabled}
              onClick={activeQuery.onClearAll}
              className="rounded px-1.5 py-0.5 text-[12px] text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-ink enabled:active:bg-selected disabled:text-subtle"
            >
              Clear
            </button>
          ) : null}
        </div>
      ) : null}
      {/* The row places a panel that lies over the view, where the page is too narrow for both. */}
      <div className="relative flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
        {panel}
      </div>
    </section>
  );
}

function TableShortcuts() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open) close.current?.focus();
  }, [open]);
  const mod = window.dohcDesktop?.platform === "darwin" ? "⌘" : "Ctrl";
  return (
    <>
      <IconButton
        ref={trigger}
        title="Table shortcuts"
        aria-label="Table shortcuts"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Keyboard size={16} aria-hidden />
      </IconButton>
      {open && (
        <Popover
          label="Table shortcuts"
          anchor={trigger}
          held={false}
          onClose={() => setOpen(false)}
        >
          <div className="mb-2 flex items-center justify-between">
            <h3 className="m-0 text-[13px] font-semibold text-ink">Table shortcuts</h3>
            <IconButton ref={close} aria-label="Close shortcuts" onClick={() => setOpen(false)}>
              <X size={14} aria-hidden />
            </IconButton>
          </div>
          <dl className="m-0 grid gap-2 text-[12px] text-muted">
            {[
              ["Edit a writable cell", "Enter / F2"],
              ["Open record", mod + " + Enter"],
              ["Extend selection", "Shift + arrows"],
              ["Select row", "Shift + Space"],
              ["Select column", "Ctrl + Space"],
              ["Select loaded cells", mod + " + A"],
              ["Copy selection", mod + " + C"],
              ["Cancel edit", "Esc"],
            ].map(([label, keys]) => (
              <div className="flex items-center justify-between gap-1" key={label}>
                <dt>{label}</dt>
                <dd className="m-0">
                  <kbd className="rounded border border-line bg-bg px-1.5 py-0.5 font-sans text-ink">
                    {keys}
                  </kbd>
                </dd>
              </div>
            ))}
          </dl>
          <p className="mb-0 mt-3 border-t border-line pt-2 text-[12px] text-muted">
            Click once to select a cell. Drag to select a range. Click a selected cell again to edit
            it. Space opens a record, focuses a link or toggles a checkbox.
          </p>
        </Popover>
      )}
    </>
  );
}

function SearchBox({
  search,
  contextKey,
  autoFocus,
}: {
  search: NonNullable<CollectionFrameProps["search"]>;
  contextKey: string;
  autoFocus: boolean;
}) {
  const timer = useRef<number | null>(null);
  const pendingValue = useRef<string | null>(null);
  const submitRef = useRef(search.onSubmit);
  submitRef.current = search.onSubmit;
  const cancel = () => {
    pendingValue.current = null;
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };
  useEffect(() => cancel, []);
  useEffect(() => {
    cancel();
  }, [contextKey]);
  useEffect(() => {
    if (
      search.disabled ||
      (pendingValue.current !== null && search.value !== pendingValue.current)
    ) {
      cancel();
    }
  }, [search.disabled, search.value]);
  const hasValue = search.value.length > 0;
  return (
    <form
      role="search"
      className="relative flex shrink-0 items-center"
      onSubmit={(event) => {
        event.preventDefault();
        cancel();
        search.onSubmit(search.value);
      }}
    >
      <input
        autoFocus={autoFocus}
        data-framed-input=""
        aria-label="Search records"
        title={search.hint}
        placeholder="Search records"
        type="search"
        maxLength={200}
        disabled={search.disabled}
        value={search.value}
        onChange={(event) => {
          const nextValue = event.target.value;
          search.onChange(nextValue);
          cancel();
          pendingValue.current = nextValue;
          timer.current = window.setTimeout(() => {
            timer.current = null;
            pendingValue.current = null;
            submitRef.current(nextValue);
          }, 200);
        }}
        className={`${inputClass.replace("w-full", "h-7 w-40 @max-[480px]/collection:w-36 [&::-webkit-search-cancel-button]:appearance-none").replace("px-2.5", hasValue ? "pl-8 pr-7" : "pl-8 pr-2")}`}
      />
      <IconButton
        type="submit"
        aria-label="Search"
        title="Search"
        disabled={search.disabled}
        className="absolute left-1"
      >
        <Search size={14} strokeWidth={1.9} aria-hidden />
      </IconButton>
      {hasValue && !search.disabled ? (
        <IconButton
          type="button"
          aria-label="Clear search"
          title="Clear search"
          onClick={() => {
            cancel();
            search.onChange("");
            search.onSubmit("");
          }}
          className="absolute right-1"
        >
          <X size={12} strokeWidth={1.9} aria-hidden />
        </IconButton>
      ) : null}
    </form>
  );
}

/** The one menu for everything else: its own open state, so opening it draws nothing else again. */
function ActionsMenu({
  label,
  sections,
}: {
  label: string;
  sections: readonly CollectionFrameMenuSection[];
}) {
  const [open, setOpen] = useState(false);
  const items: MenuEntry[] = sections.flatMap((section) => {
    const commands = section.commands.filter(
      (command): command is CollectionFrameCommand => !!command,
    );
    if (commands.length === 0) return [];
    return [
      { section: section.label },
      ...commands.map((command): MenuItem => ({
        id: command.id,
        label:
          command.count !== undefined && command.count > 0 ? (
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{command.label}</span>
              <span className="text-[12px] tabular-nums text-subtle">{command.count}</span>
            </span>
          ) : (
            command.label
          ),
        icon: command.icon,
        onSelect: command.onSelect,
        disabled: command.disabled,
        description: command.disabled ? command.reason : undefined,
        testId: command.testId,
      })),
    ];
  });
  if (items.length === 0) return null;
  return <Menu label={label} open={open} onOpenChange={setOpen} width={224} items={items} />;
}

function ViewFieldControl({
  field,
  disabled,
}: {
  field: CollectionFrameViewField;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  // A control that is held closes its menu.
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const chosen = field.options.find((option) => option.id === field.value)?.name;
  return (
    <Menu
      label={field.label}
      open={open && !disabled}
      onOpenChange={setOpen}
      width={192}
      items={field.options.map((option) => ({
        id: option.id,
        label: option.name,
        checked: option.id === field.value,
        onSelect: () => field.onChange(option.id),
      }))}
      trigger={(trigger) => (
        // The two parts read as one name. The tooltip says what the choice is for.
        <GhostButton
          {...trigger}
          size="toolbar"
          aria-label={chosen ? `${field.prefix} ${chosen}` : field.label}
          title={field.label}
          disabled={disabled}
          className="shrink-0"
        >
          {chosen && <span className="text-subtle">{field.prefix}</span>}
          <span className="max-w-32 truncate">{chosen ?? "Choose a field"}</span>
          <ChevronDown size={12} strokeWidth={1.9} aria-hidden />
        </GhostButton>
      )}
    />
  );
}

type TabMenu = { id: string; at?: { x: number; y: number }; keyboard: boolean };

function ViewTabs(props: {
  tabs: readonly CollectionFrameTab[];
  activeId: string;
  onSelect: (id: string) => void;
  onPoint?: (tab: CollectionFrameTab) => void;
  disabled: boolean;
  views?: CollectionFrameViews;
}) {
  const { tabs, activeId, views, disabled } = props;
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const addButton = useRef<HTMLButtonElement | null>(null);
  const renameAnchor = useRef<HTMLButtonElement | null>(null);
  const syncOverflow = () => {
    const strip = stripRef.current;
    if (!strip) return;
    const left = strip.scrollLeft > 1;
    const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
    setOverflow((current) =>
      current.left === left && current.right === right ? current : { left, right },
    );
  };
  useLayoutEffect(() => {
    syncOverflow();
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncOverflow);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [tabs]);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<TabMenu | null>(null);
  // A popover whose change is being saved stays until the answer comes, whatever is pressed, and no other opens.
  const [held, setHeld] = useState(false);
  const closeMenu = () => setMenu(null);
  // Controls that are held, or that this person no longer has, close what they opened.
  const gone = !views;
  useEffect(() => {
    if (!disabled && !gone) return;
    setMenu(null);
    // A popover whose change is being saved stays for its answer.
    if (held && !gone) return;
    setAdding(false);
    setRenaming(null);
  }, [disabled, gone]);
  const names = tabs.map((tab) => tab.name);
  const renamed = renaming === null ? undefined : tabs.find((tab) => tab.id === renaming);
  useEffect(() => {
    if (renaming !== null && !renamed) setRenaming(null);
  }, [renaming, renamed]);
  // One tab stop for the strip: the open view's tab. The arrow keys move between tabs.
  const stop = tabs.some((tab) => tab.id === activeId) ? activeId : tabs[0]?.id;
  // The tab a delete was picked on. Once it is gone, focus goes to the open view's tab.
  const deleted = useRef<string | null>(null);
  useEffect(() => {
    const id = deleted.current;
    if (id === null || disabled || tabs.some((tab) => tab.id === id)) return;
    deleted.current = null;
    // Focus the person has since moved out of the tabs stays where they put it.
    const focused = document.activeElement;
    if (
      focused === document.body ||
      [...tabButtons.current.values()].some((button) => button === focused)
    )
      tabButtons.current.get(stop ?? "")?.focus();
  });

  // A pick closes the menu and puts focus on the tab, so what the pick opens returns focus there.
  const picked = (tab: CollectionFrameTab) => {
    closeMenu();
    tabButtons.current.get(tab.id)?.focus();
  };
  const menuItems = (tab: CollectionFrameTab): MenuItem[] => {
    if (!views || !tab.saved) return [];
    const items: MenuItem[] = [
      {
        id: "rename",
        label: "Rename",
        icon: <Pencil size={14} strokeWidth={1.9} aria-hidden />,
        onSelect: () => {
          picked(tab);
          if (held) return;
          renameAnchor.current = tabButtons.current.get(tab.id) ?? null;
          setAdding(false);
          setRenaming(tab.id);
        },
      },
    ];
    const onEdit = views.onEdit;
    if (onEdit)
      items.push({
        id: "edit",
        label: "Edit view…",
        icon: <SlidersHorizontal size={14} strokeWidth={1.9} aria-hidden />,
        onSelect: () => {
          picked(tab);
          onEdit(tab.id);
        },
      });
    const duplicate = views.duplicate;
    if (duplicate)
      items.push({
        id: "duplicate",
        label: "Duplicate",
        icon: <Copy size={14} strokeWidth={1.9} aria-hidden />,
        onSelect: () => {
          picked(tab);
          duplicate(tab.id);
        },
      });
    items.push({
      id: "delete",
      label: "Delete",
      danger: true,
      icon: <Trash2 size={14} strokeWidth={1.9} aria-hidden />,
      onSelect: () => {
        picked(tab);
        deleted.current = tab.id;
        views.remove(tab.id);
      },
    });
    return items;
  };
  const menuTab = menu ? tabs.find((tab) => tab.id === menu.id) : undefined;

  function onStripKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const at = tabs.findIndex((tab) => tabButtons.current.get(tab.id) === event.target);
    if (at < 0) return;
    const next =
      event.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : -1;
    if (next >= 0) {
      event.preventDefault();
      tabButtons.current.get(tabs[next]!.id)?.focus();
      return;
    }
    // The keyboard's context menu key opens a tab's menu under it.
    const tab = tabs[at]!;
    if (
      (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) &&
      !disabled &&
      menuItems(tab).length > 0
    ) {
      event.preventDefault();
      const box = tabButtons.current.get(tab.id)?.getBoundingClientRect();
      setMenu({ id: tab.id, at: { x: box?.left ?? 0, y: box?.bottom ?? 0 }, keyboard: true });
    }
  }

  return (
    <>
      <div className="relative flex min-w-0 items-stretch self-stretch">
        <div
          ref={stripRef}
          role="toolbar"
          aria-label="Views"
          data-testid="collection-view-switcher"
          data-overflow-left={overflow.left ? "" : undefined}
          data-overflow-right={overflow.right ? "" : undefined}
          onKeyDown={onStripKeyDown}
          onScroll={syncOverflow}
          onWheel={(event) => {
            const strip = stripRef.current;
            if (!strip || strip.scrollWidth <= strip.clientWidth) return;
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              strip.scrollLeft += event.deltaY;
              syncOverflow();
            }
          }}
          className="dohc-tab-strip flex min-w-0 items-center gap-1 self-stretch overflow-x-auto overflow-y-hidden"
        >
          {tabs.map((tab, index) => {
            const Icon = kindOf(tab.kind).icon;
            const active = tab.id === activeId;
            const items = menuItems(tab);
            return (
              // Keyed by place, so a tab whose view is renamed keeps its button, and the focus on it.
              <span
                key={index}
                className={`flex h-10 shrink-0 items-center border-b-2 ${active ? "border-hue-teal text-hue-teal" : "border-transparent"}`}
              >
                <button
                  ref={(element) => {
                    if (element) tabButtons.current.set(tab.id, element);
                    else tabButtons.current.delete(tab.id);
                  }}
                  type="button"
                  aria-pressed={active}
                  tabIndex={tab.id === stop ? 0 : -1}
                  disabled={disabled}
                  onPointerEnter={props.onPoint ? () => props.onPoint?.(tab) : undefined}
                  onFocus={props.onPoint ? () => props.onPoint?.(tab) : undefined}
                  onClick={() => {
                    if (!held) setRenaming(null);
                    props.onSelect(tab.id);
                  }}
                  onContextMenu={(event) => {
                    if (disabled || items.length === 0) return;
                    event.preventDefault();
                    setMenu({
                      id: tab.id,
                      at: { x: event.clientX, y: event.clientY },
                      keyboard: false,
                    });
                  }}
                  className={`flex h-8 items-center gap-2 rounded-md px-2 text-[13px] font-medium transition-colors duration-75 disabled:text-subtle ${
                    active
                      ? "text-hue-teal"
                      : "text-muted enabled:hover:bg-hover enabled:hover:text-ink"
                  }`}
                >
                  <Icon size={14} strokeWidth={1.9} aria-hidden className="shrink-0" />
                  <span className="max-w-48 truncate">{tab.name}</span>
                </button>
                {active && items.length > 0 ? (
                  <Menu
                    label="View actions"
                    open={menu?.id === tab.id && menu.at === undefined}
                    onOpenChange={(open) =>
                      open ? setMenu({ id: tab.id, keyboard: false }) : closeMenu()
                    }
                    closeOnPick={false}
                    align="start"
                    items={items}
                    trigger={(trigger) => (
                      <IconButton
                        {...trigger}
                        aria-label="View actions"
                        title="View actions"
                        disabled={disabled}
                        className="shrink-0"
                      >
                        <ChevronDown size={12} strokeWidth={1.9} aria-hidden />
                      </IconButton>
                    )}
                  />
                ) : null}
              </span>
            );
          })}
        </div>
        <div
          data-strip-fade="left"
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-linear-to-r from-bg to-transparent"
        />
        <div
          data-strip-fade="right"
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-linear-to-l from-bg to-transparent"
        />
      </div>
      {views ? (
        <IconButton
          ref={addButton}
          aria-label="Add a view"
          title="Add a view"
          aria-haspopup="dialog"
          aria-expanded={adding}
          disabled={disabled}
          className="shrink-0"
          onClick={() => {
            if (held) return;
            setRenaming(null);
            setAdding((open) => !open);
          }}
        >
          <Plus size={14} strokeWidth={1.9} aria-hidden />
        </IconButton>
      ) : null}
      {/* A right press or the context menu key on any tab opens the same menu at that point. */}
      {menu?.at && menuTab ? (
        <Menu
          key={menu.id}
          label="View actions"
          at={menu.at}
          fromKeyboard={menu.keyboard}
          open
          onOpenChange={(open) => {
            if (!open) closeMenu();
          }}
          closeOnPick={false}
          items={menuItems(menuTab)}
        />
      ) : null}
      {views && adding ? (
        <Popover anchor={addButton} label="Add a view" held={held} onClose={() => setAdding(false)}>
          <AddViewForm
            views={views}
            taken={names}
            paused={disabled}
            onHeld={setHeld}
            onDone={() => setAdding(false)}
          />
        </Popover>
      ) : null}
      {views && renamed ? (
        <Popover
          anchor={renameAnchor}
          label={`Rename ${renamed.name}`}
          held={held}
          onClose={() => setRenaming(null)}
        >
          <RenameViewForm
            key={renamed.id}
            views={views}
            tab={renamed}
            taken={names}
            paused={disabled}
            onHeld={setHeld}
            onDone={() => setRenaming(null)}
          />
        </Popover>
      ) : null}
    </>
  );
}

const POPOVER_WIDTH_PX = 272;

/**
 * A panel anchored under the control that opened it, with no scrim. It
 * closes as a menu does: Escape, a press outside, focus leaving, or the
 * anchor again, and focus then returns to the anchor. While `held`, it stays.
 */
export function Popover(props: {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  held: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  } | null>(null);
  const held = useRef(props.held);
  held.current = props.held;
  useDismiss({
    open: true,
    container: panel,
    trigger: props.anchor,
    onClose: () => {
      if (!held.current) props.onClose();
    },
  });
  // Placed before the first paint, as a menu is: under its control, or over it
  // when its content needs more room than is left below and there is more above.
  useLayoutEffect(() => {
    const box = props.anchor.current?.getBoundingClientRect();
    if (!box) return;
    const left = Math.max(
      MENU_EDGE_PX,
      Math.min(box.left, window.innerWidth - MENU_EDGE_PX - POPOVER_WIDTH_PX),
    );
    const height = panel.current?.offsetHeight ?? 0;
    const below = Math.max(0, window.innerHeight - box.bottom - MENU_GAP_PX - MENU_EDGE_PX);
    const above = box.top - MENU_GAP_PX - MENU_EDGE_PX;
    setPlace(
      height > below && above > below
        ? { left, bottom: window.innerHeight - box.top + MENU_GAP_PX, maxHeight: above }
        : { left, top: box.bottom + MENU_GAP_PX, maxHeight: below },
    );
  }, [props.anchor]);
  // On the canvas, the plane's transform is the containing block for a fixed
  // panel, so it draws over the page there, as the canvas's dialogs do.
  const onCanvas = useContext(PortalOverlays);
  const shown = (
    <div
      ref={panel}
      role="dialog"
      aria-label={props.label}
      style={{
        width: POPOVER_WIDTH_PX,
        left: place?.left ?? 0,
        top: place ? place.top : 0,
        bottom: place?.bottom,
        maxHeight: place?.maxHeight,
      }}
      // One Escape closes one surface: useDismiss closed this one.
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
      className={`dohc-popover fixed z-40 overflow-y-auto rounded-xl border border-line bg-panel p-3 ${place ? "dohc-pop-in" : ""}`}
    >
      {props.children}
    </div>
  );
  return onCanvas ? createPortal(shown, document.body) : shown;
}

const NAME_MISSING = "Give the view a name.";
const nameTaken = (name: string) => `A view named "${name}" already exists. Choose another name.`;
/** A layout's own name, or the first numbered one no view has yet. */
function freeViewName(kind: CollectionViewKind, taken: readonly string[]): string {
  const base = kindOf(kind).name;
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

function useAlive(): RefObject<boolean> {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

type Problem = { at: "name" | "group" | "date" | "form"; text: string };

/** `paused`: the page holds its tabs, so a form kept open for its answer saves nothing more until they are free. */
function AddViewForm(props: {
  views: CollectionFrameViews;
  taken: readonly string[];
  paused: boolean;
  onHeld: (held: boolean) => void;
  onDone: () => void;
}) {
  const { views, taken } = props;
  const ids = useId();
  const alive = useAlive();
  const [kind, setKind] = useState<CollectionViewKind>("table");
  // Until the person types a name, the box shows the layout's.
  const [typed, setTyped] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState(views.groupFields[0]?.id ?? "");
  const [dateField, setDateField] = useState(views.dateFields[0]?.id ?? "");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [pending, setPending] = useState(false);
  const nameInput = useRef<HTMLInputElement | null>(null);
  const tiles = useRef(new Map<CollectionViewKind, HTMLButtonElement>());
  const form = useRef<HTMLFormElement | null>(null);
  const name = typed ?? freeViewName(kind, taken);
  // A date field added while the popover is open is chosen.
  const chosenDate = views.dateFields.some((field) => field.id === dateField)
    ? dateField
    : (views.dateFields[0]?.id ?? "");
  const chosenGroup = views.groupFields.some((field) => field.id === groupBy)
    ? groupBy
    : (views.groupFields[0]?.id ?? "");
  useLayoutEffect(() => {
    nameInput.current?.focus();
    nameInput.current?.select();
  }, []);
  // Pressing Create view with something wrong moves focus to it.
  const focusProblem = useRef(false);
  useLayoutEffect(() => {
    if (!focusProblem.current) return;
    focusProblem.current = false;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-problem]')?.focus();
  }, [problem]);
  function fail(next: Problem) {
    focusProblem.current = true;
    setProblem(next);
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || props.paused) return;
    const trimmed = name.trim();
    if (trimmed === "") return fail({ at: "name", text: NAME_MISSING });
    if (
      taken.includes(trimmed) ||
      (kind !== "table" &&
        trimmed.toLowerCase() === "table" &&
        taken.some((entry) => entry.toLowerCase() === "table"))
    ) {
      return fail({ at: "name", text: nameTaken(trimmed) });
    }
    if (kind === "board" && chosenGroup === "")
      return fail({ at: "group", text: "Choose a field to group by." });
    if (kind === "calendar" && chosenDate === "")
      return fail({ at: "date", text: "A calendar needs a date field. Add one first." });
    setProblem(null);
    setPending(true);
    props.onHeld(true);
    const failure = await views.create({
      name: trimmed,
      kind,
      ...(kind === "board" ? { groupBy: chosenGroup } : {}),
      ...(kind === "calendar" ? { dateField: chosenDate } : {}),
    });
    props.onHeld(false);
    if (!alive.current) return;
    setPending(false);
    if (failure === null) props.onDone();
    else setProblem({ at: "form", text: failure });
  }
  const errorId = `${ids}-problem`;
  const invalid = (at: Problem["at"]) =>
    problem?.at === at ? ({ "aria-invalid": true, "aria-describedby": errorId } as const) : {};
  const labelClass = "flex flex-col gap-1 text-[12px] text-muted";
  return (
    <form ref={form} className="flex flex-col gap-3" onSubmit={(event) => void submit(event)}>
      <label className={labelClass}>
        Name
        <input
          ref={nameInput}
          type="text"
          maxLength={views.nameMaxLength}
          disabled={pending}
          value={name}
          onChange={(event) => {
            setTyped(event.target.value);
            if (problem?.at === "name") setProblem(null);
          }}
          {...invalid("name")}
          className={inputClass}
        />
      </label>
      <div className="flex flex-col gap-1 text-[12px] text-muted">
        <span id={`${ids}-layout`}>Type</span>
        <div
          role="radiogroup"
          aria-labelledby={`${ids}-layout`}
          className="grid grid-cols-3 gap-2"
          onKeyDown={(event) => {
            const step =
              event.key === "ArrowRight" || event.key === "ArrowDown"
                ? 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp"
                  ? -1
                  : 0;
            if (step === 0) return;
            event.preventDefault();
            const at = VIEW_KINDS.findIndex((entry) => entry.kind === kind);
            const next = VIEW_KINDS[(at + step + VIEW_KINDS.length) % VIEW_KINDS.length]!.kind;
            setKind(next);
            setProblem(null);
            tiles.current.get(next)?.focus();
          }}
        >
          {VIEW_KINDS.map((entry) => (
            <button
              key={entry.kind}
              ref={(element) => {
                if (element) tiles.current.set(entry.kind, element);
                else tiles.current.delete(entry.kind);
              }}
              type="button"
              role="radio"
              aria-checked={kind === entry.kind}
              tabIndex={kind === entry.kind ? 0 : -1}
              disabled={pending}
              onClick={() => {
                setKind(entry.kind);
                setProblem(null);
              }}
              className="flex flex-col items-center gap-1 rounded-lg border border-line px-1 py-2 text-[12px] text-muted transition-colors duration-75 enabled:hover:bg-hover enabled:hover:text-ink disabled:text-subtle aria-checked:border-ink aria-checked:bg-selected aria-checked:text-ink"
            >
              <entry.icon size={18} strokeWidth={1.9} aria-hidden />
              {entry.name}
            </button>
          ))}
        </div>
      </div>
      {kind === "board" ? (
        <label className={labelClass}>
          Group by
          <select
            disabled={pending}
            value={chosenGroup}
            onChange={(event) => {
              setGroupBy(event.target.value);
              setProblem(null);
            }}
            {...invalid("group")}
            className={selectClass}
          >
            {views.groupFields.length === 0 ? <option value="">No field to group by</option> : null}
            {views.groupFields.map((field) => (
              <option key={field.id} value={field.id}>
                {field.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {kind === "calendar" && views.dateFields.length > 0 ? (
        <label className={labelClass}>
          Date field
          <select
            disabled={pending}
            value={chosenDate}
            onChange={(event) => {
              setDateField(event.target.value);
              setProblem(null);
            }}
            {...invalid("date")}
            className={selectClass}
          >
            {views.dateFields.map((field) => (
              <option key={field.id} value={field.id}>
                {field.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {kind === "calendar" && views.dateFields.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
          <span>This Collection has no date field.</span>
          {views.onAddDateField ? (
            <SecondaryButton
              size="row"
              disabled={pending}
              {...(problem?.at === "date"
                ? { "data-problem": "", "aria-describedby": errorId }
                : {})}
              onClick={views.onAddDateField}
            >
              Add a date field
            </SecondaryButton>
          ) : null}
        </div>
      ) : null}
      {problem ? <FieldError id={errorId}>{problem.text}</FieldError> : null}
      <div className="flex justify-end">
        <PrimaryButton type="submit" disabled={pending || props.paused}>
          {pending ? "Creating…" : "Create view"}
        </PrimaryButton>
      </div>
    </form>
  );
}

function RenameViewForm(props: {
  views: CollectionFrameViews;
  tab: CollectionFrameTab;
  taken: readonly string[];
  paused: boolean;
  onHeld: (held: boolean) => void;
  onDone: () => void;
}) {
  const { views, tab } = props;
  const ids = useId();
  const alive = useAlive();
  const [name, setName] = useState(tab.name);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || props.paused) return;
    const trimmed = name.trim();
    if (trimmed === tab.name) return props.onDone();
    const wrong =
      trimmed === "" ? NAME_MISSING : props.taken.includes(trimmed) ? nameTaken(trimmed) : null;
    if (wrong !== null) {
      setProblem(wrong);
      input.current?.focus();
      return;
    }
    setProblem(null);
    setPending(true);
    props.onHeld(true);
    const failure = await views.rename(tab.id, trimmed);
    props.onHeld(false);
    if (!alive.current) return;
    setPending(false);
    if (failure === null) props.onDone();
    else setProblem(failure);
  }
  const errorId = `${ids}-problem`;
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => void submit(event)}>
      <label className="flex flex-col gap-1 text-[12px] text-muted">
        Name
        <input
          ref={input}
          type="text"
          maxLength={views.nameMaxLength}
          disabled={pending}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setProblem(null);
          }}
          {...(problem !== null ? { "aria-invalid": true, "aria-describedby": errorId } : {})}
          className={inputClass}
        />
      </label>
      {problem !== null ? <FieldError id={errorId}>{problem}</FieldError> : null}
      <div className="flex justify-end">
        <PrimaryButton type="submit" disabled={pending || props.paused}>
          {pending ? "Renaming…" : "Rename"}
        </PrimaryButton>
      </div>
    </form>
  );
}
