import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import type { Range } from "@tanstack/react-virtual";
import {
  Grid2X2,
  Bot,
  CircleAlert,
  Clock,
  History,
  Maximize2,
  Plus,
  RotateCw,
  TriangleAlert,
  User,
  X,
  Zap,
} from "lucide-react";
import type {
  CollectionIndexedValue,
  CollectionQuerySort,
  CollectionRecord,
  CollectionSchema,
  CollectionValue,
  FieldDefinition,
  OptionColor,
} from "@dohc/workspace-contracts";
import { tableStep, useTableSelection, type TableCell } from "./selection";
import { copyCells } from "./tableClipboard";
import { useRangeDrag } from "./useRangeDrag";
import { RangeSummary } from "./RangeSummary";
import { deriveColumns } from "../columns";
import { recordLabel } from "../recordLabel";
import type { CollectionQueryExecutor } from "../store";
import { FieldHeader, type TableColumnMenu } from "./FieldHeader";
import {
  replayedSelection,
  useCarriedSelections,
  type CarriedSelection,
} from "../useAcknowledgedSelection";
import { fitColumn, clampWidth, MIN_COLUMN_WIDTH, useTableLayout } from "./useTableLayout";
import {
  asText,
  CellEditor,
  FieldCell,
  type RelationChipTarget,
  type RelationChipWrapper,
} from "./cells";
import { composing, pickerWidth, type CellMove, type TablePerson } from "./pickers";
import { noteTick } from "../useTickLanding";
import { refuse } from "../motion";

/**
 * One inline edit, surfaced for the host to apply through its own write path
 * (the frontmatter map on desktop, `collections.edit` in the SDK). The
 * package never writes.
 */
export interface CollectionCellChange {
  recordId: string;
  recordPath: string;
  field: string;
  value: CollectionValue;
  /** Observed value and pending local predecessor values for this edit. */
  previousValues?: readonly CollectionValue[];
  /**
   * The stored value the person had last seen in the cell when they began,
   * when it may be another one now, as when it changed behind their editor.
   */
  openedOn?: CollectionValue;
}

/**
 * A typed select value the field's options do not have yet. The host adds
 * `option` to the schema first and writes `value` to the cell only after
 * that write succeeds; the package never writes either. One edit adds one
 * option.
 */
export interface CollectionOptionCreate {
  recordId: string;
  recordPath: string;
  field: string;
  option: string;
  value: CollectionValue;
  previousValues?: readonly CollectionValue[];
}

/**
 * A mark after a field's name in the header, such as the ⚡ of a field that
 * automations set. The host supplies the icon and its words; hovering the
 * header or giving its sort control keyboard focus shows the words, and
 * screen readers hear them as the control's description.
 */
export interface TableFieldMark {
  icon: ReactNode;
  label: string;
}

/**
 * What the person did to one cell that the host has not confirmed. `value`
 * shows in place of the stored one, and the editor opens on it. With
 * `stored`, the Collection refused the change: the cell shows the stored
 * value with `value` beside it as not saved, and the next edit starts from
 * `value`. The stored value is `stored.value` when the host knows of a saved
 * change the record does not show yet. With `conflict`, only another change
 * to the record stood in the way, so the cell offers `value` again. The host
 * gives the words: the table cannot know why a change waits or was refused.
 * `discard` gives the change up for good. Absent, the cell offers only Try again.
 * A `held` change is kept and lands later: the cell shows the stored value beside the words until dismissed.
 * `seen` is the stored value the person last saw in a cell that now shows their own.
 */
export type TableCellStatus = {
  value: CollectionValue;
  seen?: CollectionValue;
  /** An Undo already pressed takes this value back once it saves, so the same value given again is a new edit. */
  undone?: true;
} & (
  | { state: "pending" }
  | { state: "waiting"; reason: string }
  | { state: "held"; reason: string; dismiss(): void }
  | { state: "unconfirmed"; reason: string; retry(): void; discard?(): void }
  | {
      state: "refused";
      reason: string;
      dismiss(): void;
      stored?: true | { value: CollectionValue };
      conflict?: true;
    }
);

/**
 * The host's unconfirmed cells. Each cell reads its own, so a change of
 * status draws that cell and no other.
 */
export interface TableCellStatuses {
  subscribe(listener: () => void): () => void;
  /** The same object until this cell's status changes. */
  get(recordId: string, field: string): TableCellStatus | undefined;
}

/** A recent external change on one table cell, supplied host-agnostically. */
export interface TableChangeMark {
  author: string;
  actorKind: "agent" | "collaborator" | "automation";
  timeLabel?: string;
  summary?: string;
  beforeText?: string;
  afterText?: string;
  actionLabel?: string;
  onInspect?: () => void;
  onDismiss?: () => void;
}

/** A recent external change on a table row (e.g. any changed cell or record body). */
export interface TableRowChangeMark {
  author: string;
  actorKind: "agent" | "collaborator" | "automation";
  timeLabel?: string;
  summary?: string;
  actionLabel?: string;
  onInspect?: () => void;
  onDismiss?: () => void;
}

/**
 * The host's inline change marks. Each cell and row reads its own mark through
 * `useSyncExternalStore`, so async history loads never re-render untouched rows.
 */
export interface TableChangeMarks {
  subscribe(listener: () => void): () => void;
  getCell(recordId: string, field: string): TableChangeMark | undefined;
  getRow(recordId: string): TableRowChangeMark | undefined;
}

/** A cell the host draws, for a kind of value the table does not know, such as a file. */
export interface TableHostCell {
  /**
   * `tabStop`: the cell's own control is a Tab stop, as in a record's
   * properties. In the table the grid is the stop.
   */
  cell(record: CollectionRecord, tabStop?: boolean): ReactNode;
  /** Only a label the person may read. Without one a custom cell copies as blank. */
  copyText?(record: CollectionRecord): string;
  /**
   * The cell's editor, drawn in the table's overlay. `close` ends the edit.
   * An editor that holds a value it has not saved marks a control
   * `data-unsaved`, as the table's own do. Absent, the cell does not edit.
   */
  editor?(record: CollectionRecord, close: () => void): ReactNode;
}

export { useAbandonedPick } from "./pickers";

/** Text typed into a cell's editor that was neither saved nor cancelled when the editor left the page. */
export interface TableAbandonedDraft {
  recordId: string;
  field: string;
  text: string;
  /** The value a press away from the editor would have saved. Absent when the field cannot take the text, as a number field cannot take a word. */
  value?: CollectionValue;
  /** From a picker, whose value the person had not saved. */
  picker?: true;
  /** The stored value the person had last seen in the cell when its editor opened. */
  openedOn: CollectionValue;
}

/** A value that stops a new row's save: its field, and why, in the host's words. */
export interface TableNewRecordStop {
  field: string;
  reason: string;
}

/** What a new row held that the table did not save. */
export interface TableUnsavedRow {
  values: Readonly<Record<string, CollectionValue>>;
  /** Text an open editor held that its field cannot take, as a word in a number field. */
  text?: { field: string; text: string };
  /** What stopped the save of a row its table closed over. */
  stopped?: TableNewRecordStop;
  /**
   * `field`: the value's field left the table, changed its kind, or takes no
   * value in a new record now. `closed`: the table closed over a row it
   * could not save, as one with text its field cannot take.
   */
  why: "field" | "closed";
}

/**
 * A new record, typed in a row at the end of the table. The table holds the
 * row and what is typed in it. The host saves it, and sees no value before
 * then. Built again only when what a new record takes changes.
 */
export interface TableNewRecord {
  /** Whether a new record takes a value in this field. Absent, every field does. */
  canEdit?(field: FieldDefinition): boolean;
  /**
   * The values a new row starts with, by field key, shown in its cells for
   * the person to change or clear. A row that holds only these is nothing
   * typed. A cleared one is saved as an explicit empty value.
   */
  defaults?: Readonly<Record<string, CollectionValue>>;
  /**
   * Saves a new record with what the row's cells show, by field key. A cell
   * with no value and no default has no key. The host answers a value that
   * stops the save, having sent nothing: the row stays, with the cursor on
   * that field. With no answer the save is the host's. The row leaves the
   * table at once, and the host shows what becomes of the save, and calls
   * `made` with the record's id, so the table keeps it where it was typed.
   */
  save(
    values: Readonly<Record<string, CollectionValue>>,
    made: (recordId: string) => void,
  ): TableNewRecordStop | void;
  /**
   * Takes the table's side, and returns what gives it back. `start` starts
   * the new row, for the host's own New record control. A press on a control
   * marked `data-starts-new-record` does not leave an open row. `shows`
   * answers whether the table has a row for a record, scrolled into sight or not.
   */
  bind?(table: { start(): void; shows(recordId: string): boolean }): () => void;
  /**
   * Receives what the row held and did not save, for the host to keep where
   * the person can copy it. Nothing is created. The words it returns for a
   * value whose field went show on the row.
   */
  onUnsaved(row: TableUnsavedRow): string | void;
}

export interface TableViewProps {
  schema: CollectionSchema;
  records: CollectionRecord[];
  /** The query's sort clauses; header clicks emit replacements. */
  sort?: CollectionQuerySort[];
  /** A view definition's visible field names; omit for every schema field. */
  visibleFields?: readonly string[] | null;
  /** A personal layout scoped by the host to one workspace, collection and view. */
  layoutKey?: string;
  renderColumnMenu?: (actions: TableColumnMenu) => ReactNode;
  onSortChange?: (sort: CollectionQuerySort[]) => void;
  onCellChange?: (change: CollectionCellChange) => number;
  /**
   * Receives what was typed into a text, number, url, or typed person cell
   * when its editor goes with its cell or with the table: the record or the
   * field left the table, or the table closed. The table never saves it.
   */
  onDraftAbandoned?: (draft: TableAbandonedDraft) => void;
  /** Pause controls while keeping the open editor and its draft mounted. */
  editingDisabled?: boolean;
  /** Refuses copying too, for records that only stand in until the host has read them. */
  copyDisabled?: boolean;
  /**
   * Whether this cell takes an edit now, by click or by key. Absent, every
   * cell does. The host checks again when it saves. Built once by the host:
   * a new function rebuilds every column.
   */
  canEditCell?: (record: CollectionRecord, field: FieldDefinition) => boolean;
  /** Whether this field's header sorts. Absent, every field but a button does. */
  canSortField?: (field: FieldDefinition) => boolean;
  /** The cells whose change the host has not confirmed. One store for the table's life. */
  cellStatuses?: TableCellStatuses;
  /** Recent external changes by agents, automations, or collaborators. One store for the table's life. */
  changeMarks?: TableChangeMarks;
  /** Cells the host draws, by field key. Built once by the host, as the marks are. */
  hostCells?: ReadonlyMap<string, TableHostCell>;
  /** What a table with no records says. */
  emptyText?: ReactNode;
  /** Highest saved edit id reflected in this record's queried field value. */
  acknowledgedWriteId?: (record: CollectionRecord, field: string) => number;
  /** Explicitly discarded edit ids retire local input without claiming a save. */
  subscribeToDiscardedWrites?: (listener: (writeId: number) => void) => () => void;
  /**
   * A host that returns the save's edit id, as `onCellChange` does, lets a
   * second edit of the same cell start from this one.
   */
  onCreateOption?: (create: CollectionOptionCreate) => number | void;
  /**
   * Changes the color of one option of a select or multi-select field. The
   * host saves it. Absent, the pickers offer no colors.
   */
  onOptionColorChange?: (field: string, option: string, color: OptionColor) => void;
  /**
   * The people a person field can name. With it, a person cell opens a
   * picker. Absent, a person edit is a typed id. Pair it with `personLabel`,
   * so cells show the same names.
   */
  people?: readonly TablePerson[];
  /**
   * Opens a url value. With it, a click on a filled url cell's text opens
   * the link, and a click beside it edits. Built once by the host: a new
   * function rebuilds every column.
   */
  onOpenLink?: (url: string) => void;
  /**
   * Opens a related record from its chip, while empty cell space or the edit
   * button edits the relation. Built once by the host: a new function rebuilds
   * every column.
   */
  onOpenRelation?: (target: RelationChipTarget, sourceRecord: CollectionRecord) => void;
  /** Wraps each interactive relation chip, e.g. with a contextual peek. */
  wrapRelationChip?: RelationChipWrapper;
  onOpenRecord?: (record: CollectionRecord) => void;
  /**
   * Opens the host's menu for a record at a point in the window: a right
   * press on its row, or the context menu key on its selected cell.
   */
  onRecordMenu?: (
    record: CollectionRecord,
    at: { x: number; y: number },
    keyboard: boolean,
  ) => void;
  /**
   * The record the host shows open, as in a panel beside the table. Its row
   * is marked. While one is open, Escape on a selected cell is left to the
   * host, which closes the record before the table clears its selection.
   */
  openRecordId?: string | null;
  /** Keep panel navigation in step while newly added rows sit at the bottom. */
  onPinnedOrder?: (order: { source: CollectionRecord[]; rows: CollectionRecord[] } | null) => void;
  /**
   * Runs the relation picker's queries against a relation field's related
   * collection. Absent means relation cells stay read-only.
   */
  relationExecutor?: CollectionQueryExecutor;
  /** Maps a person field's user id to a display name. Falls back to the id. */
  personLabel?: (userId: string) => string | null;
  /**
   * The name people read for a field. A host that keys fields by id provides
   * it; absent, the key is the name. Built once by the host: a new function
   * rebuilds every column.
   */
  fieldLabel?: (field: string) => string;
  /** The name people read for a record. Absent, its title, name, or filename. */
  recordName?: (record: CollectionRecord) => string;
  /** Marks by field name. Built once by the host, so rows never pay for them. */
  fieldMarks?: ReadonlyMap<string, TableFieldMark>;
  /**
   * Draws a Button field's cell for one record. The host owns what a press
   * does and how the button looks while it runs. Absent, the cell shows
   * the field's name.
   */
  renderButton?: (field: FieldDefinition, record: CollectionRecord) => ReactNode;
  /**
   * Called when the virtualizer renders within NEAR_END_ROWS of the last
   * loaded record. Hosts respond by loading the next page; extra calls are
   * safe — the collection store no-ops without a cursor or while a page is
   * already in flight.
   */
  onNearEnd?: () => void;
  /** Adds a record in place: the host's New record starts an empty row at the end of the table. */
  newRecord?: TableNewRecord;
  /** Opens the host's add-field affordance from the trailing `+` column header. */
  onAddField?: () => void;
  /** The host chooses between an inline row and opening the new record in a panel. */
  onAddRecord?: (opener: HTMLElement) => void;
  actionsDisabled?: boolean;
  /** One-based row numbers continue from the page's offset. */
  rowOffset?: number;
  /** Review pasted rows as new records. An error describes a refused paste in place. */
  onPasteRows?: (text: string, labels: string[]) => string | void;
}

/** The first field names the record, so it gets room to read. */
const TITLE_COLUMN_WIDTH = 260;
const ROW_HEIGHT = 36;
const HEADER_HEIGHT = 36;
/** How close to the end of the loaded rows `onNearEnd` starts firing. */
const NEAR_END_ROWS = 20;
const indexedValues = new WeakMap<CollectionRecord, Map<string, CollectionIndexedValue>>();

function valueFor(record: CollectionRecord, field: string) {
  let values = indexedValues.get(record);
  if (!values) {
    values = new Map();
    for (const entry of record.values) {
      if (!values.has(entry.field)) values.set(entry.field, entry);
    }
    indexedValues.set(record, values);
  }
  return values.get(field);
}

function defaultColumnWidth(field: FieldDefinition, index: number): number {
  if (index === 0 && field.type === "text") return TITLE_COLUMN_WIDTH;
  switch (field.type) {
    case "text":
    case "url":
    case "relation":
    case "multi-select":
      return 200;
    case "select":
    case "person":
      return 150;
    case "date":
    case "button":
      return 128;
    case "number":
      return 112;
    case "checkbox":
      return 112;
  }
}

// Relation editing needs query access to the related collection; without an
// executor the cell stays read-only. Checkboxes commit through onChange and
// never open an editor. Buttons store no value. A host-drawn cell opens only
// the host's own editor.
export function opensEditor(
  field: FieldDefinition,
  relationExecutor: CollectionQueryExecutor | undefined,
  host: TableHostCell | undefined,
): boolean {
  if (host) return host.editor !== undefined;
  return (
    field.type !== "checkbox" &&
    field.type !== "button" &&
    (field.type !== "relation" || relationExecutor !== undefined)
  );
}

/**
 * The fields whose edit a typed character starts: it replaces a text,
 * number, url, or typed person value, and starts the search in a picker.
 */
export const TYPED_INTO: ReadonlySet<FieldDefinition["type"]> = new Set([
  "text",
  "number",
  "url",
  "person",
  "select",
  "multi-select",
]);
/** Whether a key pressed on a cell asks to change its value. */
const asksToEdit = (key: string, field: FieldDefinition) =>
  key === "F2" ||
  key === "Enter" ||
  key === "Delete" ||
  key === "Backspace" ||
  (key === " " ? field.type === "checkbox" : key.length === 1 && TYPED_INTO.has(field.type));
/** The room a picker keeps between it and the table's right edge. */
const PICKER_EDGE = 8;
/** A host's editor holds a search or a file input, so it gets a popover's room. */
export const HOST_EDITOR_WIDTH = 320;
export const NO_STATUSES: TableCellStatuses = {
  subscribe: () => () => undefined,
  get: () => undefined,
};
export const NO_CHANGE_MARKS: TableChangeMarks = {
  subscribe: () => () => undefined,
  getCell: () => undefined,
  getRow: () => undefined,
};
export function useStatusesChange(statuses: TableCellStatuses): number {
  const [version, changed] = useReducer((count: number) => count + 1, 0);
  useEffect(() => statuses.subscribe(changed), [statuses]);
  return version;
}
const MARK_ICON = { size: 12, strokeWidth: 1.9, "aria-hidden": true } as const;
/** A 16px control inside a cell's line. */
/** Saves the value a conflict left unsaved over the current one. */
export const USE_MINE = "Use mine";
const MARK_BUTTON =
  "grid size-4 shrink-0 place-items-center rounded text-muted transition-colors duration-75 hover:bg-hover hover:text-ink";
/** What Discard does, since nothing brings the change back. A host that lists the change elsewhere says the same there. */
export const DISCARD_HINT = "Stop trying to save this change. It may already be saved.";

/** Rows and columns each arrow key moves the selection by. */
const ARROWS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [-1, 0],
  ArrowDown: [1, 0],
  ArrowLeft: [0, -1],
  ArrowRight: [0, 1],
};

const clamp = (index: number, count: number) => Math.max(0, Math.min(index, count - 1));

/** The new row's key among the records' ids. No record has it. */
const NEW_RECORD_ROW = "\u0000new-record";

const blank = (value: CollectionValue | undefined) =>
  value === undefined ||
  value === null ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/**
 * A value in the new row, with the kind of field it was given under.
 * `touched`: the person typed in the field or set it, whatever value that
 * left. Otherwise the value is a default the row started with.
 */
interface NewRowCell {
  value: CollectionValue;
  type: FieldDefinition["type"];
  touched: boolean;
}

/** What the row says: on a cell, the value that stops its save, and under it, the host's words for a value it gave back. */
type NewRowNote = ({ state: "invalid" } & TableNewRecordStop) | { state: "said"; reason: string };

/** The one new row. `id` rises with each row, so an editor of one row is never the next row's. */
interface NewRowState {
  id: number;
  note: NewRowNote | null;
}

/**
 * The new row's values and what it says. The row is only ever typed in: a
 * save the host takes removes it. Each cell reads its own value, so a value
 * typed in the row draws that cell and no other row.
 */
function createNewRow() {
  let row: NewRowState | null = null;
  let made = 0;
  let defaults: Readonly<Record<string, CollectionValue>> = {};
  const cells = new Map<string, NewRowCell>();
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of [...listeners]) listener();
  };
  const typedIn = (name: string) => cells.get(name)?.touched === true;
  /** The cells that hold no typing start from the defaults, in the fields that still take one. */
  const start = (
    next: Readonly<Record<string, CollectionValue>>,
    fields: readonly FieldDefinition[],
  ) => {
    for (const [name, cell] of [...cells]) if (!cell.touched) cells.delete(name);
    defaults = next;
    for (const field of fields) {
      const value = next[field.name];
      if (value !== undefined && !cells.has(field.name))
        cells.set(field.name, { value, type: field.type, touched: false });
    }
  };
  return {
    /** Text an open editor held when it went with its table, which its field cannot take. */
    unparsed: null as { field: string; text: string } | null,
    cells: cells as ReadonlyMap<string, NewRowCell>,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    row: () => row,
    value: (field: string) => cells.get(field)?.value,
    /** Whether the person typed in this field or set it, whatever value it holds. */
    typedIn,
    /** Whether the person touched any field. A row of defaults left as they are is nothing typed. */
    typed: () => [...cells.keys()].some(typedIn),
    /** What the cells show, by field: typed values, defaults, and an explicit empty value where a default was cleared. */
    values: (): Record<string, CollectionValue> =>
      Object.fromEntries([...cells].map(([field, cell]) => [field, cell.value])),
    open(next: Readonly<Record<string, CollectionValue>>, fields: readonly FieldDefinition[]) {
      cells.clear();
      row = { id: ++made, note: null };
      this.unparsed = null;
      start(next, fields);
      tell();
    },
    close() {
      cells.clear();
      row = null;
      this.unparsed = null;
      tell();
    },
    /** The defaults changed with what a new record takes. The row follows them where it holds no typing. */
    rebase(next: Readonly<Record<string, CollectionValue>>, fields: readonly FieldDefinition[]) {
      if (!row) return;
      start(next, fields);
      tell();
    },
    /**
     * Gives a field a value. `typed`: the person typed it or set it. An
     * editor that closes over a value nobody typed in, as the one a new row
     * opens on, passes false, and its value is taken only where it differs.
     */
    set(field: FieldDefinition, value: CollectionValue, typed = true) {
      if (!row) return;
      const cell = cells.get(field.name);
      const next = blank(value) ? null : value;
      const same = JSON.stringify(cell?.value ?? null) === JSON.stringify(next);
      if (!typed && same) return;
      // A cleared default stays in the row as an explicit empty value. A field with no default that holds nothing
      // again, as an emptied cell or an unticked box, is a field left alone.
      if ((next === null || next === false) && defaults[field.name] === undefined)
        cells.delete(field.name);
      else cells.set(field.name, { value: next, type: field.type, touched: true });
      // The cell no longer holds what stopped the save, and the row has said what it had to.
      if (
        (row.note?.state === "invalid" && row.note.field === field.name) ||
        row.note?.state === "said"
      )
        row = { ...row, note: null };
      tell();
    },
    drop(field: string) {
      if (cells.delete(field)) tell();
    },
    say(reason: string) {
      if (!row) return;
      row = { ...row, note: { state: "said", reason } };
      tell();
    },
    /** A value stops the save: the row says so on its cell until that cell holds another value. */
    stop(stopped: TableNewRecordStop) {
      if (!row) return;
      row = { ...row, note: { state: "invalid", ...stopped } };
      tell();
    },
    /** The row goes with nothing left to show it. Answers what it held. */
    release() {
      if (!row) return null;
      const held = { values: this.values(), typed: this.typed(), unparsed: this.unparsed };
      this.close();
      return held;
    },
  };
}
type NewRow = ReturnType<typeof createNewRow>;

/** One cell of the new row. It reads its own value. */
function NewRowValue(props: {
  row: NewRow;
  field: FieldDefinition;
  label: string;
  /** The cell takes a value now. */
  edits: boolean;
  personLabel: ((userId: string) => string | null) | undefined;
  onOpenLink: ((url: string) => void) | undefined;
}) {
  const { row, field } = props;
  const value = useSyncExternalStore(row.subscribe, () => row.value(field.name));
  return (
    <FieldCell
      field={field}
      label={props.label}
      indexed={
        value === undefined
          ? undefined
          : { field: field.name, value, validation: { status: "valid" }, resolvedRelations: [] }
      }
      personLabel={props.personLabel}
      onChange={props.edits ? (next) => row.set(field, next) : undefined}
      editable={props.edits && field.type !== "checkbox"}
      onOpenLink={props.onOpenLink}
    />
  );
}

/** What stands at the new row's start, where a saved row has Open: Discard, once the row holds something typed. */
function NewRowLead(props: {
  row: NewRow;
  discardRef: { current: HTMLButtonElement | null };
  onDiscard: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { row } = props;
  const typed = useSyncExternalStore(row.subscribe, row.typed);
  // A row that holds nothing typed has nothing to discard.
  if (!typed) return null;
  return (
    <button
      ref={props.discardRef}
      type="button"
      // Shift+Tab and the left arrow on the row's first cell reach it.
      tabIndex={-1}
      aria-label="Discard new record"
      title="Discard"
      className="grid size-6 shrink-0 place-items-center rounded-md text-subtle transition-colors duration-75 hover:bg-hover hover:text-ink"
      onClick={(event) => {
        // The press acts on the row. It neither selects nor edits a cell.
        event.stopPropagation();
        props.onDiscard();
      }}
      onKeyDown={props.onKeyDown}
    >
      <X size={13} strokeWidth={1.9} aria-hidden />
    </button>
  );
}

/**
 * The mark of a change the host has not confirmed, after the cell's value.
 * A pending change is a quiet dot. One that waits, could not be confirmed,
 * or was refused shows an icon, with its words on hover and for a screen
 * reader. The selected cell shows the same words under it. A `still` mark has no buttons.
 * `onUse` saves the value a conflict left unsaved.
 */
export function StatusMark({
  status,
  still,
  onUse,
}: {
  status: TableCellStatus;
  still?: boolean;
  onUse?: (value: CollectionValue) => void;
}) {
  if (status.state === "pending") {
    return (
      <span data-cell-status="pending" className="ml-1 inline-flex shrink-0 items-center">
        <span aria-hidden className="size-1.5 rounded-full bg-subtle" />
        <span className="sr-only">Saving</span>
      </span>
    );
  }
  const Icon =
    status.state === "waiting" || status.state === "held"
      ? Clock
      : status.state === "unconfirmed"
        ? TriangleAlert
        : CircleAlert;
  const tone =
    status.state === "waiting" || status.state === "held"
      ? "text-muted"
      : status.state === "unconfirmed"
        ? "text-warning"
        : "text-danger";
  const action =
    status.state === "unconfirmed" ? "Try again" : status.state === "waiting" ? null : "Dismiss";
  return (
    <span
      data-cell-status={status.state}
      title={status.reason}
      className="ml-1 inline-flex shrink-0 items-center gap-1"
    >
      <Icon {...MARK_ICON} className={tone} />
      <span className="sr-only">{status.reason}</span>
      {!still && onUse && status.state === "refused" && status.conflict ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={USE_MINE}
          title={USE_MINE}
          className={MARK_BUTTON}
          onClick={(event) => {
            event.stopPropagation();
            onUse(status.value);
          }}
        >
          <RotateCw {...MARK_ICON} />
        </button>
      ) : null}
      {action && !still ? (
        <button
          type="button"
          // The grid is the Tab stop. Tab on the selected cell reaches the same action under it.
          tabIndex={-1}
          aria-label={action}
          title={action}
          className={MARK_BUTTON}
          onClick={(event) => {
            // The press acts on the change. It neither selects nor edits the cell.
            event.stopPropagation();
            if (status.state === "unconfirmed") status.retry();
            else if (status.state !== "waiting") status.dismiss();
          }}
        >
          {status.state === "unconfirmed" ? <RotateCw {...MARK_ICON} /> : <X {...MARK_ICON} />}
        </button>
      ) : null}
      {!still && status.state === "unconfirmed" && status.discard ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Discard"
          title={DISCARD_HINT}
          className={MARK_BUTTON}
          onClick={(event) => {
            event.stopPropagation();
            status.discard?.();
          }}
        >
          <X {...MARK_ICON} />
        </button>
      ) : null}
    </span>
  );
}

/** Whether a cell shows its record's value, saved or on its way, and so an edit closed untouched changes nothing. */
export const showsRecordValue = (status: TableCellStatus | undefined) =>
  status === undefined || status.state === "pending";
/** Whether a cell shows its stored value with what the person gave beside it, as not saved. */
export const showsUnsaved = (status: TableCellStatus | undefined) =>
  status?.state === "refused" && status.stored !== undefined;

/** What the person gave, beside the stored value it did not replace. */
export function UnsavedValue({ children }: { children: ReactNode }) {
  return (
    <span
      data-cell-unsaved=""
      title="Not saved"
      className="ml-1 inline-flex max-w-1/2 shrink-0 items-center overflow-hidden rounded-xs bg-danger/8 px-1"
    >
      <span className="sr-only">Not saved: </span>
      {children}
    </span>
  );
}

/** A status's value in place of the stored one. A change the Collection refused only starts the next edit. A held one shows the stored value. */
export function shownValue(
  field: string,
  indexed: CollectionIndexedValue | undefined,
  status: TableCellStatus | undefined,
  editing = false,
): CollectionIndexedValue | undefined {
  if (!status || status.state === "held") return indexed;
  const stored = status.state === "refused" && !editing ? status.stored : undefined;
  if (stored === true) return indexed;
  return {
    field,
    value: (stored ?? status).value,
    validation: { status: "valid" },
    resolvedRelations: indexed?.resolvedRelations ?? [],
  };
}

/** The stored value the person has last seen in a cell, which one of their own unsaved values may cover. */
export function seenValue(
  field: string,
  indexed: CollectionIndexedValue | undefined,
  status: TableCellStatus | undefined,
): CollectionValue {
  return status?.seen === undefined
    ? (shownValue(field, indexed, status)?.value ?? null)
    : status.seen;
}

/**
 * The stored value the person had last seen in a cell when they began:
 * `opened` always, `changed` only once `seen` gives another. `cell` names the
 * cell with an open editor, or is null. A multi-select edit replays onto the
 * newer picks instead.
 */
export function useOpenedOn(
  cell: string | null,
  seen: () => CollectionValue,
): { opened(): CollectionValue; changed(): Pick<CollectionCellChange, "openedOn"> } {
  const now = () => {
    const value = seen();
    return value === "" ? null : value;
  };
  const opened = useRef<{ cell: string | null; value: CollectionValue }>({
    cell: null,
    value: null,
  });
  if (opened.current.cell !== cell) opened.current = { cell, value: now() };
  return {
    opened: () => opened.current.value,
    changed: () =>
      JSON.stringify(now()) === JSON.stringify(opened.current.value)
        ? {}
        : { openedOn: opened.current.value },
  };
}

/** Where an edit starts. A multi-select edit replays onto the stored picks when this surface carries newer picks. */
export function editStart(
  field: FieldDefinition,
  indexed: CollectionIndexedValue | undefined,
  status: TableCellStatus | undefined,
  carried: CarriedSelection | undefined,
  acknowledged: number,
): CollectionIndexedValue | undefined {
  const replayed =
    field.type === "multi-select" &&
    carried?.pending.some((change) => change.writeId > acknowledged);
  return shownValue(field.name, indexed, replayed ? undefined : status, true);
}

/** Quiet inset left bar for a row with a recent external change. */
function RowChangeBar(props: { marks: TableChangeMarks; recordId: string }) {
  const { marks, recordId } = props;
  const rowMark = useSyncExternalStore(marks.subscribe, () => marks.getRow(recordId));
  if (!rowMark) return null;
  const tone = rowMark.actorKind === "agent" ? "bg-agent" : "bg-warning";
  const label = rowMark.timeLabel
    ? `Changed by ${rowMark.author}, ${rowMark.timeLabel}`
    : `Changed by ${rowMark.author}`;
  return (
    <span
      data-row-changed={rowMark.actorKind}
      title={label}
      className={`pointer-events-none absolute inset-y-1 left-0 z-10 w-[2px] rounded-r ${tone}`}
    >
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * One field cell's content. It reads its own status and change mark, so a
 * change draws this cell alone.
 */
function CellContent(props: {
  field: FieldDefinition;
  label: string;
  record: CollectionRecord;
  indexed: CollectionIndexedValue | undefined;
  statuses: TableCellStatuses;
  changeMarks: TableChangeMarks;
  host: TableHostCell | undefined;
  editable: boolean;
  /** Takes a checkbox's toggle and a value used again. Absent, the cell can't change. */
  onChange: ((change: CollectionCellChange) => number) | undefined;
  personLabel: ((userId: string) => string | null) | undefined;
  onOpenLink: ((url: string) => void) | undefined;
  onOpenRelation:
    | ((target: RelationChipTarget, sourceRecord: CollectionRecord) => void)
    | undefined;
  wrapRelationChip: RelationChipWrapper | undefined;
  onInspectChange: (recordId: string, field: string) => void;
}) {
  const { field, record, statuses, changeMarks, host, onChange, onOpenRelation, onInspectChange } =
    props;
  const change =
    onChange &&
    ((value: CollectionValue) =>
      onChange({ recordId: record.id, recordPath: record.path, field: field.name, value }));
  const status = useSyncExternalStore(statuses.subscribe, () =>
    statuses.get(record.id, field.name),
  );
  // Saves over the value shown beside it, and no other.
  const use =
    onChange &&
    ((value: CollectionValue) =>
      onChange({
        recordId: record.id,
        recordPath: record.path,
        field: field.name,
        value,
        openedOn: seenValue(field.name, props.indexed, status),
      }));
  const changeMark = useSyncExternalStore(changeMarks.subscribe, () =>
    changeMarks.getCell(record.id, field.name),
  );
  const content = host ? (
    host.cell(record)
  ) : (
    <FieldCell
      field={field}
      label={props.label}
      indexed={shownValue(field.name, props.indexed, status)}
      personLabel={props.personLabel}
      onChange={change}
      recordId={record.id}
      status={status}
      editable={props.editable}
      onOpenLink={props.onOpenLink}
      onOpenRelation={onOpenRelation ? (target) => onOpenRelation(target, record) : undefined}
      wrapRelationChip={props.wrapRelationChip}
    />
  );
  // A checkbox keeps its element from the tick to the save, to land on.
  if (!status && !changeMark && field.type !== "checkbox") return content;
  const tintClass =
    changeMark && (!status || status.state === "pending")
      ? changeMark.actorKind === "agent"
        ? "bg-agent/[0.07]"
        : "bg-warning/[0.07]"
      : null;
  const dotClass = changeMark?.actorKind === "agent" ? "bg-agent" : "bg-warning";
  const summary = changeMark
    ? changeMark.timeLabel
      ? `Changed by ${changeMark.author} · ${changeMark.timeLabel}`
      : `Changed by ${changeMark.author}`
    : "";
  return (
    <>
      {tintClass ? (
        <span
          aria-hidden="true"
          data-cell-changed={changeMark!.actorKind}
          className={`pointer-events-none absolute inset-0 ${tintClass}`}
        />
      ) : null}
      <span className="relative z-[1] flex min-w-0 flex-1 items-center overflow-hidden">
        {content}
        {!host && showsUnsaved(status) ? (
          <UnsavedValue>
            <FieldCell
              field={field}
              label={`${props.label}, not saved`}
              indexed={shownValue(field.name, props.indexed, status, true)}
              personLabel={props.personLabel}
              emptyText="Empty"
            />
          </UnsavedValue>
        ) : null}
      </span>
      {changeMark && status?.state !== "pending" ? (
        <button
          type="button"
          tabIndex={-1}
          data-testid="table-change-mark"
          data-change-actor={changeMark.actorKind}
          aria-label={`${summary}. Inspect change`}
          title={summary}
          className="relative z-[1] ml-1 inline-grid size-4 shrink-0 cursor-pointer place-items-center rounded transition-colors hover:bg-hover"
          onClick={(event) => {
            event.stopPropagation();
            onInspectChange(record.id, field.name);
          }}
        >
          <span
            aria-hidden="true"
            className={
              changeMark.actorKind === "automation"
                ? `size-1.5 rotate-45 ${dotClass}`
                : `size-1.5 rounded-full ${dotClass}`
            }
          />
        </button>
      ) : null}
      {status ? <StatusMark status={status} onUse={use} /> : null}
    </>
  );
}

/** The cell whose editor is open, and the character that opened it, if one did. */
interface EditingCell extends TableCell {
  typed?: string;
}

const TableRow = memo(function TableRow({
  row,
  rowIndex,
  start,
  rowOffset,
  fields,
  widths,
  gutter,
  addFieldWidth,
  current,
  selectedColumn,
  selectedCellId,
  describedBy,
  rangeColumns,
  top,
  bottom,
  arriving,
  onArrived,
  recordName,
  onOpenRecord,
  onRecordMenu,
  changeMarks,
  click,
  renderCell,
}: Pick<TableViewProps, "recordName" | "onOpenRecord" | "onRecordMenu" | "changeMarks"> & {
  row: CollectionRecord;
  rowIndex: number;
  start: number;
  rowOffset: number;
  fields: FieldDefinition[];
  widths: number[];
  gutter: number;
  addFieldWidth: number;
  current: boolean;
  selectedColumn?: number;
  selectedCellId: string;
  describedBy?: string;
  rangeColumns?: ReadonlySet<string>;
  top: boolean;
  bottom: boolean;
  arriving: boolean;
  onArrived: (id: string) => void;
  click: RefObject<(row: number, column: number, edit: boolean) => void>;
  renderCell: (record: CollectionRecord, field: FieldDefinition) => ReactNode;
}) {
  return (
    <div
      role="row"
      data-record-id={row.id}
      data-index={rowIndex}
      aria-rowindex={rowIndex + 2}
      data-highlighted={selectedColumn !== undefined || undefined}
      data-in-range={rangeColumns ? true : undefined}
      aria-current={current ? "true" : undefined}
      className={`group absolute left-0 top-0 flex w-full ${arriving ? "dohc-arrive" : ""}`}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) onArrived(row.id);
      }}
      onContextMenu={
        onRecordMenu &&
        ((event) => {
          // Selected text keeps the window's Copy menu, and a dialog or card a
          // cell opened over the page is not the row.
          const target = event.target;
          const selection = window.getSelection();
          if (
            !(target instanceof Element) ||
            !event.currentTarget.contains(target) ||
            target.closest("[popover]") ||
            (selection &&
              !selection.isCollapsed &&
              event.currentTarget.contains(selection.anchorNode))
          )
            return;
          event.preventDefault();
          onRecordMenu(row, { x: event.clientX, y: event.clientY }, false);
        })
      }
      style={{
        height: ROW_HEIGHT,
        transform: `translateY(${start - HEADER_HEIGHT}px)`,
      }}
    >
      {onOpenRecord ? (
        <div
          role="gridcell"
          className="dohc-grid-gutter sticky left-0 z-[5] flex shrink-0 items-center justify-center border-b border-r border-line"
          style={{ width: gutter }}
        >
          {changeMarks ? <RowChangeBar marks={changeMarks} recordId={row.id} /> : null}
          <button
            type="button"
            // Ctrl+Enter opens the selected record without a Tab stop per row.
            tabIndex={-1}
            aria-label={`Open ${recordName?.(row) ?? recordLabel(row)}`}
            title="Open record"
            className="relative grid size-full place-items-center text-[12px] tabular-nums hover:text-hue-teal"
            onClick={() => onOpenRecord(row)}
          >
            <span aria-hidden>{rowOffset + rowIndex + 1}</span>
            <Maximize2 size={14} strokeWidth={1.9} aria-hidden />
          </button>
        </div>
      ) : null}
      {fields.map((field, index) => {
        const isSelected = selectedColumn === index;
        const inRange = rangeColumns?.has(field.name);
        const edges =
          rangeColumns && inRange
            ? [
                top ? "t" : "",
                bottom ? "b" : "",
                !fields[index - 1] || !rangeColumns.has(fields[index - 1]!.name) ? "l" : "",
                !fields[index + 1] || !rangeColumns.has(fields[index + 1]!.name) ? "r" : "",
              ].join("")
            : undefined;
        const isPinned = index === 0;
        return (
          <div
            key={field.name}
            role="gridcell"
            id={isSelected ? selectedCellId : undefined}
            data-table-column={index}
            data-field={field.name}
            data-active={isSelected || undefined}
            aria-selected={isSelected || inRange || undefined}
            data-edges={edges || undefined}
            aria-describedby={isSelected ? describedBy : undefined}
            className={`dohc-grid-cell flex shrink-0 items-center overflow-hidden border-b border-r border-line px-2.5 text-ink ${isPinned ? "sticky z-[5] font-medium" : "relative"}`}
            style={isPinned ? { width: widths[index], left: gutter } : { width: widths[index] }}
            onClick={(event) => {
              // A dialog the host's button opens is the cell's
              // child in React, not on the page.
              if (event.currentTarget.contains(event.target as Node))
                click.current(
                  rowIndex,
                  index,
                  !!(event.target as Element).closest(
                    event.detail === 0 ? "[data-edit-cell],[data-cell-value]" : "[data-edit-cell]",
                  ),
                );
            }}
          >
            {isPinned && !onOpenRecord && changeMarks ? (
              <RowChangeBar marks={changeMarks} recordId={row.id} />
            ) : null}
            {renderCell(row, field)}
          </div>
        );
      })}
      {addFieldWidth > 0 ? (
        <div
          aria-hidden
          className="shrink-0 grow border-b border-line"
          style={{ width: addFieldWidth }}
        />
      ) : null}
    </div>
  );
});

export function TableView({
  schema,
  records,
  sort,
  visibleFields,
  layoutKey,
  renderColumnMenu,
  onSortChange,
  onCellChange,
  onDraftAbandoned,
  editingDisabled = false,
  copyDisabled = false,
  canEditCell,
  canSortField,
  cellStatuses,
  changeMarks,
  hostCells,
  emptyText,
  acknowledgedWriteId,
  subscribeToDiscardedWrites,
  onCreateOption,
  onOptionColorChange,
  people,
  onOpenLink,
  onOpenRelation,
  wrapRelationChip,
  onOpenRecord,
  onRecordMenu,
  openRecordId,
  onPinnedOrder,
  relationExecutor,
  personLabel,
  fieldLabel,
  recordName,
  fieldMarks,
  renderButton,
  onNearEnd,
  newRecord,
  onAddField,
  onAddRecord,
  actionsDisabled = false,
  rowOffset = 0,
  onPasteRows,
}: TableViewProps) {
  const visible = useMemo(() => deriveColumns(schema, visibleFields), [schema, visibleFields]);
  const layout = useTableLayout(visible, layoutKey);
  const { fields, widths: resizedWidths } = layout;
  const [viewport, setViewport] = useState(0);
  const gutter = onOpenRecord
    ? Math.max(40, 16 + 8 * String(rowOffset + records.length).length)
    : 0;
  const addFieldWidth = !onAddField ? 0 : viewport && viewport < 600 ? 40 : 110;
  const widths = useMemo(() => {
    const preferred = fields.map((field, index) =>
      Object.hasOwn(resizedWidths, field.name)
        ? resizedWidths[field.name]!
        : defaultColumnWidth(field, index),
    );
    if (!viewport || !fields.length) return preferred;
    const room = viewport - gutter;
    const spare = room - addFieldWidth - preferred.reduce((a, b) => a + b, 0);
    const flexible = fields.filter(
      (field) =>
        ["text", "url", "relation"].includes(field.type) &&
        !Object.hasOwn(resizedWidths, field.name),
    );
    return preferred.map((width, i) => {
      const natural =
        spare > 0 && flexible.includes(fields[i]!)
          ? clampWidth(width + Math.floor(spare / flexible.length))
          : width;
      // Keep the next field reachable in a split, even after a wide resize.
      if (i !== 0) return natural;
      const limit =
        fields.length === 1
          ? room - addFieldWidth
          : Object.hasOwn(resizedWidths, fields[i]!.name)
            ? Math.max(120, room - 240)
            : Math.min(Math.floor(room * 0.48), Math.max(120, room - 280));
      return Math.min(natural, Math.max(MIN_COLUMN_WIDTH, limit));
    });
  }, [fields, resizedWidths, viewport, gutter, addFieldWidth]);
  const columnWidth = (index: number) => widths[index] ?? TITLE_COLUMN_WIDTH;
  const columnLeft = (index: number) => {
    let left = 0;
    for (let i = 0; i < index && i < widths.length; i += 1) left += widths[i]!;
    return left;
  };

  const [pasteProblem, setPasteProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingCell | null>(null);
  const [inspectedChange, setInspectedChange] = useState<TableCell | null>(null);
  const inspectChangeCell = useCallback((recordId: string, field: string) => {
    setInspectedChange((current) =>
      current?.recordId === recordId && current.field === field ? null : { recordId, field },
    );
  }, []);

  // The new row. Its values stay out of this component's state, so typing in it draws no other row.
  const newRow = useState(createNewRow)[0];
  const draft = useSyncExternalStore(newRow.subscribe, newRow.row);
  const hasDraft = draft !== null && newRecord !== undefined;
  const draftNote = hasDraft ? draft.note : null;
  const draftOpen = hasDraft && !editingDisabled;
  const [pinnedRows, setPinned] = useState<ReadonlyMap<string, number>>(new Map());
  const pinRun = useRef(0);
  const saves = useRef(0);
  const arriving = useRef(new Set<string>());
  const onArrived = useCallback((id: string) => {
    arriving.current.delete(id);
  }, []);
  const outside = useRef(false);
  const unpin = () => {
    pinRun.current += 1;
    setPinned((pins) => (pins.size === 0 ? pins : new Map()));
  };
  const sortKey = JSON.stringify(sort ?? []);
  useEffect(() => unpin(), [sortKey]);
  const madeNow =
    (run = pinRun.current, at = (saves.current += 1)) =>
    (recordId: string) => {
      arriving.current.add(recordId);
      if (pinRun.current === run) setPinned((pins) => new Map(pins).set(recordId, at));
    };
  const ordered = useMemo(
    () =>
      pinnedRows.size
        ? records.toSorted((a, b) => (pinnedRows.get(a.id) ?? 0) - (pinnedRows.get(b.id) ?? 0))
        : records,
    [records, pinnedRows],
  );

  const panelShowing = openRecordId != null;
  useLayoutEffect(() => {
    if (!onPinnedOrder || !panelShowing || ordered === records) return;
    onPinnedOrder({ source: records, rows: ordered });
    return () => onPinnedOrder(null);
  }, [panelShowing, onPinnedOrder, records, ordered]);

  const { selected, setSelected, range, extend } = useTableSelection(ordered, fields);
  const anchor = range?.origin ?? selected;

  const renderCell = useCallback(
    (record: CollectionRecord, field: FieldDefinition) => {
      if (field.type === "button" && renderButton) return renderButton(field, record);
      const host = hostCells?.get(field.name);
      const edits =
        onCellChange !== undefined && !editingDisabled && (canEditCell?.(record, field) ?? true);
      const editable = edits && opensEditor(field, relationExecutor, host);
      const label = fieldLabel?.(field.name) ?? field.name;
      // A host with no unconfirmed changes, no change marks, and no cells of its own gets the plain cell, which reads no store.
      if (!cellStatuses && !host && !changeMarks) {
        return (
          <FieldCell
            field={field}
            label={label}
            indexed={valueFor(record, field.name)}
            personLabel={personLabel}
            onChange={
              edits
                ? (value) =>
                    onCellChange({
                      recordId: record.id,
                      recordPath: record.path,
                      field: field.name,
                      value,
                    })
                : undefined
            }
            editable={editable}
            onOpenLink={onOpenLink}
            onOpenRelation={onOpenRelation ? (target) => onOpenRelation(target, record) : undefined}
            wrapRelationChip={wrapRelationChip}
          />
        );
      }
      return (
        <CellContent
          field={field}
          label={label}
          record={record}
          indexed={valueFor(record, field.name)}
          statuses={cellStatuses ?? NO_STATUSES}
          changeMarks={changeMarks ?? NO_CHANGE_MARKS}
          host={host}
          editable={editable}
          onChange={edits ? onCellChange : undefined}
          personLabel={personLabel}
          onOpenLink={onOpenLink}
          onOpenRelation={onOpenRelation}
          wrapRelationChip={wrapRelationChip}
          onInspectChange={inspectChangeCell}
        />
      );
    },
    [
      onCellChange,
      editingDisabled,
      canEditCell,
      cellStatuses,
      changeMarks,
      hostCells,
      personLabel,
      fieldLabel,
      relationExecutor,
      renderButton,
      onOpenLink,
      onOpenRelation,
      wrapRelationChip,
      inspectChangeCell,
    ],
  );

  // The query and pinned order already supply the final row order. Pass the
  // original records through so replacing one leaves every other row stable.
  const rows = ordered;
  const rowIndexes = useMemo(() => new Map(rows.map((row, index) => [row.id, index])), [rows]);
  // The new row is the last row. It is no record, so the records' rows never hold it.
  const newRowIndex = hasDraft ? rows.length : -1;
  const rowCount = rows.length + (hasDraft ? 1 : 0);
  const rowIndexOf = (recordId: string) =>
    recordId === NEW_RECORD_ROW ? newRowIndex : (rowIndexes.get(recordId) ?? -1);

  const selectedRowIndex = selected === null ? -1 : rowIndexOf(selected.recordId);
  const selectedColumnIndex =
    selected === null ? -1 : fields.findIndex((field) => field.name === selected.field);
  // Where the selected cell is, while the table shows its record and field.
  const at =
    selectedRowIndex >= 0 && selectedColumnIndex >= 0
      ? { row: selectedRowIndex, column: selectedColumnIndex }
      : null;
  const selectedCellId = useId();

  const editingRowIndex = editing === null ? -1 : rowIndexOf(editing.recordId);
  const editingRow = editingRowIndex >= 0 ? rows[editingRowIndex] : undefined;
  const editingNew = editing !== null && hasDraft && editingRowIndex === newRowIndex;
  // An editor goes with its record. Kept, it would open again, and take focus, when the record came back.
  const editingGone =
    editing !== null && editing.recordId !== NEW_RECORD_ROW && editingRowIndex < 0;
  useEffect(() => {
    if (editingGone) setEditing(null);
  }, [editingGone]);
  const editingField =
    editing === null ? undefined : fields.find((field) => field.name === editing.field);
  const editingValue =
    editingRow && editingField ? valueFor(editingRow, editingField.name) : undefined;
  const editingColumn = editingField ? fields.indexOf(editingField) : -1;
  const editingHost = editingField ? hostCells?.get(editingField.name) : undefined;
  // A picker or a host's editor is a popover on its cell, as wide as it needs. Other editors fill the cell.
  const popoverWidth = (field: FieldDefinition) =>
    hostCells?.has(field.name) ? HOST_EDITOR_WIDTH : pickerWidth(field, people !== undefined);
  const editingPickerWidth = editingField ? popoverWidth(editingField) : null;

  // The selected cell's status, read here so its words can show under it.
  const statuses = cellStatuses ?? NO_STATUSES;
  const openedOn = useOpenedOn(editing && `${editing.recordId}:${editing.field}`, () =>
    editing
      ? seenValue(editing.field, editingValue, statuses.get(editing.recordId, editing.field))
      : null,
  );
  const selectedStatus = useSyncExternalStore(statuses.subscribe, () =>
    selected === null ? undefined : statuses.get(selected.recordId, selected.field),
  );
  const marks = changeMarks ?? NO_CHANGE_MARKS;
  const inspectedRowIndex = inspectedChange === null ? -1 : rowIndexOf(inspectedChange.recordId);
  const inspectedColumnIndex =
    inspectedChange === null
      ? -1
      : fields.findIndex((field) => field.name === inspectedChange.field);
  const inspectedMark = useSyncExternalStore(marks.subscribe, () =>
    inspectedChange === null
      ? undefined
      : marks.getCell(inspectedChange.recordId, inspectedChange.field),
  );
  const selectedChangeMark = useSyncExternalStore(marks.subscribe, () => {
    if (selected === null || selectedRowIndex === newRowIndex) return undefined;
    const cellMark = marks.getCell(selected.recordId, selected.field);
    if (cellMark) return cellMark;
    if (selectedColumnIndex === 0) return marks.getRow(selected.recordId);
    return undefined;
  });
  const noteId = useId();
  const noteRef = useRef<HTMLDivElement>(null);
  const hasEditor = (field: FieldDefinition) =>
    opensEditor(field, relationExecutor, hostCells?.get(field.name));
  /** Whether the cell takes an edit now. Every edit path asks, by click or by key. */
  const editsAt = (record: CollectionRecord, field: FieldDefinition) =>
    onCellChange !== undefined && !editingDisabled && (canEditCell?.(record, field) ?? true);

  const carriedSelections = useCarriedSelections(subscribeToDiscardedWrites);
  const carriedSelection = (cell: TableCell) =>
    carriedSelections(JSON.stringify([cell.recordId, cell.field]));

  const scrollRef = useRef<HTMLDivElement>(null);
  // Another page opens at its first row; the same page, read again, keeps its place.
  const shownOffset = useRef(rowOffset);
  useLayoutEffect(() => {
    if (shownOffset.current === rowOffset) return;
    shownOffset.current = rowOffset;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [rowOffset]);
  // Where the right edge fades while columns lie past it: the scrollbar's width, or null when none do.
  const [clippedAt, setClippedAt] = useState<number | null>(null);
  const measureEdge = useCallback(() => {
    const grid = scrollRef.current;
    if (!grid) return;
    setViewport(grid.clientWidth);
    grid.toggleAttribute("data-scrolled", grid.scrollLeft > 0);
    const next =
      grid.scrollLeft + grid.clientWidth < grid.scrollWidth - 1
        ? grid.offsetWidth - grid.clientWidth
        : null;
    setClippedAt((current) => (current === next ? current : next));
  }, []);
  useLayoutEffect(() => {
    measureEdge();
    const grid = scrollRef.current;
    if (!grid || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureEdge);
    observer.observe(grid);
    if (grid.firstElementChild) observer.observe(grid.firstElementChild);
    return () => observer.disconnect();
  }, [measureEdge]);
  const editorRef = useRef<HTMLFieldSetElement>(null);
  // Escape on the grid cancelled the open edit, so what it held is not kept.
  const cancelled = useRef(false);

  /** Whether the new row takes a value in this field. A relation, a button and a host's cell are set once the record exists. */
  const typesNew = (field: FieldDefinition) =>
    field.type !== "button" &&
    field.type !== "relation" &&
    !hostCells?.has(field.name) &&
    (newRecord?.canEdit?.(field) ?? true);
  const newRowElement = useRef<HTMLDivElement>(null);
  const newRowNote = useRef<HTMLDivElement>(null);
  const discardControl = useRef<HTMLButtonElement | null>(null);
  // Every edit of the new row shows in it at once, so a picker never replays one.
  const newRowEdits = useRef(0);
  // The person typed in the open editor. One that closes untouched, as the editor a new row opens on, sets nothing.
  const typedInEditor = useRef(false);
  // The last press, while it is down: on the host's New record, in the new row, or neither.
  const press = useRef<"starts" | "row" | null>(null);
  // The press that left the new row found a value that stops its save, so its click selects nothing.
  const pressHeld = useRef(false);
  const fieldsNow = useRef(fields);
  fieldsNow.current = fields;
  const contract = useRef(newRecord);
  if (newRecord) contract.current = newRecord;
  // Whether a record's row is among the rows on screen, as the table is now.
  const shows = useRef<(recordId: string) => boolean>(() => false);

  // A key that moves the selection or closes the editor sets this, always
  // with a state change. After that render the grid takes focus and scrolls
  // the selected cell clear of its edges and its sticky header.
  const reveal = useRef<boolean | "panel">(false);
  const lastViewport = useRef(viewport);
  useLayoutEffect(() => {
    const resized = lastViewport.current !== viewport;
    lastViewport.current = viewport;
    if (
      resized &&
      !reveal.current &&
      at &&
      (openRecordId || scrollRef.current?.matches(":focus-within"))
    )
      reveal.current = "panel";
    if (!reveal.current) return;
    const panel = reveal.current === "panel";
    reveal.current = false;
    const grid = scrollRef.current;
    if (!grid) return;
    // An editor that opened in this render keeps the focus it took.
    if (!panel && !editorRef.current) grid.focus({ preventScroll: true });
    if (!at) return;
    const top = at.row * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT + HEADER_HEIGHT;
    if (top < grid.scrollTop) grid.scrollTop = top;
    else if (bottom > grid.scrollTop + grid.clientHeight)
      grid.scrollTop = bottom - grid.clientHeight;
    // Keep the selected cell clear of the frozen Open gutter and pinned first column.
    const frozenWidth = gutter + (fields.length > 0 ? columnWidth(0) : 0);
    if (at.column === 0) {
      if (!editorRef.current && grid.scrollLeft > 0) grid.scrollLeft = 0;
    } else {
      const left = gutter + columnLeft(at.column);
      const right = left + columnWidth(at.column);
      if (left < grid.scrollLeft + frozenWidth) {
        grid.scrollLeft = Math.max(0, left - frozenWidth);
      } else if (right > grid.scrollLeft + grid.clientWidth || resized) {
        // Keep a whole date or number next to the pinned field when moving by key.
        let start = left - frozenWidth;
        for (
          let i = at.column - 1;
          i > 0 && right - start + columnWidth(i) <= grid.clientWidth;
          i--
        ) {
          start -= columnWidth(i);
        }
        grid.scrollLeft = Math.max(0, start);
      }
    }
  });

  // Follow a step in the panel without taking its keyboard focus. Later clicks
  // elsewhere in the table can still select a different record beside it.
  const followed = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!openRecordId) {
      followed.current = null;
      return;
    }
    if (followed.current === openRecordId || !fields.length || rowIndexOf(openRecordId) < 0) return;
    followed.current = openRecordId;
    if (editing || hasDraft || (selected?.recordId === openRecordId && !range)) return;
    setSelected({ recordId: openRecordId, field: fields[at?.column ?? 0]!.name });
    reveal.current = "panel";
  });

  /** An editor holding a value it cannot save keeps its place and takes focus, so the value is not lost unseen. */
  const heldEditor = () => {
    const held = editorRef.current?.querySelector<HTMLElement>("[data-unsaved]");
    if (!held) return false;
    if (!held.matches(":focus")) refuse(held);
    held.focus();
    return true;
  };

  const select = (row: number, column: number) => {
    const recordId = row === newRowIndex ? NEW_RECORD_ROW : rows[row]?.id;
    const field = fields[column];
    if (recordId === undefined || !field) return;
    setInspectedChange(null);
    setPasteProblem(null);
    setSelected({ recordId, field: field.name });
    reveal.current = true;
  };

  const extendTo = (origin: TableCell, { row, column }: { row: number; column: number }) => {
    if (heldEditor()) return;
    if (editorRef.current || pressHeld.current || newRow.row()) return;
    setInspectedChange(null);
    setPasteProblem(null);
    extend(origin, row, column);
    reveal.current = true;
  };
  const drag = useRangeDrag(
    anchor,
    ({ row, column }) => {
      const record = rows[row],
        field = fields[column];
      return record && field ? { recordId: record.id, field: field.name } : null;
    },
    extendTo,
  );

  // One cell on or back, wrapping to the next or previous row. Null past
  // either end of the table.
  const beside = (row: number, column: number, back: boolean): [number, number] | null => {
    const next = column + (back ? -1 : 1);
    if (next >= 0 && next < fields.length) return [row, next];
    const wrapped = row + (back ? -1 : 1);
    if (wrapped < 0 || wrapped >= rowCount) return null;
    return [wrapped, back ? fields.length - 1 : 0];
  };

  /**
   * Starts the new row, or moves the cursor to the one already open: its
   * first field that takes typing is selected, and that field's editor opens.
   */
  const startNewRow = () => {
    if (!contract.current || !newRecord || editingDisabled) return;
    if (heldEditor()) return;
    const typable = fieldsNow.current.filter(typesNew);
    const field = typable[0];
    // A table with no field to type in has no row to offer, so the host makes the record as it is.
    if (!field) return void contract.current.save({}, madeNow());
    if (!newRow.row()) newRow.open(contract.current.defaults ?? {}, typable);
    setSelected({ recordId: NEW_RECORD_ROW, field: field.name });
    reveal.current = true;
    if (field.type !== "checkbox") startEdit(NEW_RECORD_ROW, fieldsNow.current.indexOf(field));
    else setEditing(null);
  };
  // The host's own control starts the row as the table is then.
  const startNow = useRef(startNewRow);
  startNow.current = startNewRow;
  useEffect(
    () =>
      newRecord?.bind?.({
        start: () => startNow.current(),
        shows: (recordId) => shows.current(recordId),
      }),
    [newRecord],
  );

  /**
   * Saves the new row: with Enter, or because the cursor left it. A row with
   * nothing typed in it goes and makes no record. A value that stops the
   * save keeps the row, with the cursor on its cell. Otherwise the save is
   * the host's and the row is gone, and Enter starts the next row at once,
   * so the next key is typed in it.
   */
  const commitNewRow = (
    enter: boolean,
    escaped = false,
  ): "none" | "removed" | "kept" | "sent" | "invalid" => {
    const host = contract.current;
    if (!newRow.row() || !newRecord || !host) return "none";
    if (editingDisabled) return "kept";
    const typed = newRow.typed();
    const stopped = typed ? host.save(newRow.values(), madeNow()) : undefined;
    if (stopped) {
      newRow.stop(stopped);
      const field = fieldsNow.current.find((entry) => entry.name === stopped.field);
      const row = newRowElement.current;
      if (!escaped)
        refuse(row?.querySelector(`[data-field="${CSS.escape(stopped.field)}"]`) ?? row);
      if (!field) return "invalid";
      setEditing(null);
      setSelected({ recordId: NEW_RECORD_ROW, field: field.name });
      reveal.current = true;
      return "invalid";
    }
    newRow.close();
    if (typed && enter) startNewRow();
    else setSelected((current) => (current?.recordId === NEW_RECORD_ROW ? null : current));
    return typed ? "sent" : "removed";
  };
  /** The cursor leaves the new row. False when a value that stops the save keeps it there. */
  const leaveNewRow = (escaped = false) => commitNewRow(false, escaped) !== "invalid";

  const discardNewRow = () => {
    if (!newRow.row()) return;
    newRow.close();
    setEditing(null);
    setSelected((current) => (current?.recordId === NEW_RECORD_ROW ? null : current));
    // The control that had focus went with the row.
    reveal.current = true;
  };
  const onDiscardKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event;
    if (key === "Tab" && event.shiftKey) {
      event.preventDefault();
      if (!leaveNewRow()) return;
      if (rows.length > 0) return select(rows.length - 1, fields.length - 1);
      setSelected(null);
      reveal.current = true;
    } else if (key === "Tab" || key === "ArrowRight" || key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      select(newRowIndex, 0);
    }
  };

  const closeEditor = (to?: CellMove | "away") => {
    setEditing(null);
    // A press away closes the editor too, and focus belongs to what was pressed.
    const away = to === "away" || !editorRef.current?.contains(document.activeElement);
    if (editingNew) {
      // A press on another cell of the row, or on New record, stays with the row.
      if (away) {
        if (press.current === null && !leaveNewRow()) pressHeld.current = true;
        else if (outside.current) unpin();
        return;
      }
      reveal.current = true;
      if (to === "down") return void commitNewRow(true);
      if (!to || !editingField) return;
      const next = fields.indexOf(editingField) + (to === "previous" ? -1 : 1);
      if (next >= fields.length) return void leaveNewRow();
      if (next >= 0) select(newRowIndex, next);
      return;
    }
    if (away && outside.current) unpin();
    if (away) return;
    reveal.current = true;
    if (!to || !editingField) return;
    const column = fields.indexOf(editingField);
    if (to === "down") select(clamp(editingRowIndex + 1, rows.length), column);
    else
      select(...(beside(editingRowIndex, column, to === "previous") ?? [editingRowIndex, column]));
  };

  const startEdit = (recordId: string, column: number, typed?: string) => {
    const field = fields[column];
    if (!field) return;
    setInspectedChange(null);
    cancelled.current = false;
    if (range) setSelected({ recordId, field: field.name });
    setPasteProblem(null);
    typedInEditor.current = typed !== undefined;
    setEditing({ recordId, field: field.name, typed });
  };

  const editingKey =
    editing && editingPickerWidth !== null ? `${editing.recordId}:${editing.field}` : null;
  useLayoutEffect(() => {
    const grid = scrollRef.current;
    const editor = editorRef.current;
    if (editingKey === null || !grid || !editor) return;
    const top = editor.offsetTop;
    const needed = HEADER_HEIGHT + top + editor.offsetHeight - grid.clientHeight;
    if (needed > grid.scrollTop) grid.scrollTop = Math.min(needed, top);
  }, [editingKey]);

  // A press anywhere but the new row, its editor and New record leaves the row, which saves it.
  const pressed = useRef<(event: PointerEvent) => void>(() => undefined);
  pressed.current = (event) => {
    pressHeld.current = false;
    press.current = null;
    // Inside a shadow root the document sees the root's host as the target.
    const target = event.composedPath()[0];
    if (!(target instanceof Element)) return;
    if (
      !noteRef.current?.contains(target) &&
      !target.closest('[data-testid="table-change-mark"]')
    ) {
      setInspectedChange(null);
    }
    if (target.closest("[data-starts-new-record]")) press.current = "starts";
    else if (
      newRowElement.current?.contains(target) ||
      newRowNote.current?.contains(target) ||
      noteRef.current?.contains(target) ||
      (editingNew && editorRef.current?.contains(target))
    )
      press.current = "row";
    // An open editor of the row saves what it holds, then closes, and the row is left then.
    else if (!editingNew && !leaveNewRow()) pressHeld.current = true;
    outside.current = press.current === null && !scrollRef.current?.contains(target);
  };
  useEffect(() => {
    const down = (event: PointerEvent) => pressed.current(event);
    const up = () => {
      press.current = null;
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
    };
  }, []);

  // The row follows what a new record takes. Its defaults follow the host's. A typed value whose field left the
  // table, became another kind of field, or takes no value now goes back to the host to keep, and the row says so.
  useEffect(() => {
    if (!newRecord || !newRow.row()) return;
    newRow.rebase(newRecord.defaults ?? {}, fields.filter(typesNew));
    for (const [name, cell] of [...newRow.cells]) {
      const field = fields.find((entry) => entry.name === name);
      const options =
        field && (field.type === "select" || field.type === "multi-select") ? field.options : null;
      const fits =
        field?.type === cell.type &&
        (options === null ||
          (Array.isArray(cell.value) ? cell.value : [cell.value]).every(
            (option) => option === null || options.includes(asText(option)),
          ));
      if (field && fits && typesNew(field)) continue;
      const typed = newRow.typedIn(name);
      newRow.drop(name);
      if (!typed) continue;
      const said = newRecord.onUnsaved({ values: { [name]: cell.value }, why: "field" });
      if (typeof said === "string") newRow.say(said);
    }
  }, [fields, newRecord, newRow]);
  // The row goes with nothing left to show it, so it is saved as it is. Where no row is left to say why it was
  // not, as for text its field cannot take or a value that stops the save, the host gets it whole to keep.
  const release = useRef(() => {
    const held = newRow.release();
    const host = contract.current;
    if (!held || !host) return;
    if (held.unparsed)
      return void host.onUnsaved({ values: held.values, text: held.unparsed, why: "closed" });
    const stopped = held.typed ? host.save(held.values, () => undefined) : undefined;
    if (stopped) host.onUnsaved({ values: held.values, stopped, why: "closed" });
  }).current;
  // A host that stops taking new records, as when a share's access ends, has no row.
  useEffect(() => {
    if (!newRecord) release();
  }, [newRecord, release]);
  // The table closes, as with its view or its tab, which leaves the row. An open editor gives the row its text first.
  useEffect(() => () => queueMicrotask(release), [release]);

  const clickCell = (row: number, column: number, edit = false) => {
    setPasteProblem(null);
    setInspectedChange(null);
    // The press that brought this click left the new row, and a value there stops its save.
    if (pressHeld.current) {
      pressHeld.current = false;
      return;
    }
    if (heldEditor()) return;
    if (row === newRowIndex) {
      const field = fields[column];
      if (!field) return;
      setSelected({ recordId: NEW_RECORD_ROW, field: field.name });
      if (draftOpen && typesNew(field) && field.type !== "checkbox")
        startEdit(NEW_RECORD_ROW, column);
      else {
        if (at?.row === row && at.column === column && !typesNew(field))
          refuse(selectedCellElement());
        scrollRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    const record = rows[row];
    const field = fields[column];
    if (!record || !field) return;
    setSelected({ recordId: record.id, field: field.name });
    const again = !range && at?.row === row && at.column === column;
    if ((edit || again) && editsAt(record, field) && hasEditor(field)) startEdit(record.id, column);
    // A host-drawn button keeps the focus its press took.
    else if (field.type !== "button") {
      if ((edit || again) && !hostCells?.has(field.name) && !editsAt(record, field))
        refuse(selectedCellElement());
      scrollRef.current?.focus({ preventScroll: true });
    }
  };

  // A click on an unchanged row still needs the current selection and editor.
  const click = useRef(clickCell);
  useLayoutEffect(() => {
    click.current = clickCell;
  });
  const openRow = useCallback(
    (record: CollectionRecord) => {
      if (pressHeld.current || editorRef.current?.querySelector("[data-unsaved]")) return;
      scrollRef.current?.focus({ preventScroll: true });
      onOpenRecord?.(record);
    },
    [onOpenRecord],
  );

  const onNewRowKeyDown = (event: KeyboardEvent<HTMLDivElement>, column: number) => {
    const { key } = event;
    const field = fields[column];
    if (!field) return;
    // There is no record to open yet.
    if (key === "Enter" && (event.ctrlKey || event.metaKey)) return event.preventDefault();
    if (key === "Tab") {
      const next = column + (event.shiftKey ? -1 : 1);
      if (next >= 0 && next < fields.length) {
        event.preventDefault();
        return select(newRowIndex, next);
      }
      if (event.shiftKey && discardControl.current) {
        event.preventDefault();
        return discardControl.current.focus();
      }
      if (!leaveNewRow()) return event.preventDefault();
      if (event.shiftKey && rows.length > 0) {
        event.preventDefault();
        select(rows.length - 1, fields.length - 1);
      }
      return;
    }
    if (key === "Escape") {
      // The row takes this Escape, so it is not the host's.
      event.stopPropagation();
      if (leaveNewRow(true)) setSelected(null);
      return;
    }
    const arrow = ARROWS[key];
    if (arrow) {
      event.preventDefault();
      if (arrow[0] > 0) return;
      if (arrow[0] < 0) {
        if (rows.length > 0 && leaveNewRow()) select(rows.length - 1, column);
        return;
      }
      if (arrow[1] < 0 && column === 0) return discardControl.current?.focus();
      return select(newRowIndex, clamp(column + arrow[1], fields.length));
    }
    if (key === " ") event.preventDefault();
    if (key === "Enter") {
      event.preventDefault();
      return void commitNewRow(true);
    }
    if (!draftOpen || !typesNew(field)) {
      if (asksToEdit(key, field) && !event.repeat) refuse(selectedCellElement());
      return;
    }
    if (field.type === "checkbox") {
      if (key === " ") newRow.set(field, newRow.value(field.name) !== true);
      return;
    }
    if (key === " ") return;
    if (key === "F2") {
      event.preventDefault();
      return startEdit(NEW_RECORD_ROW, column);
    }
    if (key === "Delete" || key === "Backspace") {
      event.preventDefault();
      newRow.set(field, null);
    } else if (key.length === 1 && TYPED_INTO.has(field.type)) {
      event.preventDefault();
      startEdit(NEW_RECORD_ROW, column, key);
    }
  };

  const selectedCellElement = () =>
    scrollRef.current?.querySelector<HTMLElement>('[role="gridcell"][data-active]') ?? null;

  const refusePaste = (words: string) => {
    setPasteProblem(words);
    refuse(selectedCellElement() ?? scrollRef.current);
  };

  const selectedCellLinks = (cell = selectedCellElement()) =>
    cell ? [...cell.querySelectorAll<HTMLElement>('[role="link"]')] : [];

  const keyboardRoot = (element: HTMLElement): Element | null => {
    const root = element.getRootNode();
    return root instanceof ShadowRoot
      ? root.firstElementChild
      : element.ownerDocument.documentElement;
  };

  const revealCellLink = (cell: HTMLElement, link: HTMLElement) => {
    for (let node = link.parentElement; node && node !== cell; node = node.parentElement) {
      if (node.scrollWidth <= node.clientWidth) continue;
      const box = node.getBoundingClientRect();
      const rect = link.getBoundingClientRect();
      if (rect.left < box.left) {
        node.scrollLeft = Math.max(0, node.scrollLeft - (box.left - rect.left));
      } else if (rect.right > box.right) {
        node.scrollLeft += Math.min(rect.right - box.right + 2, rect.left - box.left);
      }
    }
  };

  const resetCellLinkScroll = (cell: HTMLElement | null) => {
    if (!cell) return;
    for (const node of cell.querySelectorAll<HTMLElement>("*")) {
      if (node.scrollLeft !== 0) node.scrollLeft = 0;
    }
  };

  const focusCellLink = (cell: HTMLElement, link: HTMLElement) => {
    revealCellLink(cell, link);
    keyboardRoot(link)?.toggleAttribute("data-keyboard-nav", true);
    link.focus({ preventScroll: true });
  };

  const onCellLinkKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    cell: HTMLElement,
    links: HTMLElement[],
    linkIndex: number,
  ) => {
    if (!at || at.row === newRowIndex) return;
    const record = rows[at.row];
    const field = fields[at.column];
    if (!record || !field) return;
    const { key } = event;
    const opens = (event.ctrlKey || event.metaKey) && key === "Enter";
    if (opens) {
      event.preventDefault();
      event.stopPropagation();
      return onOpenRecord?.(record);
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      scrollRef.current?.focus({ preventScroll: true });
      return;
    }
    if (key === "F2") {
      event.preventDefault();
      event.stopPropagation();
      if (onCellChange && editsAt(record, field) && hasEditor(field)) {
        startEdit(record.id, at.column);
      } else if (!event.repeat) refuse(cell);
      return;
    }
    if (key === "ArrowLeft" || key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      const step = key === "ArrowRight" ? 1 : -1;
      const nextLink = links[linkIndex + step];
      if (nextLink) {
        focusCellLink(cell, nextLink);
        return;
      }
      const nextColumn = clamp(at.column + step, fields.length);
      if (nextColumn !== at.column) select(at.row, nextColumn);
      return;
    }
    if (key === "ArrowUp" || key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      select(clamp(at.row + (key === "ArrowDown" ? 1 : -1), rowCount), at.column);
      return;
    }
    if (key === "Tab") {
      const nextLink = links[linkIndex + (event.shiftKey ? -1 : 1)];
      if (nextLink) {
        event.preventDefault();
        event.stopPropagation();
        focusCellLink(cell, nextLink);
        return;
      }
      if (!event.shiftKey) {
        const action = noteRef.current?.querySelector<HTMLElement>("button");
        if (action) {
          event.preventDefault();
          event.stopPropagation();
          action.focus();
          return;
        }
      }
      const to = beside(at.row, at.column, event.shiftKey);
      if (!to) return;
      event.preventDefault();
      event.stopPropagation();
      select(...to);
    }
  };

  const selectLoaded = () => {
    if (!rows.length || !fields.length || hasDraft) return;
    extendTo(
      { recordId: rows[0]!.id, field: fields[0]!.name },
      { row: rows.length - 1, column: fields.length - 1 },
    );
  };

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (composing(event)) return;
    if (event.key === "Escape" && changeOverlay?.explicit) {
      event.preventDefault();
      event.stopPropagation();
      setInspectedChange(null);
      leaveNote();
      return;
    }
    if (event.target !== event.currentTarget) {
      if (at && at.row !== newRowIndex && !editorRef.current && event.target instanceof Element) {
        const cell = selectedCellElement();
        const links = selectedCellLinks(cell);
        const link = event.target.closest<HTMLElement>('[role="link"]');
        const linkIndex = link ? links.indexOf(link) : -1;
        if (cell && linkIndex >= 0) onCellLinkKeyDown(event, cell, links, linkIndex);
      }
      return;
    }
    const { key } = event;
    const jump = event.ctrlKey || event.metaKey;
    const opens = jump && key === "Enter";
    if (event.altKey) return;
    if (editorRef.current) {
      // An editor left open without focus takes the first Escape, which is then not the host's.
      // One that is paused stays open, and still takes it.
      if (key === "Escape") {
        event.stopPropagation();
        if (!editingDisabled) {
          cancelled.current = true;
          setEditing(null);
        }
      }
      return;
    }
    if (pasteProblem) {
      setPasteProblem(null);
      if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    if (jump && key.toLowerCase() === "a" && rows.length && fields.length && !hasDraft) {
      event.preventDefault();
      return selectLoaded();
    }
    if (!at) {
      if (ARROWS[key] || key === "Home" || key === "End") {
        event.preventDefault();
        select(key === "End" && jump ? rows.length - 1 : 0, key === "End" ? fields.length - 1 : 0);
      }
      return;
    }
    if (at.row === newRowIndex) return jump ? undefined : onNewRowKeyDown(event, at.column);
    const record = rows[at.row];
    const field = fields[at.column];
    if (!record || !field) return;
    if (opens) {
      event.preventDefault();
      return onOpenRecord?.(record);
    }
    const step = tableStep(
      key,
      jump,
      at,
      rows.length,
      fields.length,
      Math.max(
        1,
        Math.floor(((scrollRef.current?.clientHeight ?? 0) - HEADER_HEIGHT) / ROW_HEIGHT) - 1,
      ),
    );
    if (step) {
      event.preventDefault();
      if (event.shiftKey && anchor) return extendTo(anchor, { row: step[0], column: step[1] });
      return select(...step);
    }
    if (key === " " && (event.shiftKey || jump)) {
      event.preventDefault();
      return jump
        ? extendTo(
            { recordId: rows[0]!.id, field: field.name },
            { row: rows.length - 1, column: at.column },
          )
        : extendTo(
            { recordId: record.id, field: fields[0]!.name },
            { row: at.row, column: fields.length - 1 },
          );
    }
    if (jump) return;
    if (range && key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      return select(at.row, at.column);
    }
    if (
      range &&
      (key === "Backspace" ||
        key === "Delete" ||
        (field.type === "checkbox" && (key === " " || key === "Enter")))
    ) {
      event.preventDefault();
      return refusePaste("Choose one cell to edit it.");
    }
    // The context menu key, or Shift+F10, opens the record's menu under its selected cell.
    if (onRecordMenu && (key === "ContextMenu" || (key === "F10" && event.shiftKey))) {
      const box = selectedCellElement()?.getBoundingClientRect();
      if (!box) return;
      event.preventDefault();
      return onRecordMenu(record, { x: box.left, y: box.bottom }, true);
    }
    if (key === "Tab") {
      // A cell that says what went wrong offers its action before the next cell.
      const action = event.shiftKey ? null : noteRef.current?.querySelector<HTMLElement>("button");
      if (action) {
        event.preventDefault();
        return action.focus();
      }
      const to = beside(at.row, at.column, event.shiftKey);
      if (!to) return;
      event.preventDefault();
      return select(...to);
    }
    if (key === "Escape") {
      // While the host shows a record open, Escape closes that record first. The next one clears the selection.
      if (openRecordId !== null && openRecordId !== undefined) return;
      // Clearing the selection uses this Escape, so an ancestor such as an expanded canvas card stays open.
      event.preventDefault();
      event.stopPropagation();
      return setSelected(null);
    }
    if (key === " ") {
      event.preventDefault();
      if (field.type === "relation" || field.type === "url") {
        const cell = selectedCellElement();
        const links = selectedCellLinks(cell);
        if (cell && links.length > 0) {
          focusCellLink(cell, links[0]!);
          return;
        }
      }
    }
    if (key === " " && field.type !== "checkbox" && onOpenRecord) return onOpenRecord(record);
    const canEdit = onCellChange !== undefined && editsAt(record, field);
    if (!canEdit) {
      if (key === "Enter" && (field.type === "relation" || field.type === "url")) {
        const cell = selectedCellElement();
        const links = selectedCellLinks(cell);
        if (links.length === 1) {
          event.preventDefault();
          links[0]!.click();
        } else if (cell && links.length > 1) {
          event.preventDefault();
          focusCellLink(cell, links[0]!);
        }
        if (links.length > 0) return;
      }
      if (asksToEdit(key, field) && !event.repeat) refuse(selectedCellElement());
      return;
    }
    const cell = { recordId: record.id, recordPath: record.path, field: field.name };
    const carried = carriedSelection(cell);
    const acknowledged = acknowledgedWriteId?.(record, field.name) ?? 0;
    const value =
      editStart(
        field,
        valueFor(record, field.name),
        statuses.get(record.id, field.name),
        carried,
        acknowledged,
      )?.value ?? null;
    if (field.type === "checkbox" && (key === "Enter" || key === " ")) {
      event.preventDefault();
      noteTick(selectedCellElement()?.querySelector("input[type=checkbox]"), value !== true);
      return onCellChange({ ...cell, value: value !== true });
    }
    if (key === " ") return;
    if (key === "Enter") {
      event.preventDefault();
      if (hasEditor(field)) {
        startEdit(record.id, at.column);
        return;
      }
      if (field.type === "relation") {
        const selectedCell = selectedCellElement();
        const links = selectedCellLinks(selectedCell);
        if (links.length === 1) links[0]!.click();
        else if (selectedCell && links.length > 1) focusCellLink(selectedCell, links[0]!);
        if (links.length > 0) return;
      }
      if (!event.repeat) refuse(selectedCellElement());
      return;
    }
    if (key === "F2") {
      event.preventDefault();
      if (hasEditor(field)) startEdit(record.id, at.column);
      else if (!event.repeat) refuse(selectedCellElement());
      return;
    }
    // A relation's records are removed in its picker, and a host's value in the host's editor.
    if (!hasEditor(field) || field.type === "relation" || hostCells?.has(field.name)) {
      if (asksToEdit(key, field) && !event.repeat) refuse(selectedCellElement());
      return;
    }
    if (key === "Delete" || key === "Backspace") {
      event.preventDefault();
      if (field.type === "multi-select") {
        // Clear what the picker would show, saved picks the index lacks
        // included, and carry the clear so the next edit starts from it.
        const pending = carried.pending.filter((change) => change.writeId > acknowledged);
        const observed =
          value === null ? [] : Array.isArray(value) ? value.map(asText) : [asText(value)];
        const { selected, previousValues } = replayedSelection(value, observed, pending);
        if (selected.length === 0) return;
        const writeId = onCellChange({ ...cell, value: [], previousValues });
        carried.pending = [...pending, { writeId, added: [], removed: selected }];
      } else if (value !== null) onCellChange({ ...cell, value: null });
    } else if (key.length === 1 && TYPED_INTO.has(field.type)) {
      event.preventDefault();
      startEdit(record.id, at.column, key);
    }
  };

  // Keep the edited row mounted while it is scrolled out of the virtual
  // window so its editor overlay never floats over an empty gap.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      // The new row is no record's row, and is always on the page.
      if (editingRowIndex < 0 || editingNew || indexes.includes(editingRowIndex)) return indexes;
      return [...indexes, editingRowIndex].sort((a, b) => a - b);
    },
    [editingRowIndex, editingNew],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => rows[index]?.id ?? index,
    overscan: 5,
    // The sticky header scrolls with the rows, so they start below it.
    scrollMargin: HEADER_HEIGHT,
    rangeExtractor,
  });
  const virtualItems = virtualizer.getVirtualItems();
  shows.current = (recordId) => rowIndexes.has(recordId);

  // Paging: nearing the end of the loaded rows asks the host for the next
  // page. Driven by the last rendered index, so it also fires when a short
  // first page cannot fill the viewport.
  const lastRenderedIndex = virtualItems.at(-1)?.index ?? -1;
  useEffect(() => {
    if (!onNearEnd || lastRenderedIndex < 0) return;
    if (lastRenderedIndex >= records.length - NEAR_END_ROWS) onNearEnd();
  }, [onNearEnd, lastRenderedIndex, records.length]);

  const primarySort = sort?.[0];
  // The words of the selected cell's status, while no editor covers them.
  const note =
    at && editing === null && selectedStatus && selectedStatus.state !== "pending"
      ? selectedStatus
      : null;
  // Where a value used again goes, while its cell takes changes.
  const noteRow = note && at ? rows[at.row] : undefined;
  const noteField = note && at ? fields[at.column] : undefined;
  const noteCell =
    noteRow && noteField && editsAt(noteRow, noteField)
      ? { recordId: noteRow.id, recordPath: noteRow.path, field: noteField.name }
      : null;
  const leaveNote = () => scrollRef.current?.focus({ preventScroll: true });
  // The value that stops the new row's save, in words under its cell while that cell is selected.
  const invalid =
    draftNote?.state === "invalid" &&
    at?.row === newRowIndex &&
    editing === null &&
    fields[at.column]?.name === draftNote.field
      ? draftNote
      : null;
  // The active change-mark overlay: explicitly clicked mark (even if another cell holds a status note),
  // or the selected cell's mark when no status note or validation error covers it.
  const changeOverlay: {
    row: number;
    column: number;
    mark: TableChangeMark;
    explicit: boolean;
  } | null =
    editing !== null
      ? null
      : inspectedMark && inspectedRowIndex >= 0 && inspectedColumnIndex >= 0
        ? {
            row: inspectedRowIndex,
            column: inspectedColumnIndex,
            mark: inspectedMark,
            explicit: true,
          }
        : !note && !invalid && at && selectedChangeMark
          ? { row: at.row, column: at.column, mark: selectedChangeMark, explicit: false }
          : null;
  // What the new row says under it: a value the row gave back, and a value that stops the save in a field the table does not show.
  const rowNote =
    draftNote !== null &&
    (draftNote.state !== "invalid" || !fields.some((field) => field.name === draftNote.field))
      ? draftNote
      : null;
  const newRowNoteId = useId();

  const onNoteKeyDown = (event: KeyboardEvent<HTMLDivElement>, clearInspect = false) => {
    if (event.key !== "Escape" && event.key !== "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    const actions = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
    const action =
      event.key === "Tab"
        ? actions[actions.indexOf(event.target as HTMLElement) + (event.shiftKey ? -1 : 1)]
        : undefined;
    if (action) return action.focus();
    const to =
      event.key === "Tab" && !event.shiftKey && at ? beside(at.row, at.column, false) : null;
    if (clearInspect) setInspectedChange(null);
    if (to) select(...to);
    else leaveNote();
  };
  const anchorCellOverlay = (row: number, column: number, content: ReactNode) =>
    column === 0 ? (
      <div
        className="pointer-events-none absolute inset-x-0 top-0"
        style={{ paddingTop: (row + 1) * ROW_HEIGHT }}
      >
        {content}
      </div>
    ) : (
      content
    );
  // Both the draft row and saved records follow the current field widths, even
  // when a side panel changes the available space during an edit.
  const pinned = editingColumn === 0;
  const editorWidth = Math.max(columnWidth(editingColumn), editingPickerWidth ?? 0);
  const pickerGrid = editingPickerWidth !== null ? scrollRef.current : null;
  const room = pickerGrid
    ? Math.max(0, pickerGrid.clientWidth - editorWidth - PICKER_EDGE)
    : Infinity;
  const pinnedLeft = Math.min(gutter, room);
  const editorLeft = Math.min(
    gutter + columnLeft(editingColumn),
    (pickerGrid?.scrollLeft ?? 0) + room,
  );
  const cellOverlayStyle = (row: number, column: number, minWidth: number) =>
    column === 0
      ? { left: gutter, marginLeft: gutter, minWidth }
      : { top: (row + 1) * ROW_HEIGHT, left: gutter + columnLeft(column), minWidth };

  const visibleValue = (record: CollectionRecord, field: FieldDefinition) =>
    hostCells?.has(field.name)
      ? undefined
      : shownValue(field.name, valueFor(record, field.name), statuses.get(record.id, field.name));
  const openColumn = Boolean(onOpenRecord);
  const newRowLead = hasDraft ? (
    <NewRowLead
      row={newRow}
      discardRef={discardControl}
      onDiscard={discardNewRow}
      onKeyDown={onDiscardKeyDown}
    />
  ) : null;
  const grid = (
    <div
      ref={scrollRef}
      role="grid"
      aria-multiselectable
      {...drag}
      onScroll={measureEdge}
      onCopy={(event) => {
        if (event.target !== event.currentTarget || !at || at.row === newRowIndex || editing)
          return;
        if (copyDisabled) return refuse(selectedCellElement());
        event.preventDefault();
        event.clipboardData.setData(
          "text/plain",
          copyCells(
            range?.records ?? [rows[at.row]!],
            range?.fields ?? [fields[at.column]!],
            visibleValue,
            hostCells,
            personLabel,
          ),
        );
      }}
      onPaste={(event) => {
        if (event.target !== event.currentTarget || editing) return;
        const raw = event.clipboardData.getData("text/plain");
        if (!raw) return;
        if (hasDraft || editingDisabled) return refuse(selectedCellElement() ?? scrollRef.current);
        event.preventDefault();
        const text = raw.replace(/(?:\r\n?|\n)$/u, "");
        if (/[\t\r\n]/.test(text) || (!records.length && onPasteRows)) {
          if (actionsDisabled) return refusePaste("Finish the open change, then paste again.");
          if (!onPasteRows) return refusePaste("Paste one cell at a time in this table.");
          const labels = fields
            .slice(range ? fields.indexOf(range.fields[0]!) : (at?.column ?? 0))
            .map((field) => fieldLabel?.(field.name) ?? field.name);
          const problem = onPasteRows(raw, labels);
          return problem ? refusePaste(problem) : setPasteProblem(null);
        }
        if (!at || range) return refusePaste("Choose one cell to paste into.");
        const field = fields[at.column]!,
          record = rows[at.row]!;
        if (!editsAt(record, field) || !TYPED_INTO.has(field.type) || hostCells?.has(field.name))
          return refusePaste("Choose a cell that accepts typing.");
        startEdit(record.id, at.column, text);
      }}
      style={range || pasteProblem ? { height: "calc(100% - 32px)" } : undefined}
      aria-rowcount={records.length + 1 + (hasDraft ? 1 : 0)}
      aria-activedescendant={at ? selectedCellId : undefined}
      // One Tab stop for every cell: arrow keys move inside the grid.
      tabIndex={(rowCount > 0 || onPasteRows) && fields.length > 0 ? 0 : undefined}
      // The selected cell's ring shows where the keys act. With no cell
      // selected the grid wears the halo, inset so its scroller cannot clip it.
      // The table's layers, such as its sticky header, stack among themselves
      // and never over a menu of the page that holds the table.
      className={`dohc-collection-grid isolate h-full overflow-auto ${at ? "outline-none" : "focus-visible:-outline-offset-2"}`}
      onKeyDown={onGridKeyDown}
      onFocus={() => (outside.current = false)}
      onBlur={(event) => {
        const from = event.target;
        const to = event.relatedTarget;
        if (from instanceof Element) {
          const fromCell = from.closest<HTMLElement>('[role="gridcell"]');
          if (
            fromCell &&
            from.closest('[role="link"]') !== null &&
            (!(to instanceof Element) ||
              !fromCell.contains(to) ||
              to.closest('[role="link"]') === null)
          ) {
            resetCellLinkScroll(fromCell);
          }
        }
        // Focus moved out of the table, as F6 or a press outside does, leaves the new row, then sorts made rows.
        if (
          !(to instanceof Element || outside.current) ||
          event.currentTarget.contains(to) ||
          to?.closest("[data-starts-new-record]")
        )
          return;
        const editorKeptRow = editingNew && !editingPickerWidth && newRow.row() !== null;
        if (hasDraft && (editorKeptRow || !leaveNewRow())) return;
        unpin();
      }}
    >
      <div className="w-max min-w-full">
        <div
          role="row"
          className="dohc-grid-head sticky top-0 z-20 flex"
          style={{ height: HEADER_HEIGHT }}
        >
          {openColumn ? (
            <div
              role="columnheader"
              className="sticky left-0 z-30 grid shrink-0 place-items-center border-b border-r border-line"
              style={{ width: gutter }}
            >
              <button
                type="button"
                className="grid size-7 place-items-center rounded text-subtle hover:bg-hover hover:text-ink disabled:opacity-50"
                disabled={!rows.length || !fields.length || hasDraft}
                aria-label="Select all loaded cells"
                title="Select all loaded cells"
                onClick={selectLoaded}
              >
                <Grid2X2 size={14} aria-hidden />
              </button>
            </div>
          ) : null}
          {fields.map((field, index) => {
            const label = fieldLabel?.(field.name) ?? field.name;
            // A button stores no value to sort by, so its header is a label.
            const sorts =
              onSortChange && field.type !== "button" && (canSortField?.(field) ?? true);
            return (
              <FieldHeader
                key={field.name}
                highlighted={at?.column === index || !!range?.columns.has(field.name)}
                name={label}
                field={field}
                width={columnWidth(index)}
                stickyLeft={index === 0 ? gutter : null}
                sorted={sorts && primarySort?.field === field.name ? primarySort.direction : null}
                mark={field.type === "button" ? undefined : fieldMarks?.get(field.name)}
                sort={
                  sorts && onSortChange
                    ? (direction) =>
                        onSortChange(direction ? [{ field: field.name, direction }] : [])
                    : undefined
                }
                menu={renderColumnMenu}
                index={index}
                layout={layout}
                fit={() => {
                  const width = fitColumn(scrollRef.current, index, label);
                  if (width !== undefined) layout.resize(field.name, width);
                }}
              />
            );
          })}
          {onAddField ? (
            <div
              role="columnheader"
              className="flex shrink-0 grow items-center border-b border-line px-1"
              style={{ width: addFieldWidth }}
            >
              <button
                type="button"
                disabled={editingDisabled || actionsDisabled}
                aria-label="Add field"
                title="Add field"
                onClick={onAddField}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium whitespace-nowrap text-muted hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40"
              >
                <Plus size={14} strokeWidth={1.9} aria-hidden />
                {addFieldWidth > 40 && "Add field"}
              </button>
            </div>
          ) : null}
        </div>
        {records.length > 0 || hasDraft ? (
          <div className="relative">
            {records.length > 0 ? (
              <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
                {virtualItems.map((item) => {
                  const row = rows[item.index];
                  if (!row) return null;
                  const rowRange = range?.rows.has(row.id) ? range : null;
                  const selectedColumn = at?.row === item.index ? at.column : undefined;
                  return (
                    <TableRow
                      key={row.id}
                      row={row}
                      rowIndex={item.index}
                      start={item.start}
                      rowOffset={rowOffset}
                      fields={fields}
                      widths={widths}
                      gutter={gutter}
                      addFieldWidth={addFieldWidth}
                      current={row.id === openRecordId}
                      selectedColumn={selectedColumn}
                      selectedCellId={selectedCellId}
                      describedBy={
                        selectedColumn !== undefined && (note || (!invalid && changeOverlay))
                          ? noteId
                          : undefined
                      }
                      rangeColumns={rowRange?.columns}
                      top={
                        !!rowRange && (!item.index || !rowRange.rows.has(rows[item.index - 1]!.id))
                      }
                      bottom={
                        !!rowRange &&
                        (!rows[item.index + 1] || !rowRange.rows.has(rows[item.index + 1]!.id))
                      }
                      arriving={arriving.current.has(row.id)}
                      onArrived={onArrived}
                      recordName={recordName}
                      onOpenRecord={onOpenRecord ? openRow : undefined}
                      onRecordMenu={onRecordMenu}
                      changeMarks={changeMarks}
                      click={click}
                      renderCell={renderCell}
                    />
                  );
                })}
              </div>
            ) : null}
            {hasDraft ? (
              <div
                ref={newRowElement}
                role="row"
                data-new-record=""
                aria-describedby={rowNote ? newRowNoteId : undefined}
                className="flex bg-bg"
                style={{ height: ROW_HEIGHT }}
              >
                {openColumn ? (
                  <div
                    role="gridcell"
                    className="sticky left-0 z-[5] flex shrink-0 items-center justify-center border-b border-line bg-bg"
                    style={{ width: gutter }}
                  >
                    {newRowLead}
                  </div>
                ) : null}
                {fields.map((field, index) => {
                  const isSelected = at?.row === newRowIndex && at.column === index;
                  const isPinned = index === 0;
                  return (
                    <div
                      key={field.name}
                      role="gridcell"
                      id={isSelected ? selectedCellId : undefined}
                      data-field={field.name}
                      data-active={isSelected || undefined}
                      aria-selected={isSelected || undefined}
                      aria-invalid={
                        (draftNote?.state === "invalid" && draftNote.field === field.name) ||
                        undefined
                      }
                      aria-describedby={isSelected && invalid ? noteId : undefined}
                      className={`dohc-grid-cell flex shrink-0 items-center overflow-hidden border-b border-r border-line px-2.5 text-ink ${isPinned ? "sticky z-[5] font-medium" : "relative"}`}
                      style={
                        isPinned
                          ? { width: columnWidth(index), left: gutter }
                          : { width: columnWidth(index) }
                      }
                      onClick={(event) => {
                        if (event.currentTarget.contains(event.target as Node))
                          clickCell(newRowIndex, index);
                      }}
                    >
                      {index === 0 && !openColumn ? newRowLead : null}
                      {/* A button and a host's cell belong to a record that exists. */}
                      {field.type === "button" || hostCells?.has(field.name) ? null : (
                        <NewRowValue
                          row={newRow}
                          field={field}
                          label={fieldLabel?.(field.name) ?? field.name}
                          edits={draftOpen && typesNew(field)}
                          personLabel={personLabel}
                          onOpenLink={onOpenLink}
                        />
                      )}
                    </div>
                  );
                })}
                {onAddField ? (
                  <div
                    aria-hidden
                    className="shrink-0 grow border-b border-line"
                    style={{ width: addFieldWidth }}
                  />
                ) : null}
              </div>
            ) : null}
            {hasDraft && rowNote ? (
              <div
                ref={newRowNote}
                id={newRowNoteId}
                role="note"
                data-new-record-status={rowNote.state}
                className="flex flex-wrap items-center gap-2 border-b border-line py-1 pr-2 text-[12px] font-normal text-danger"
                style={{ paddingLeft: gutter + 8 }}
              >
                <span aria-hidden className="flex shrink-0 items-center">
                  <CircleAlert {...MARK_ICON} />
                </span>
                <p className="m-0">{rowNote.reason}</p>
              </div>
            ) : null}
            {editing && editingNew && editingField && draft
              ? (() => {
                  const fieldset = (
                    <fieldset
                      // The table's editor, over a cell of the new row. It saves into the row, and the row saves the record.
                      key={`${draft.id}:${editing.field}`}
                      ref={editorRef}
                      data-cell-editor=""
                      data-grid-cell={editingPickerWidth === null ? "" : undefined}
                      disabled={editingDisabled}
                      onChangeCapture={() => {
                        typedInEditor.current = true;
                      }}
                      onBlurCapture={(event) => {
                        if (editingDisabled) event.stopPropagation();
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") event.stopPropagation();
                      }}
                      className={
                        editingPickerWidth === null
                          ? `${pinned ? "pointer-events-auto sticky" : "absolute"} z-10 m-0 min-w-0 border-0 bg-bg p-0 font-normal ring-2 ring-inset ring-accent`
                          : `dohc-popover dohc-pop-in ${pinned ? "pointer-events-auto sticky" : "absolute"} z-10 m-0 min-w-0 rounded-lg border border-line bg-bg p-0 font-normal`
                      }
                      style={
                        pinned
                          ? {
                              left: pinnedLeft,
                              marginLeft: pinnedLeft,
                              width: editorWidth,
                              minHeight: ROW_HEIGHT,
                            }
                          : {
                              top: editingRowIndex * ROW_HEIGHT,
                              left: editorLeft,
                              width: editorWidth,
                              minHeight: ROW_HEIGHT,
                            }
                      }
                    >
                      <CellEditor
                        field={editingField}
                        label={fieldLabel?.(editingField.name) ?? editingField.name}
                        typed={editing.typed}
                        acknowledgedWriteId={newRowEdits.current}
                        indexed={shownValue(
                          editingField.name,
                          undefined,
                          blank(newRow.value(editingField.name))
                            ? undefined
                            : { state: "pending", value: newRow.value(editingField.name)! },
                        )}
                        emit={(value) => {
                          newRow.set(editingField, value, typedInEditor.current);
                          return ++newRowEdits.current;
                        }}
                        close={closeEditor}
                        // Text still in the editor when the table closes is the row's. Text its field cannot take is kept as text,
                        // so the row is handed to the host whole and not saved as if it were complete.
                        abandon={(text, value) => {
                          if (cancelled.current) return;
                          if (value !== undefined) newRow.set(editingField, value);
                          else newRow.unparsed = { field: editingField.name, text };
                        }}
                        onOptionColorChange={
                          onOptionColorChange
                            ? (option, color) =>
                                onOptionColorChange(editingField.name, option, color)
                            : undefined
                        }
                        people={people}
                      />
                    </fieldset>
                  );
                  return pinned ? (
                    <div
                      className="pointer-events-none absolute inset-x-0 top-0"
                      style={{ paddingTop: editingRowIndex * ROW_HEIGHT }}
                    >
                      {fieldset}
                    </div>
                  ) : (
                    fieldset
                  );
                })()
              : null}
            {invalid && at && !changeOverlay?.explicit
              ? (() => {
                  const pinned = at.column === 0;
                  const noteEl = (
                    <div
                      id={noteId}
                      role="note"
                      data-cell-note="invalid"
                      className={`dohc-popover ${pinned ? "pointer-events-auto sticky w-max" : "absolute"} z-20 flex max-w-80 items-start gap-1 rounded-md border border-line bg-bg px-2 py-1 text-[12px] font-normal text-danger`}
                      style={cellOverlayStyle(at.row, at.column, columnWidth(at.column))}
                    >
                      <span aria-hidden className="flex h-lh shrink-0 items-center">
                        <CircleAlert {...MARK_ICON} />
                      </span>
                      {invalid.reason}
                    </div>
                  );
                  return anchorCellOverlay(at.row, at.column, noteEl);
                })()
              : null}
            {editing && editingRow && editingField && onCellChange
              ? (() => {
                  const fieldset = (
                    <fieldset
                      // One editor for every cell type, drawn in an overlay above
                      // the rows and anchored to the cell's top edge. Growing
                      // downward from there, a tall editor (a picker's option
                      // list) is never clipped by the fixed row height and never
                      // extends up under the column header, which would steal its
                      // clicks. Remounting on cell switch resets the editor's
                      // inputs to the next cell's value.
                      key={`${editing.recordId}:${editing.field}`}
                      ref={editorRef}
                      data-cell-editor=""
                      data-grid-cell={editingPickerWidth === null ? "" : undefined}
                      disabled={editingDisabled}
                      onBlurCapture={(event) => {
                        if (editingDisabled) event.stopPropagation();
                      }}
                      // One Escape closes one surface: the editor took this one, so it is not the host's.
                      onKeyDown={(event) => {
                        if (event.key === "Escape") event.stopPropagation();
                      }}
                      className={
                        editingPickerWidth === null
                          ? `${pinned ? "pointer-events-auto sticky" : "absolute"} z-10 m-0 min-w-0 border-0 bg-bg p-0 font-normal ring-2 ring-inset ring-accent`
                          : `dohc-popover dohc-pop-in ${pinned ? "pointer-events-auto sticky" : "absolute"} z-10 m-0 min-w-0 rounded-lg border border-line bg-bg p-0 font-normal`
                      }
                      style={
                        pinned
                          ? {
                              left: pinnedLeft,
                              marginLeft: pinnedLeft,
                              width: editorWidth,
                              minHeight: ROW_HEIGHT,
                            }
                          : {
                              top: editingRowIndex * ROW_HEIGHT,
                              left: editorLeft,
                              // A picker covers its cell, so a press on the cell is a press on the picker.
                              width: editorWidth,
                              minHeight: ROW_HEIGHT,
                            }
                      }
                    >
                      {editingHost ? (
                        editingHost.editor?.(editingRow, () => closeEditor())
                      ) : (
                        <CellEditor
                          field={editingField}
                          label={fieldLabel?.(editingField.name) ?? editingField.name}
                          typed={editing.typed}
                          acknowledgedWriteId={
                            acknowledgedWriteId?.(editingRow, editingField.name) ?? 0
                          }
                          subscribeToDiscardedWrites={subscribeToDiscardedWrites}
                          carried={
                            editingField.type === "multi-select"
                              ? carriedSelection(editing)
                              : undefined
                          }
                          fromRecord={showsRecordValue(
                            statuses.get(editing.recordId, editing.field),
                          )}
                          refused={
                            statuses.get(editing.recordId, editing.field)?.state === "refused"
                          }
                          undone={statuses.get(editing.recordId, editing.field)?.undone}
                          // The edit starts from what was typed, so a refused value is not typed twice.
                          indexed={editStart(
                            editingField,
                            editingValue,
                            statuses.get(editing.recordId, editing.field),
                            carriedSelection(editing),
                            acknowledgedWriteId?.(editingRow, editingField.name) ?? 0,
                          )}
                          emit={(value, previousValues) =>
                            onCellChange({
                              recordId: editingRow.id,
                              recordPath: editingRow.path,
                              field: editingField.name,
                              value,
                              ...(previousValues === undefined
                                ? openedOn.changed()
                                : { previousValues }),
                            })
                          }
                          close={closeEditor}
                          abandon={
                            onDraftAbandoned
                              ? (text, value) => {
                                  if (!cancelled.current)
                                    onDraftAbandoned({
                                      recordId: editing.recordId,
                                      field: editing.field,
                                      text,
                                      ...(value === undefined ? {} : { value }),
                                      ...(editingPickerWidth !== null && { picker: true }),
                                      openedOn: openedOn.opened(),
                                    });
                                }
                              : undefined
                          }
                          onCreateOption={
                            onCreateOption
                              ? (option, value, previousValues) =>
                                  onCreateOption({
                                    recordId: editingRow.id,
                                    recordPath: editingRow.path,
                                    field: editingField.name,
                                    option,
                                    value,
                                    ...(previousValues === undefined ? {} : { previousValues }),
                                  })
                              : undefined
                          }
                          onOptionColorChange={
                            onOptionColorChange
                              ? (option, color) =>
                                  onOptionColorChange(editingField.name, option, color)
                              : undefined
                          }
                          people={people}
                          relationExecutor={relationExecutor}
                        />
                      )}
                    </fieldset>
                  );
                  return pinned ? (
                    <div
                      className="pointer-events-none absolute inset-x-0 top-0"
                      style={{ paddingTop: editingRowIndex * ROW_HEIGHT }}
                    >
                      {fieldset}
                    </div>
                  ) : (
                    fieldset
                  );
                })()
              : null}
            {note && at && !changeOverlay?.explicit
              ? anchorCellOverlay(
                  at.row,
                  at.column,
                  <div
                    ref={noteRef}
                    id={noteId}
                    role="note"
                    data-cell-note={note.state}
                    className={`dohc-popover ${at.column === 0 ? "pointer-events-auto sticky w-max" : "absolute"} z-20 flex max-w-80 flex-col items-start gap-1 rounded-md border border-line bg-bg px-2 py-1 text-[12px] font-normal`}
                    style={cellOverlayStyle(at.row, at.column, columnWidth(at.column))}
                    onKeyDown={(event) => onNoteKeyDown(event)}
                  >
                    <p
                      className={`m-0 ${note.state === "waiting" || note.state === "held" ? "text-muted" : note.state === "unconfirmed" ? "text-warning" : "text-danger"}`}
                    >
                      {note.reason}
                    </p>
                    <div className="flex gap-1 empty:hidden">
                      {note.state === "refused" && note.conflict && noteCell ? (
                        <button
                          type="button"
                          tabIndex={-1}
                          className="h-6 rounded-md border border-line px-2 text-[12px] text-ink transition-colors hover:bg-hover"
                          onClick={() => {
                            leaveNote();
                            const { field } = noteCell;
                            onCellChange?.({
                              ...noteCell,
                              value: note.value,
                              openedOn: seenValue(field, valueFor(noteRow!, field), note),
                            });
                          }}
                        >
                          {USE_MINE}
                        </button>
                      ) : null}
                      {note.state !== "waiting" ? (
                        <button
                          type="button"
                          // Tab on the selected cell reaches it.
                          tabIndex={-1}
                          className="h-6 rounded-md border border-line px-2 text-[12px] text-ink transition-colors duration-75 hover:bg-hover"
                          onClick={() => {
                            // The words go once the action runs, so the grid takes the keys back first.
                            leaveNote();
                            if (note.state === "unconfirmed") note.retry();
                            else note.dismiss();
                          }}
                        >
                          {note.state === "unconfirmed" ? "Try again" : "Dismiss"}
                        </button>
                      ) : null}
                      {note.state === "unconfirmed" && note.discard ? (
                        <button
                          type="button"
                          tabIndex={-1}
                          title={DISCARD_HINT}
                          className="h-6 rounded-md border border-line px-2 text-[12px] text-ink transition-colors duration-75 hover:bg-hover"
                          onClick={() => {
                            leaveNote();
                            note.discard?.();
                          }}
                        >
                          Discard
                        </button>
                      ) : null}
                    </div>
                  </div>,
                )
              : null}
            {changeOverlay
              ? (() => {
                  const { row, column, mark } = changeOverlay;
                  const ActorIcon =
                    mark.actorKind === "agent" ? Bot : mark.actorKind === "automation" ? Zap : User;
                  const actorTone = mark.actorKind === "agent" ? "text-agent" : "text-warning";
                  const minWidth =
                    column === 0
                      ? Math.min(columnWidth(0), 260)
                      : Math.min(Math.max(columnWidth(column), 200), 320);
                  return anchorCellOverlay(
                    row,
                    column,
                    <div
                      ref={noteRef}
                      id={noteId}
                      role="note"
                      data-testid="table-change-mark-popover"
                      data-cell-note="change"
                      className={`dohc-popover dohc-pop-in ${column === 0 ? "pointer-events-auto sticky w-max" : "absolute"} z-20 flex max-w-80 flex-col items-start gap-1.5 rounded-lg border border-line bg-panel px-2.5 py-2 text-[12px] font-normal text-ink`}
                      style={cellOverlayStyle(row, column, minWidth)}
                      onKeyDown={(event) => onNoteKeyDown(event, true)}
                    >
                      <div className="flex w-full items-center gap-1.5">
                        <ActorIcon
                          size={12}
                          strokeWidth={1.9}
                          aria-hidden="true"
                          className={`shrink-0 ${actorTone}`}
                        />
                        <span className="min-w-0 truncate font-medium text-ink">{mark.author}</span>
                        {mark.timeLabel ? (
                          <span className="shrink-0 tabular-nums text-subtle">
                            · {mark.timeLabel}
                          </span>
                        ) : null}
                      </div>
                      {mark.beforeText !== undefined || mark.afterText !== undefined ? (
                        <div className="flex w-full flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[12px]">
                          {mark.beforeText !== undefined ? (
                            <del className="max-w-full truncate rounded-xs bg-danger/8 px-1 text-muted">
                              {mark.beforeText || "empty"}
                            </del>
                          ) : null}
                          {mark.beforeText !== undefined && mark.afterText !== undefined ? (
                            <span aria-hidden="true" className="text-subtle">
                              →
                            </span>
                          ) : null}
                          {mark.afterText !== undefined ? (
                            <ins className="max-w-full truncate rounded-xs bg-success/8 px-1 text-ink no-underline">
                              {mark.afterText || "empty"}
                            </ins>
                          ) : null}
                        </div>
                      ) : mark.summary ? (
                        <p className="m-0 text-[12px] text-muted">{mark.summary}</p>
                      ) : null}
                      <div className="flex w-full items-center justify-between gap-2 pt-0.5 empty:hidden">
                        {mark.onDismiss ? (
                          <button
                            type="button"
                            tabIndex={-1}
                            data-testid="table-change-mark-dismiss"
                            className="h-6 cursor-pointer rounded-md px-1.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
                            onClick={() => {
                              setInspectedChange(null);
                              leaveNote();
                              mark.onDismiss?.();
                            }}
                          >
                            Dismiss
                          </button>
                        ) : (
                          <span />
                        )}
                        {mark.onInspect ? (
                          <button
                            type="button"
                            tabIndex={-1}
                            data-testid="table-change-mark-inspect"
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-line bg-bg px-2 text-[12px] text-ink transition-colors hover:bg-hover"
                            onClick={() => {
                              setInspectedChange(null);
                              mark.onInspect?.();
                            }}
                          >
                            <History size={12} strokeWidth={1.9} aria-hidden="true" />
                            {mark.actionLabel ?? "View history"}
                          </button>
                        ) : null}
                      </div>
                    </div>,
                  );
                })()
              : null}
          </div>
        ) : null}
        {onAddRecord && !hasDraft ? (
          <div className="flex h-9 items-center border-b border-line/75">
            <button
              type="button"
              data-starts-new-record=""
              className="sticky left-0 inline-flex h-8 items-center gap-2 rounded-md pr-3 text-[12px] font-medium text-muted hover:bg-hover hover:text-ink disabled:opacity-50"
              disabled={editingDisabled || actionsDisabled}
              onClick={(event) => onAddRecord(event.currentTarget)}
            >
              <span className="grid place-items-center" style={{ width: gutter || 28 }}>
                <Plus size={15} aria-hidden />
              </span>
              Add record
            </button>
          </div>
        ) : null}
      </div>
      {records.length === 0 && !hasDraft ? (
        <div
          className="sticky left-0 py-6 pr-2 text-[13px] text-muted"
          style={{ paddingLeft: gutter + 10 }}
        >
          {emptyText ??
            (onPasteRows && !actionsDisabled && !editingDisabled
              ? "Paste rows from a spreadsheet here to review them before adding records."
              : "No records in this Collection yet.")}
        </div>
      ) : null}
    </div>
  );
  return (
    <>
      {grid}
      {pasteProblem ? (
        <div
          role="alert"
          className="flex h-8 items-center gap-2 border-t border-line bg-panel px-3 text-[12px] text-warning"
        >
          <CircleAlert size={14} aria-hidden className="shrink-0" />
          <span className="truncate" title={pasteProblem}>
            {pasteProblem}
          </span>
          <button
            type="button"
            className="ml-auto shrink-0 rounded p-1 hover:bg-hover"
            aria-label="Dismiss"
            onClick={() => {
              setPasteProblem(null);
              leaveNote();
            }}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      ) : range ? (
        <RangeSummary range={range} read={visibleValue} statuses={statuses} />
      ) : null}
      {clippedAt !== null ? (
        <div
          aria-hidden="true"
          data-table-fade=""
          className="pointer-events-none absolute top-0 z-30 w-2.5 bg-linear-to-l from-ink/10 to-transparent"
          style={{ right: clippedAt, bottom: clippedAt }}
        />
      ) : null}
    </>
  );
}
