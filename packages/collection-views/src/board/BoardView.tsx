import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import type { Range } from "@tanstack/react-virtual";
import { DragDropProvider, DragOverlay, useDraggable, useDroppable } from "@dnd-kit/react";
import type { DragEndEvent, DragStartEvent } from "@dnd-kit/react";
import { CheckSquare, Link, Maximize2, MoreHorizontal, Plus, Square } from "lucide-react";
import type {
  CollectionIndexedValue,
  CollectionRecord,
  CollectionRecordGroup,
  CollectionSchema,
  CollectionValue,
  FieldDefinition,
  OptionColor,
} from "@dohc/workspace-contracts";
import { deriveColumns } from "../columns";
import { OptionColorPicker } from "../colorPicker";
import { asText, FieldValue, fieldDisplayText } from "../table/cells";
import { TextValueLink } from "../textLink";
import type { CollectionCellChange, TableCellStatus, TableCellStatuses } from "../table/TableView";
import {
  NO_STATUSES,
  seenValue,
  shownRecordName,
  shownValue,
  StatusMark,
  useOpenedOn,
  useStatusesChange,
} from "../table/TableView";
import { refuseDrag } from "../motion";
import {
  FieldTypeIcon,
  groupedNumber,
  OptionPill,
  optionColor,
  TONES,
  valueKey,
  shortDate,
} from "../values";
import { noteTick, useTickLanding } from "../useTickLanding";

export interface BoardViewProps {
  schema: CollectionSchema;
  /**
   * The store's grouped query result, in query order. A group whose value
   * is null holds the records without one. A select field also gets a column
   * for each option no record uses yet, so a card can move there.
   */
  groups: CollectionRecordGroup[];
  /** The field the query grouped by. Dropping a card on a column writes it. */
  groupBy: string;
  /** A view definition's visible field names; omit for every schema field. */
  visibleFields?: readonly string[] | null;
  /**
   * Receives the grouped-field write when a card lands on another column.
   * The host applies it through its own write path; the package never
   * writes.
   */
  onCellChange?: (change: CollectionCellChange) => void;
  /** Receives the card's record when the card is clicked, not dragged. */
  onOpenRecord?: (record: CollectionRecord) => void;
  /** The record the host shows open, as in a panel beside the board. Its card is marked. */
  openRecordId?: string | null;
  /** Adds a record whose grouped field holds this column's value. */
  onNewRecord?: (value: CollectionValue) => void;
  /** Saves a color for one of the grouped select field's options. */
  onOptionColorChange?: (option: string, color: OptionColor) => void;
  /** Maps a person field's user id to a display name. Falls back to the id. */
  personLabel?: (userId: string) => string | null;
  /** The name people read for a field. A host that keys fields by id provides it; absent, the key is the name. */
  fieldLabel?: (field: string) => string;
  /** The name people read for a record. Absent, its title, name, or filename. */
  recordName?: (record: CollectionRecord) => string;
  /**
   * Hosts with paged queries provide controls and a truthful page count.
   * Both receive the query's group and its index in `groups`. A paged board
   * shows only the groups it was given, not every option.
   */
  groupFooter?: (group: CollectionRecordGroup, index: number) => ReactNode;
  /** Receives the records the column draws, which include cards moved there and not yet read. */
  groupCount?: (group: CollectionRecordGroup, index: number) => string;
  /** Leaves out the empty column of records with no value, except while a card is dragged, which can land there. That column comes last. */
  hideEmptyNoValue?: boolean;
  /** Changes the host has not confirmed, shown in place of stored values, so a card stays where it was dropped. */
  cellStatuses?: TableCellStatuses;
}

type PersonLabel = (userId: string) => string | null;
type FieldLabel = (field: string) => string;
type RecordName = (record: CollectionRecord) => string;

/** One board column: a query group, or an option no record uses yet. */
interface BoardColumnModel {
  value: CollectionValue;
  records: CollectionRecord[];
  /** The group's index in the host's `groups`, when the query returned one. */
  groupIndex: number | null;
}

/**
 * A select field's columns follow its options, so empty ones still show.
 * The query's no-value group comes first when it returned one; values the
 * options do not have (flagged) follow the options. Paged groups are one
 * page of the query, so they stay as given.
 */
function boardColumns(
  groups: CollectionRecordGroup[],
  groupField: FieldDefinition | null,
  paged: boolean,
): BoardColumnModel[] {
  const fromQuery = groups.map((group, groupIndex) => ({
    value: group.value,
    records: group.records,
    groupIndex,
  }));
  if (paged || groupField?.type !== "select") return fromQuery;
  const byKey = new Map(fromQuery.map((column) => [valueKey(column.value), column]));
  const used = new Set<string>();
  const take = (value: CollectionValue): BoardColumnModel => {
    const key = valueKey(value);
    used.add(key);
    return byKey.get(key) ?? { value, records: [], groupIndex: null };
  };
  const columns = byKey.has(valueKey(null)) ? [take(null)] : [];
  for (const option of groupField.options) columns.push(take(option));
  for (const column of fromQuery)
    if (!used.has(valueKey(column.value)) && column.value !== null) columns.push(column);
  return columns;
}

function withMoves(columns: BoardColumnModel[], groupBy: string, statuses: TableCellStatuses) {
  if (statuses === NO_STATUSES) return columns;
  const hasAnyStatus = columns.some((column) =>
    column.records.some((record) => statuses.get(record.id, groupBy) !== undefined),
  );
  if (!hasAnyStatus) return columns;
  const at = new Map(columns.map((column, index) => [valueKey(column.value), index]));
  const placed = columns.flatMap((column, from) =>
    column.records.map((record) => {
      const status = statuses.get(record.id, groupBy);
      if (!status) return { record, from, to: from };
      const stored = record.values.find((entry) => entry.field === groupBy);
      const to = at.get(valueKey(shownValue(groupBy, stored, status)?.value ?? null));
      return { record, from, to: to ?? from };
    }),
  );
  return columns.map((column, index) => {
    const here = placed
      .filter(({ to }) => to === index)
      .sort((a, b) => +(a.from === index) - +(b.from === index));
    return { ...column, records: here.map(({ record }) => record) };
  });
}

function columnLabel(
  value: CollectionValue,
  groupField: FieldDefinition | null,
  personLabel?: PersonLabel,
  fieldLabel?: FieldLabel,
): string {
  if (value === null)
    return groupField ? `No ${fieldLabel?.(groupField.name) ?? groupField.name}` : "No value";
  if (!groupField) return asText(value);
  return fieldDisplayText(
    groupField,
    { field: groupField.name, value, validation: { status: "valid" }, resolvedRelations: [] },
    personLabel,
  );
}

function isFlagged(record: CollectionRecord): boolean {
  return record.values.some((entry) => entry.validation.status === "flagged");
}

function CardCheckbox({
  recordId,
  status,
  checked,
  onToggle,
  children,
}: {
  recordId: string;
  status: TableCellStatus | undefined;
  checked: boolean;
  onToggle: (next: boolean) => void;
  children: ReactNode;
}) {
  const box = useTickLanding<HTMLButtonElement>(recordId, status);
  return (
    <button
      ref={box}
      type="button"
      role="checkbox"
      aria-checked={checked}
      className={`-mx-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[12px] transition-colors duration-75 hover:bg-hover ${checked ? "text-ink" : "text-subtle"}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        noteTick(box.current, !checked);
        onToggle(!checked);
      }}
    >
      {children}
    </button>
  );
}

/** One field on a card: its value, with its name on hover. A checkbox names itself. */
function CardProperty({
  recordId,
  field,
  label,
  indexed,
  status,
  personLabel,
  onToggle,
}: {
  recordId: string;
  field: FieldDefinition;
  label: string;
  indexed: CollectionIndexedValue | undefined;
  status: TableCellStatus | undefined;
  personLabel?: PersonLabel;
  onToggle?: (next: boolean) => void;
}) {
  const value = indexed?.value ?? null;
  if (field.type === "checkbox") {
    const checked = value === true;
    const Icon = checked ? CheckSquare : Square;
    if (onToggle) {
      return (
        <CardCheckbox recordId={recordId} status={status} checked={checked} onToggle={onToggle}>
          <Icon size={13} strokeWidth={1.9} aria-hidden />
          {label}
        </CardCheckbox>
      );
    }
    return (
      <span
        className={`inline-flex items-center gap-1 text-[12px] ${checked ? "text-ink" : "text-subtle"}`}
      >
        <Icon size={13} strokeWidth={1.9} aria-hidden />
        {label}
      </span>
    );
  }
  const mark = (
    <FieldTypeIcon type={field.type} size={12} className="mr-1 inline align-[-2px] text-subtle" />
  );
  if (
    field.type === "date" &&
    typeof value === "string" &&
    indexed?.validation.status !== "flagged"
  ) {
    return (
      <span title={label} className="text-[12px] text-muted">
        {mark}
        {shortDate(value)}
      </span>
    );
  }
  if (field.type === "number") {
    return (
      <span title={label} className="text-[12px] tabular-nums text-muted">
        {mark}
        {groupedNumber(value)}
      </span>
    );
  }
  if (field.type === "relation" || field.type === "url") {
    return (
      <span title={label} className="inline-flex min-w-0 items-center gap-1 text-[12px] text-muted">
        <Link size={12} strokeWidth={1.9} aria-hidden className="shrink-0" />
        <span className="truncate">{fieldDisplayText(field, indexed, personLabel)}</span>
      </span>
    );
  }
  if (indexed?.validation.status === "flagged") {
    return (
      <span title={label} className="truncate text-[12px] text-warning">
        {mark}
        {fieldDisplayText(field, indexed, personLabel)}
      </span>
    );
  }
  return (
    <span title={label} className="inline-flex min-w-0 items-center">
      {["select", "multi-select", "person"].includes(field.type) ? null : mark}
      <FieldValue field={field} indexed={indexed} personLabel={personLabel} />
    </span>
  );
}

interface BoardCardProps {
  record: CollectionRecord;
  fields: FieldDefinition[];
  groupBy: string;
  statuses: TableCellStatuses;
  /** Bumped on every cell-status store notification so memoized cards repaint. */
  statusVersion: number;
  onOpen?: (record: CollectionRecord) => void;
  onCellChange?: (change: CollectionCellChange) => void;
  personLabel?: PersonLabel;
  fieldLabel?: FieldLabel;
  recordName?: RecordName;
  canDrag: boolean;
  /** The host shows this record open. */
  open: boolean;
}

function indexValues(values: readonly CollectionIndexedValue[]) {
  const byField = new Map<string, CollectionIndexedValue>();
  for (const entry of values) {
    if (!byField.has(entry.field)) byField.set(entry.field, entry);
  }
  return byField;
}

function cardHeading(
  record: CollectionRecord,
  field: FieldDefinition | undefined,
  values: ReadonlyMap<string, CollectionIndexedValue>,
  statuses: TableCellStatuses,
  personLabel?: PersonLabel,
  recordName?: RecordName,
) {
  const indexed = field && values.get(field.name);
  const shown = field && shownValue(field.name, indexed, statuses.get(record.id, field.name));
  const title = field ? fieldDisplayText(field, shown, personLabel) : "";
  const name =
    title ||
    (shown?.value !== indexed?.value ? "Untitled" : shownRecordName(record, statuses, recordName));
  return { title, name };
}

function BoardCardBody({
  record,
  valuesByField: providedValuesByField,
  fields,
  groupBy,
  statuses,
  onOpen,
  onCellChange,
  personLabel,
  fieldLabel,
  recordName,
  interactive,
}: Omit<BoardCardProps, "canDrag" | "open" | "statusVersion"> & {
  interactive: boolean;
  valuesByField?: ReadonlyMap<string, CollectionIndexedValue>;
}) {
  const valuesByField = useMemo(
    () => providedValuesByField ?? indexValues(record.values),
    [providedValuesByField, record.values],
  );
  const shownAt = (field: string) =>
    shownValue(field, valuesByField.get(field), statuses.get(record.id, field));
  const marks = [groupBy, ...fields.map((field) => field.name)].flatMap(
    (field) => statuses.get(record.id, field) ?? [],
  );
  const [titleField, ...rest] = fields;
  const { title, name } = cardHeading(
    record,
    titleField,
    valuesByField,
    statuses,
    personLabel,
    recordName,
  );
  const shown = rest.flatMap((field) => {
    if (field.type === "button") return [];
    const indexed = shownAt(field.name);
    if (field.type !== "checkbox" && (indexed === undefined || indexed.value === null)) return [];
    if (Array.isArray(indexed?.value) && indexed.value.length === 0) return [];
    return [{ field, indexed }];
  });
  const renderLink = useContext(TextValueLink);
  const lines = shown.filter(({ field }) => field.type === "text");
  const chips = shown.filter(({ field }) => field.type !== "text");
  return (
    <>
      <div className="flex items-start gap-2 pr-6">
        {isFlagged(record) ? (
          <span className="flex h-5 shrink-0 items-center">
            <span
              role="img"
              aria-label="Invalid value"
              title="Invalid value"
              className="size-1.5 rounded-full bg-warning"
            />
          </span>
        ) : null}
        <span
          className={`min-w-0 break-words text-[13px] font-medium leading-5 ${title ? "text-ink" : "text-muted"}`}
        >
          {title || (recordName ? name : "Untitled")}
        </span>
        {marks.length > 0 ? (
          <span className="flex h-5 shrink-0 items-center">
            {marks.map((status, index) => (
              <StatusMark key={index} status={status} still />
            ))}
          </span>
        ) : null}
      </div>
      {interactive && onOpen ? (
        <button
          type="button"
          aria-label={`Open ${name}`}
          title="Open"
          className="absolute right-2 top-2 grid size-6 place-items-center rounded-md text-subtle opacity-0 transition-opacity duration-75 hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover/card:opacity-100"
          onClick={(event) => {
            // The card's own click handler also opens; do not open twice.
            event.stopPropagation();
            onOpen(record);
          }}
        >
          <Maximize2 size={13} strokeWidth={1.9} aria-hidden />
        </button>
      ) : null}
      {lines.map(({ field, indexed }) => {
        const text = fieldDisplayText(field, indexed, personLabel);
        const link = renderLink?.(text, "board");
        if (link)
          return (
            <div key={field.name} className="flex min-w-0" inert={!interactive}>
              {link}
            </div>
          );
        return (
          <p
            key={field.name}
            title={fieldLabel?.(field.name) ?? field.name}
            className="m-0 line-clamp-2 break-words text-[12px] leading-4 text-muted"
          >
            <FieldTypeIcon type="text" size={12} className="mr-1 inline align-[-2px] text-subtle" />
            {text}
          </p>
        );
      })}
      {chips.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {chips.map(({ field, indexed }) => (
            <CardProperty
              key={field.name}
              recordId={record.id}
              field={field}
              label={fieldLabel?.(field.name) ?? field.name}
              indexed={indexed}
              status={statuses.get(record.id, field.name)}
              personLabel={personLabel}
              onToggle={
                interactive && onCellChange && field.type === "checkbox"
                  ? (next) =>
                      onCellChange({
                        recordId: record.id,
                        recordPath: record.path,
                        field: field.name,
                        value: next,
                      })
                  : undefined
              }
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

const BoardCard = memo(function BoardCard({
  record,
  fields,
  groupBy,
  statuses,
  onOpen,
  onCellChange,
  personLabel,
  fieldLabel,
  recordName,
  canDrag,
  open,
}: BoardCardProps) {
  const { ref, isDragging } = useDraggable({ id: record.id, disabled: !canDrag });
  // Click opens the record. Enter belongs to the keyboard drag sensor (it
  // lifts the card), so it must not also open; keyboard users open through
  // the card's Open button. The ref swallows the click that can trail a
  // pointer drag: every pointer press resets it, a drag sets it before any
  // click.
  const dragged = useRef(false);
  if (isDragging) dragged.current = true;
  const valuesByField = useMemo(() => indexValues(record.values), [record.values]);
  const { name } = cardHeading(record, fields[0], valuesByField, statuses, personLabel, recordName);
  return (
    <div
      ref={canDrag ? ref : undefined}
      role="listitem"
      data-record-id={record.id}
      tabIndex={canDrag ? 0 : undefined}
      aria-label={name}
      aria-current={open ? "true" : undefined}
      data-dragging={isDragging ? "" : undefined}
      className={`group/card relative flex cursor-pointer flex-col gap-2 rounded-lg border border-line bg-bg p-3 transition-colors duration-75 hover:border-subtle aria-[current=true]:border-ink dark:bg-panel dark:hover:border-subtle ${
        isDragging ? "opacity-50" : ""
      }`}
      onPointerDown={(event) => {
        dragged.current = false;
        if (!canDrag)
          refuseDrag(event, event.currentTarget, () => {
            dragged.current = true;
          });
      }}
      onClick={
        onOpen
          ? () => {
              if (!dragged.current) onOpen(record);
            }
          : undefined
      }
    >
      <BoardCardBody
        record={record}
        valuesByField={valuesByField}
        fields={fields}
        groupBy={groupBy}
        statuses={statuses}
        onOpen={onOpen}
        onCellChange={onCellChange}
        personLabel={personLabel}
        fieldLabel={fieldLabel}
        recordName={recordName}
        interactive
      />
    </div>
  );
});

/** The column header's menu: the option's color. Closes on a choice, Escape, or a click elsewhere. */
function ColumnMenu({
  label,
  color,
  onColor,
}: {
  label: string;
  color: OptionColor;
  onColor: (color: OptionColor) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <div
      ref={root}
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={`${label} options`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
        className="grid size-6 place-items-center rounded-md text-subtle opacity-0 transition-opacity duration-75 hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover/column:opacity-100 aria-expanded:opacity-100"
      >
        <MoreHorizontal size={14} strokeWidth={1.9} aria-hidden />
      </button>
      {open ? (
        <div
          role="dialog"
          tabIndex={-1}
          aria-label={`${label} options`}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
          }}
          className="dohc-popover dohc-pop-in absolute right-0 top-8 z-20 flex flex-col gap-2 rounded-xl border border-line bg-bg p-3"
        >
          <span className="dohc-section-label">Color</span>
          <OptionColorPicker
            label={`Color for ${label}`}
            value={color}
            autoFocus
            onChange={(next) => {
              setOpen(false);
              trigger.current?.focus();
              if (next !== color) onColor(next);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

interface BoardColumnProps {
  footer?: ReactNode;
  count?: string;
  canDrag: boolean;
  column: BoardColumnModel;
  index: number;
  label: string;
  /** The column's option color; null for a column that is not an option. */
  color: OptionColor | null;
  fields: FieldDefinition[];
  groupBy: string;
  statuses: TableCellStatuses;
  statusVersion: number;
  /** The record being dragged, so its source column keeps it mounted. */
  draggingId: string | null;
  onOpen?: (record: CollectionRecord) => void;
  onCellChange?: (change: CollectionCellChange) => void;
  openRecordId: string | null | undefined;
  onNew?: () => void;
  onColor?: (color: OptionColor) => void;
  personLabel?: PersonLabel;
  fieldLabel?: FieldLabel;
  recordName?: RecordName;
}

/**
 * The virtualizer's initial card-height guess: a one-line card plus the
 * wrapper's bottom gap. Mounted cards report their real height through
 * measureElement, so a card with fields only shifts its neighbors.
 */
const CARD_ESTIMATE = 54;

function BoardColumn({
  column,
  index,
  label,
  color,
  fields,
  groupBy,
  statuses,
  statusVersion,
  draggingId,
  onOpen,
  onCellChange,
  openRecordId,
  onNew,
  onColor,
  personLabel,
  fieldLabel,
  recordName,
  footer,
  count,
  canDrag,
}: BoardColumnProps) {
  const { ref, isDropTarget } = useDroppable({ id: index });
  // A column mounts only the cards near its viewport (TableView precedent):
  // the column scrolls its own cards, and a 10,000-record group costs the
  // DOM a screenful, not 10,000 cards.
  const scrollRef = useRef<HTMLDivElement>(null);
  // Keep the dragged card mounted while its column scrolls it out of the
  // virtual window (autoscroll near an edge, a keyboard drag down a long
  // column): unmounting it mid-drag would end the operation without a drop.
  // TableView pins its edited row the same way.
  const records = column.records;
  const draggingIndex =
    draggingId === null ? -1 : records.findIndex((record) => record.id === draggingId);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      if (draggingIndex < 0 || indexes.includes(draggingIndex)) return indexes;
      return [...indexes, draggingIndex].sort((a, b) => a - b);
    },
    [draggingIndex],
  );
  const virtualizer = useVirtualizer({
    count: records.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => CARD_ESTIMATE,
    getItemKey: (itemIndex) => records[itemIndex]?.id ?? itemIndex,
    overscan: 5,
    rangeExtractor,
  });
  const tint = color ? TONES[color].column : "bg-panel/70";
  return (
    <section
      ref={ref}
      aria-label={label}
      className={`group/column flex min-h-[240px] max-h-full w-[272px] shrink-0 flex-col rounded-xl px-2 pb-2 ${tint} ${
        isDropTarget
          ? "ring-2 ring-inset ring-accent forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
          : ""
      }`}
    >
      <div className="flex h-10 shrink-0 items-center gap-2">
        {color ? (
          <OptionPill label={label} color={color} dot />
        ) : (
          <span className="truncate text-[12px] font-medium text-muted">{label}</span>
        )}
        <span data-testid="board-column-count" className="text-[12px] tabular-nums text-subtle">
          {count ?? records.length}
        </span>
        <span className="ml-auto flex items-center">
          {color && onColor ? <ColumnMenu label={label} color={color} onColor={onColor} /> : null}
          {onNew ? (
            <button
              type="button"
              aria-label={`New record in ${label}`}
              title="New record"
              onClick={onNew}
              className="grid size-6 place-items-center rounded-md text-subtle opacity-0 transition-opacity duration-75 hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover/column:opacity-100"
            >
              <Plus size={14} strokeWidth={1.9} aria-hidden />
            </button>
          ) : null}
        </span>
      </div>
      <div ref={scrollRef} role="list" aria-label={label} className="min-h-2 overflow-y-auto">
        {/* Clipped: the virtualizer rounds card heights, so at fractional
            display scaling the last card's padding can overhang by a
            fraction of a pixel and show a scrollbar. */}
        <div
          style={{ height: virtualizer.getTotalSize(), position: "relative", overflow: "hidden" }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const record = records[item.index];
            if (!record) return null;
            return (
              <div
                key={record.id}
                ref={virtualizer.measureElement}
                data-index={item.index}
                // The bottom padding is the gap between cards; inside the
                // measured wrapper it rides the virtual offsets.
                className="absolute left-0 top-0 w-full pb-2"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <BoardCard
                  record={record}
                  fields={fields}
                  groupBy={groupBy}
                  statuses={statuses}
                  statusVersion={statusVersion}
                  onOpen={onOpen}
                  onCellChange={onCellChange}
                  personLabel={personLabel}
                  fieldLabel={fieldLabel}
                  recordName={recordName}
                  canDrag={canDrag}
                  open={record.id === openRecordId}
                />
              </div>
            );
          })}
        </div>
      </div>
      {onNew ? (
        <button
          type="button"
          onClick={onNew}
          tabIndex={-1}
          className="flex h-8 shrink-0 items-center gap-2 rounded-md px-3 text-left text-[13px] text-muted transition-colors duration-75 hover:bg-hover hover:text-ink"
        >
          <Plus size={14} strokeWidth={1.9} aria-hidden />
          New
        </button>
      ) : null}
      {footer}
    </section>
  );
}

export function BoardView({
  schema,
  groups,
  groupBy,
  visibleFields,
  onCellChange,
  onOpenRecord,
  openRecordId,
  onNewRecord,
  onOptionColorChange,
  personLabel,
  fieldLabel,
  recordName,
  groupFooter,
  groupCount,
  hideEmptyNoValue = false,
  cellStatuses: statuses = NO_STATUSES,
}: BoardViewProps) {
  const changes = useStatusesChange(statuses);
  // The grouped field names every column, so cards leave it off.
  const fields = useMemo(
    () => deriveColumns(schema, visibleFields).filter((field) => field.name !== groupBy),
    [schema, visibleFields, groupBy],
  );
  const groupField = useMemo(
    () => schema.fields.find((field) => field.name === groupBy) ?? null,
    [schema, groupBy],
  );
  const paged = groupFooter !== undefined;
  const columns = useMemo(() => {
    const all = withMoves(boardColumns(groups, groupField, paged), groupBy, statuses);
    // Last, so showing it as a drag starts moves no other column.
    return hideEmptyNoValue
      ? [...all.filter((c) => c.value !== null), ...all.filter((c) => c.value === null)]
      : all;
  }, [groups, groupField, paged, groupBy, statuses, changes, hideEmptyNoValue]);
  const cardIndex = useMemo(() => {
    const map = new Map<string, { record: CollectionRecord; columnIndex: number }>();
    columns.forEach((column, columnIndex) => {
      for (const record of column.records) map.set(record.id, { record, columnIndex });
    });
    return map;
  }, [columns]);

  const [draggingId, setDraggingId] = useState<string | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  // The column a card stood in when it was picked up. It can move under the pointer.
  const openedOn = useOpenedOn(draggingId, () => {
    const record = draggingId === null ? undefined : cardIndex.get(draggingId)?.record;
    if (!record) return null;
    const indexed = record.values.find((entry) => entry.field === groupBy);
    return seenValue(groupBy, indexed, statuses.get(record.id, groupBy));
  });
  const handleDragStart = (event: DragStartEvent) => {
    const id = event.operation.source?.id;
    // On a canvas the columns flex to fill the widget. Adding the empty
    // drop target must not squeeze the column under the pointer sideways.
    // Computed width is in layout pixels even when the canvas is zoomed.
    const first = strip.current?.firstElementChild;
    if (hideEmptyNoValue && first && typeof id === "string")
      strip.current?.style.setProperty("--board-drag-width", getComputedStyle(first).width);
    setDraggingId(typeof id === "string" ? id : null);
  };
  const handleDragEnd = (event: DragEndEvent) => {
    strip.current?.style.removeProperty("--board-drag-width");
    setDraggingId(null);
    if (!onCellChange || event.canceled) return;
    const { source, target } = event.operation;
    if (!source || !target) return;
    if (typeof source.id !== "string" || typeof target.id !== "number") return;
    const column = columns[target.id];
    const entry = cardIndex.get(source.id);
    if (!column || !entry || entry.columnIndex === target.id) return;
    onCellChange({
      recordId: entry.record.id,
      recordPath: entry.record.path,
      field: groupBy,
      value: column.value,
      ...openedOn.changed(),
    });
  };

  if (
    columns.length === 0 ||
    (cardIndex.size === 0 && !groupFooter && groupField?.type !== "select")
  ) {
    return (
      <div className="px-5 py-6 text-[13px] text-muted">No records in this Collection yet.</div>
    );
  }

  const options = groupField?.type === "select" ? new Set(groupField.options) : null;
  return (
    <DragDropProvider onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
      <div ref={strip} className="flex h-full items-start gap-3 overflow-x-auto px-5 pb-4 pt-3">
        {columns.map((column, index) => {
          const group = column.groupIndex === null ? null : (groups[column.groupIndex] ?? null);
          const option =
            typeof column.value === "string" && options?.has(column.value) ? column.value : null;
          const label = columnLabel(column.value, groupField, personLabel, fieldLabel);
          const footer =
            group && column.groupIndex !== null
              ? groupFooter?.(group, column.groupIndex)
              : undefined;
          if (
            hideEmptyNoValue &&
            column.value === null &&
            !column.records.length &&
            !footer &&
            draggingId === null &&
            columns.length > 1
          )
            return null;
          return (
            <BoardColumn
              key={valueKey(column.value)}
              column={column}
              index={index}
              label={label}
              color={option !== null && groupField ? optionColor(groupField, option) : null}
              fields={fields}
              groupBy={groupBy}
              statuses={statuses}
              statusVersion={changes}
              draggingId={draggingId}
              onOpen={onOpenRecord}
              onCellChange={onCellChange}
              openRecordId={openRecordId}
              onNew={
                onNewRecord && (option !== null || column.value === null)
                  ? () => onNewRecord(column.value)
                  : undefined
              }
              onColor={
                option !== null && onOptionColorChange
                  ? (color) => onOptionColorChange(option, color)
                  : undefined
              }
              personLabel={personLabel}
              fieldLabel={fieldLabel}
              recordName={recordName}
              footer={footer}
              count={
                group && column.groupIndex !== null
                  ? groupCount?.({ ...group, records: column.records }, column.groupIndex)
                  : undefined
              }
              canDrag={!!onCellChange}
            />
          );
        })}
      </div>
      <DragOverlay>
        {(source) => {
          const entry = typeof source.id === "string" ? cardIndex.get(source.id) : undefined;
          if (!entry) return null;
          return (
            <div
              data-drag-overlay=""
              className="dohc-elevated relative flex w-[256px] cursor-grabbing flex-col gap-2 rounded-lg border border-ink/20 bg-bg p-3 dark:bg-panel"
            >
              <BoardCardBody
                record={entry.record}
                fields={fields}
                groupBy={groupBy}
                statuses={statuses}
                personLabel={personLabel}
                fieldLabel={fieldLabel}
                recordName={recordName}
                interactive={false}
              />
            </div>
          );
        }}
      </DragOverlay>
    </DragDropProvider>
  );
}
