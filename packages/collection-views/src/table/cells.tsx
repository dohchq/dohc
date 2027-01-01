import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { TextValueLink } from "../textLink";
import { CircleAlert, Link2, Pencil } from "lucide-react";
import { isRecordId } from "@dohc/workspace-contracts";
import type {
  CollectionIndexedValue,
  CollectionValue,
  FieldDefinition,
  FieldValueReasonCode,
  OptionColor,
  RelationFieldDefinition,
} from "@dohc/workspace-contracts";
import {
  parseTypedNumber,
  typedNumberRefusal,
  typedNumberText,
} from "@dohc/workspace-contracts/typed-number";
import type { CollectionQueryExecutor } from "../store";
import type { CarriedSelection } from "../useAcknowledgedSelection";
import { refuse } from "../motion";
import { noteTick, useTickLanding } from "../useTickLanding";
import { RelationPicker } from "../relation/RelationPicker";
import { groupedNumber, OptionPill, optionColor, PersonChip, shortDate } from "../values";
import {
  composing,
  DatePicker,
  OptionPicker,
  PeoplePicker,
  TagsPicker,
  type CellClose,
  type CellMove,
  type TablePerson,
} from "./pickers";
import type { TableCellStatus } from "./TableView";

export interface RelationChipTarget {
  field: RelationFieldDefinition;
  collectionPath: string;
  recordId: string;
  label: string;
  missing: boolean;
}

export type RelationChipWrapper = (
  target: RelationChipTarget,
  renderChip: (aria: { "aria-describedby"?: string }) => ReactNode,
) => ReactNode;

export interface FieldCellProps {
  field: FieldDefinition;
  /** The field's name as people read it. Absent, the key is the name. */
  label?: string;
  /** The record's indexed value for this field; undefined when unset. */
  indexed: CollectionIndexedValue | undefined;
  /** Maps a person field's user id to a display name. Falls back to the id. */
  personLabel?: (userId: string) => string | null;
  /**
   * Receives a checkbox toggle, the one edit a cell commits without an
   * editor. The host applies it through its own write path; this package
   * never writes. Absent means the checkbox is disabled.
   */
  onChange?: (value: CollectionValue) => void;
  /** With `status`, a checkbox ticked here lands once its save is confirmed. */
  recordId?: string;
  status?: TableCellStatus;
  /**
   * Draws the value as a button, so assistive technology hears that the
   * cell opens. Clicking an already selected cell opens its editor.
   * The table renders one CellEditor in an overlay above the rows, so a tall
   * editor is never clipped by the fixed row height.
   */
  editable?: boolean;
  /**
   * Opens a url value. With it, a filled url cell shows its text as a link:
   * a click on the text opens it, and a click beside it still edits.
   */
  onOpenLink?: (url: string) => void;
  /**
   * Opens a related record from its chip. With it, a filled relation cell
   * opens the target on chip click while empty cell space or the edit button
   * opens the relation picker.
   */
  onOpenRelation?: (target: RelationChipTarget) => void;
  /** Wraps each interactive relation chip, e.g. to attach a contextual peek. */
  wrapRelationChip?: RelationChipWrapper;
  /**
   * The cell's own control is a Tab stop, as in a record's properties, and
   * the control that edits it is the open target of the row that holds it.
   * In the table the grid is the one stop, and its keys reach every cell.
   */
  tabStop?: boolean;
  /**
   * Every kind of value starts at the left, as in a record's properties,
   * where each sits beside its field's name. In the table a number ends at
   * its column's right edge.
   */
  alignStart?: boolean;
  /** What an empty value says, as in a record's properties. Absent, it shows nothing. */
  emptyText?: string;
  /** Wrap multi-select pills, relation chips, and long text instead of truncating to one line. */
  wrap?: boolean;
}

/** Plain text for a raw collection value: board group labels, fallbacks. */
export function asText(value: CollectionValue): string {
  if (value === null) return "";
  if (Array.isArray(value)) return value.map(asText).join(", ");
  if (typeof value === "object") {
    return JSON.stringify(value, (_key, raw: unknown) =>
      typeof raw === "bigint" ? String(raw) : raw,
    );
  }
  return String(value);
}

export function asTextArray(value: CollectionValue): string[] {
  if (value === null) return [];
  return Array.isArray(value) ? value.map(asText) : [asText(value)];
}

/**
 * The text a cell shows for a field value: person ids mapped through
 * `personLabel`, relations through their resolved labels. Board card titles
 * and calendar event titles reuse it so every view names a value the same
 * way.
 */
export function fieldDisplayText(
  field: FieldDefinition,
  indexed: CollectionIndexedValue | undefined,
  personLabel?: (userId: string) => string | null,
): string {
  const value = indexed?.value ?? null;
  if (value === null) return "";
  switch (field.type) {
    // A button stores no value, so a value under its name is never shown.
    case "button":
      return "";
    case "person": {
      const id = asText(value);
      return personLabel?.(id) ?? id;
    }
    case "multi-select":
      return asTextArray(value).join(", ");
    case "relation": {
      const resolved = indexed?.resolvedRelations ?? [];
      if (resolved.length > 0) {
        return resolved.map((relation) => relation.label).join(", ");
      }
      return asTextArray(value).join(", ");
    }
    default:
      return asText(value);
  }
}

// A flagged value stays editable and shows its raw text with a warning on hover.
// Record requires a message for every validation reason.
const FLAGGED_REASON_TITLES: Record<FieldValueReasonCode, string> = {
  "expected-text": "This value is not text. Edit the value to replace it.",
  "expected-number": "This value is not a number. Edit the value to replace it.",
  "number-not-finite": "This number is not finite. Edit the value to replace it.",
  "unsupported-tag": "This value uses a YAML tag dohc cannot index. Replace the value.",
  "value-depth-exceeded": "This value nests too deeply to index. Replace the value.",
  "expected-boolean": "This value is not true or false. Toggle the checkbox to replace it.",
  "expected-sequence": "This value is not a list. Edit the value to replace it.",
  "invalid-date": "This value is not a date. Edit the value to pick a date.",
  "unknown-option":
    "This field's options do not include this value. Edit the value to pick or add an option.",
  "duplicate-value": "This list repeats a value. Edit the value to remove the duplicate.",
  "empty-person-id": "This person ID is empty. Edit the value to enter a person ID.",
  "invalid-record-id": "This value is not a record ID. Edit the value to pick a record.",
  "invalid-url": "This value is not a URL. Edit the value to replace it.",
  "expected-empty": "A button field stores no value. Remove this value from the record's file.",
};

function wrapFlagged(reason: FieldValueReasonCode | null, children: ReactNode): ReactNode {
  if (reason === null) return children;
  return (
    <span title={FLAGGED_REASON_TITLES[reason]} className="flex w-full text-warning">
      {children}
    </span>
  );
}

interface CellInputProps {
  defaultValue: string;
  /** The value `raw` saves as. Undefined keeps the editor open and shows `invalid`. */
  parse: (raw: string) => CollectionValue | undefined;
  /** What is wrong with a value `parse` refuses, and what to do. */
  invalid?: string | ((raw: string) => string);
  /** The edit began with a typed character, so the caret follows it. */
  caretAtEnd?: boolean;
  /** The text is the record's saved value. Closed untouched, the edit saves nothing. */
  fromRecord?: boolean;
  emit: (value: CollectionValue) => void;
  close: CellClose;
  /** Receives what was typed when the input leaves the page with it neither saved nor cancelled, and the value `parse` gives it. */
  abandon?: (text: string, value: CollectionValue | undefined) => void;
}

function CellInput({
  defaultValue,
  parse,
  invalid,
  caretAtEnd = false,
  emit,
  close,
  abandon,
  fromRecord,
}: CellInputProps) {
  // Whether the edit started from the record's value, as the editor opened.
  const [clean] = useState(fromRecord);
  // What `invalid` says about the text refused, or null.
  const [refused, setRefused] = useState<string | null>(null);
  const errorId = useId();
  // Enter and Tab close the editor, which can blur the input. One edit saves once.
  const done = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  // A character that opened the edit was typed too.
  const typedInto = useRef(caretAtEnd);
  const abandoned = useRef({ abandon, parse });
  abandoned.current = { abandon, parse };
  useEffect(() => {
    const node = input.current;
    // The input is off the page only once its cell or its table is gone.
    return () => {
      const { abandon, parse } = abandoned.current;
      if (node && !node.isConnected && typedInto.current && !done.current)
        abandon?.(node.value, parse(node.value));
    };
  }, []);
  const save = (raw: string, move?: CellMove) => {
    if (done.current) return;
    // The record's own text, left as it was, saves nothing, so a value read since stays.
    if (clean && !typedInto.current) {
      done.current = true;
      return close(move);
    }
    const value = parse(raw);
    if (value === undefined) {
      refuse(input.current);
      return setRefused((typeof invalid === "function" ? invalid(raw) : invalid) ?? "");
    }
    done.current = true;
    emit(value);
    close(move);
  };
  return (
    <>
      <input
        ref={input}
        autoFocus
        type="text"
        defaultValue={defaultValue}
        onChange={() => {
          typedInto.current = true;
        }}
        aria-invalid={refused !== null || undefined}
        aria-describedby={refused !== null ? errorId : undefined}
        // The table keeps this editor open while it holds a value it cannot save.
        data-unsaved={refused !== null || undefined}
        className="h-8 w-full border-0 bg-transparent px-2 text-[13px] text-ink outline-none"
        onFocus={
          caretAtEnd
            ? (event) => {
                const end = event.currentTarget.value.length;
                event.currentTarget.setSelectionRange(end, end);
              }
            : undefined
        }
        onKeyDown={(event) => {
          if (composing(event)) return;
          // Enter is spent here: focus moves on as it saves, and the control it lands on must not take the same press.
          if (event.key === "Enter") {
            event.preventDefault();
            save(event.currentTarget.value, "down");
          }
          // Ctrl+Tab and the like switch the app's tabs.
          else if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            save(event.currentTarget.value, event.shiftKey ? "previous" : "next");
          } else if (event.key === "Escape") {
            done.current = true;
            close();
          }
        }}
        onBlur={(event) => save(event.currentTarget.value)}
      />
      {refused !== null ? (
        <p
          id={errorId}
          role="alert"
          className="m-0 flex items-start gap-1 border-t border-line px-2 py-1 text-[12px] text-danger"
        >
          <span aria-hidden className="flex h-lh shrink-0 items-center">
            <CircleAlert size={12} />
          </span>
          {refused}
        </p>
      ) : null}
    </>
  );
}

export interface CellEditorProps {
  field: FieldDefinition;
  /** The field's name as people read it. Absent, the key is the name. */
  label?: string;
  indexed: CollectionIndexedValue | undefined;
  /**
   * The character that started the edit. It replaces a text, number, url,
   * or typed person value, and starts the search in a picker.
   */
  typed?: string;
  /**
   * The edit starts from the record's value, saved or on its way. Closed with its text untouched, it saves nothing, so
   * a newer value read while it was open stays.
   */
  fromRecord?: boolean;
  /** The edit starts from a value the host did not save, so a picker saves it again unchanged. */
  refused?: boolean;
  /** The edit starts from a value that is about to be undone, so the same choice made again is saved. */
  undone?: boolean;
  /** Highest saved edit id reflected in this indexed value; 0 before any edit. */
  acknowledgedWriteId: number;
  subscribeToDiscardedWrites?: (listener: (writeId: number) => void) => () => void;
  /** A multi-select cell's saved picks that the index does not show yet. */
  carried?: CarriedSelection;
  /**
   * Receives the edited value. The host applies it through its own write
   * path and returns a monotonically increasing edit id; this package never writes.
   */
  emit: (value: CollectionValue, previousValues?: readonly CollectionValue[]) => number;
  close: CellClose;
  /** Receives the text of a typed edit that goes with its cell, neither saved nor cancelled, and the value it saves as, where the field can take it. */
  abandon?: (text: string, value: CollectionValue | undefined) => void;
  /**
   * Select and multi-select editors offer to add a typed value the field's
   * options do not have yet. The host must add `option` to the schema first
   * and only then write `nextValue` to the cell; this package never writes.
   * Absent means editors only pick existing options. One edit adds one
   * option and returns its edit id so a second edit starts from this one.
   */
  onCreateOption?: (
    option: string,
    nextValue: CollectionValue,
    previousValues?: readonly CollectionValue[],
  ) => number;
  /** Changes the color of one of the field's options. Absent, the options offer no colors. */
  onOptionColorChange?: (option: string, color: OptionColor) => void;
  /** The people a person field can name. Absent, a person edit is a typed id. */
  people?: readonly TablePerson[];
  /**
   * Runs the relation picker's queries against a relation field's related
   * collection. The table never opens a relation editor without one.
   */
  relationExecutor?: CollectionQueryExecutor;
}

export function CellEditor({
  field,
  label = field.name,
  indexed,
  typed,
  fromRecord,
  refused,
  undone,
  acknowledgedWriteId,
  subscribeToDiscardedWrites,
  carried,
  emit,
  close,
  abandon,
  onCreateOption,
  onOptionColorChange,
  people,
  relationExecutor,
}: CellEditorProps) {
  const value = indexed?.value ?? null;
  // The people list can arrive mid-edit. An edit keeps the editor it opened
  // with, so a typed id is not lost to the picker.
  const [listed] = useState(people);
  const textInput = {
    defaultValue: typed ?? asText(value),
    caretAtEnd: typed !== undefined,
    fromRecord,
    emit,
    close,
    abandon,
  };
  const picker = { label, typed, emit, close, retry: refused || undone };
  switch (field.type) {
    case "number":
      return (
        <CellInput
          {...textInput}
          defaultValue={
            typed ?? (typeof value === "number" ? typedNumberText(value) : asText(value))
          }
          parse={(raw) => (raw.trim() === "" ? null : (parseTypedNumber(raw) ?? undefined))}
          invalid={(raw) => typedNumberRefusal(raw)}
        />
      );
    case "date":
      return (
        <DatePicker
          label={label}
          current={value === null ? null : asText(value)}
          refused={refused}
          undone={undone}
          emit={emit}
          close={close}
          abandon={abandon}
        />
      );
    case "select":
      return (
        <OptionPicker
          {...picker}
          field={field}
          current={value === null ? null : asText(value)}
          onCreateOption={onCreateOption}
          onColor={onOptionColorChange}
        />
      );
    case "multi-select":
      return (
        <TagsPicker
          {...picker}
          field={field}
          value={value}
          ids={asTextArray(value)}
          acknowledgedWriteId={acknowledgedWriteId}
          subscribeToDiscardedWrites={subscribeToDiscardedWrites}
          carried={carried}
          refused={refused}
          abandon={abandon}
          onCreateOption={onCreateOption}
          onColor={onOptionColorChange}
        />
      );
    case "relation": {
      // Guarded by the caller: editing only starts with an executor.
      if (!relationExecutor) return null;
      return (
        <RelationPicker
          field={field}
          value={value}
          acknowledgedWriteId={acknowledgedWriteId}
          subscribeToDiscardedWrites={subscribeToDiscardedWrites}
          executor={relationExecutor}
          emit={emit}
          close={close}
        />
      );
    }
    // A person value is a user id. A host that lists people gets a picker.
    // Without the list, edits work on the raw id; the trim keeps a
    // whitespace-only entry from indexing as a flagged empty id.
    case "person":
      return listed ? (
        <PeoplePicker {...picker} people={listed} current={value === null ? null : asText(value)} />
      ) : (
        <CellInput {...textInput} parse={(raw) => raw.trim() || null} />
      );
    default:
      return <CellInput {...textInput} parse={(raw) => raw || null} />;
  }
}

function relationItems(
  field: RelationFieldDefinition,
  value: CollectionValue,
  indexed: CollectionIndexedValue | undefined,
): RelationChipTarget[] {
  const ids = asTextArray(value).filter((entry) => entry !== "");
  const resolvedById = new Map(
    (indexed?.resolvedRelations ?? []).map((relation) => [relation.recordId, relation.label]),
  );
  return ids.map((recordId) => {
    const resolved = resolvedById.get(recordId);
    const missing = resolved !== undefined && resolved === recordId && isRecordId(recordId);
    const label = missing ? "Unavailable" : (resolved ?? recordId);
    return { field, collectionPath: field.collection, recordId, label, missing };
  });
}

function EditCellButton({
  label,
  tabIndex,
  targetClass,
  hoverClass,
}: {
  label: string;
  tabIndex: number | undefined;
  targetClass: string;
  hoverClass: string;
}) {
  return (
    <button
      type="button"
      tabIndex={tabIndex}
      data-edit-cell=""
      aria-label={`Edit ${label}`}
      title={`Edit ${label}`}
      className={`ml-auto grid size-5 shrink-0 place-items-center rounded text-subtle opacity-0 transition-opacity duration-75 hover:bg-hover hover:text-ink focus-visible:opacity-100 ${hoverClass} group-hover:opacity-100${targetClass}`}
    >
      <Pencil size={12} strokeWidth={1.9} aria-hidden />
    </button>
  );
}

const RELATION_CHIP_CLASS =
  "inline-flex h-5 max-w-full min-w-0 shrink-0 items-center gap-1 rounded border bg-panel-2 px-1.5 text-[12px]";
const relationTone = (missing: boolean) =>
  missing ? "border-dashed border-subtle/50 text-muted" : "border-line text-ink";

function Checkbox({
  recordId,
  status,
  onToggle,
  ...input
}: Pick<ComponentProps<"input">, "aria-label" | "tabIndex" | "checked"> & {
  recordId: string | undefined;
  status: TableCellStatus | undefined;
  onToggle: ((checked: boolean) => void) | undefined;
}) {
  const box = useTickLanding<HTMLInputElement>(recordId, status);
  return (
    <input
      {...input}
      ref={box}
      type="checkbox"
      disabled={onToggle === undefined}
      onPointerDown={(event) => {
        // The copy of a value that was not saved is not the value itself.
        if (onToggle || event.button !== 0 || event.currentTarget.closest("[data-cell-unsaved]"))
          return;
        refuse(event.currentTarget);
      }}
      onChange={() => {
        noteTick(box.current, !input.checked);
        onToggle?.(!input.checked);
      }}
      className="size-3.5 cursor-pointer accent-accent disabled:cursor-default"
    />
  );
}

export function FieldCell({
  field,
  label = field.name,
  indexed,
  personLabel,
  onChange,
  recordId,
  status,
  editable = false,
  onOpenLink,
  onOpenRelation,
  wrapRelationChip,
  tabStop = false,
  alignStart = false,
  emptyText,
  wrap = false,
}: FieldCellProps) {
  const renderLink = useContext(TextValueLink);
  // In the table the grid is the Tab stop, and its keys act on the selected cell.
  const stop = tabStop ? undefined : -1;
  // A Tab stop that edits stretches over its row, which shows its focus.
  const target = tabStop ? " dohc-row-open-target" : "";
  const reason =
    indexed !== undefined && indexed.validation.status === "flagged"
      ? indexed.validation.reason.code
      : null;
  const value = indexed?.value ?? null;

  // A button field stores no value, so its cell shows the field's name.
  if (field.type === "button") {
    return wrapFlagged(reason, <span className="truncate text-[13px] text-muted">{label}</span>);
  }

  if (field.type === "checkbox") {
    const checked = value === true;
    return wrapFlagged(
      reason,
      <Checkbox
        aria-label={label}
        tabIndex={stop}
        checked={checked}
        recordId={recordId}
        status={status}
        onToggle={onChange}
      />,
    );
  }

  if (field.type === "text" && reason === null && typeof value === "string") {
    const link = renderLink?.(value, tabStop ? "record" : "grid");
    if (link)
      return (
        <span className="group/url flex w-full min-w-0 items-center gap-1 text-[13px]">
          <span data-row-above={tabStop ? "" : undefined} className="inline-flex min-w-0">
            {link}
          </span>
          {editable && (
            <EditCellButton
              label={label}
              tabIndex={stop}
              targetClass={target}
              hoverClass="group-hover/url:opacity-100"
            />
          )}
        </span>
      );
  }

  // A valid url opens from its text. The rest of the cell still edits it.
  if (
    field.type === "url" &&
    reason === null &&
    typeof value === "string" &&
    value !== "" &&
    onOpenLink
  ) {
    return (
      <span className="group/url flex w-full min-w-0 items-center gap-1 text-[13px]">
        <span
          role="link"
          tabIndex={tabStop ? 0 : -1}
          // The link stays above the stretched edit control beside it.
          data-row-above={tabStop ? "" : undefined}
          onKeyDown={(event) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            onOpenLink(value);
          }}
          className={`cursor-pointer rounded underline decoration-line underline-offset-[3px] transition-colors duration-75 hover:decoration-ink ${wrap ? "break-all" : "truncate"}`}
          onClick={(event) => {
            // The click opens the link. It neither selects nor edits the cell.
            event.stopPropagation();
            onOpenLink(value);
          }}
        >
          {value}
        </span>
        {editable ? (
          <EditCellButton
            label={label}
            tabIndex={stop}
            targetClass={target}
            hoverClass="group-hover/url:opacity-100"
          />
        ) : null}
      </span>
    );
  }

  if (field.type === "relation" && reason === null && onOpenRelation) {
    const items = relationItems(field, value, indexed);
    if (items.length > 0) {
      return (
        <span className="group/relation flex w-full min-w-0 items-center gap-1 text-[13px]">
          <span
            className={`flex min-w-0 items-center gap-1 ${wrap ? "flex-wrap py-1" : "overflow-hidden"}`}
          >
            {items.map((item, index) => {
              const renderChip = (aria: { "aria-describedby"?: string }) => (
                <span
                  role="link"
                  tabIndex={tabStop ? 0 : -1}
                  aria-describedby={aria["aria-describedby"]}
                  onKeyDown={(event) => {
                    if (event.ctrlKey || event.metaKey || event.altKey) return;
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    onOpenRelation(item);
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenRelation(item);
                  }}
                  className={`${RELATION_CHIP_CLASS} cursor-pointer transition-colors duration-75 hover:bg-hover ${relationTone(item.missing)}`}
                >
                  <Link2 size={12} strokeWidth={1.9} aria-hidden className="shrink-0 text-subtle" />
                  <span className="truncate">{item.label}</span>
                </span>
              );
              return (
                <span
                  key={`${item.recordId}:${index}`}
                  data-row-above={tabStop ? "" : undefined}
                  className="inline-flex max-w-full min-w-0 shrink-0"
                >
                  {wrapRelationChip ? wrapRelationChip(item, renderChip) : renderChip({})}
                </span>
              );
            })}
          </span>
          {editable ? (
            <EditCellButton
              label={label}
              tabIndex={stop}
              targetClass={target}
              hoverClass="group-hover/relation:opacity-100"
            />
          ) : null}
        </span>
      );
    }
  }

  const empty = value === null || value === "" || (Array.isArray(value) && value.length === 0);
  const shown =
    reason !== null ? (
      <span className="truncate text-[13px]">{fieldDisplayText(field, indexed, personLabel)}</span>
    ) : empty && emptyText !== undefined ? (
      <span className="truncate text-[13px] text-subtle">{emptyText}</span>
    ) : (
      <FieldValue
        field={field}
        indexed={indexed}
        personLabel={personLabel}
        alignStart={alignStart}
        wrap={wrap}
      />
    );
  if (!editable) return wrapFlagged(reason, shown);
  return wrapFlagged(
    reason,
    <button
      type="button"
      tabIndex={stop}
      data-cell-value=""
      // min-h keeps an empty cell's button a target: with no text its
      // content box collapses to zero height.
      className={`flex min-h-5 w-full min-w-0 items-center text-left text-[13px]${target}`}
    >
      {shown}
    </button>,
  );
}

/**
 * A valid value as every view shows it: options as colored pills, people
 * with their initial, dates as "Nov 8". Empty shows nothing.
 */
export function FieldValue({
  field,
  indexed,
  personLabel,
  alignStart = false,
  wrap = false,
}: {
  field: FieldDefinition;
  indexed: CollectionIndexedValue | undefined;
  personLabel?: (userId: string) => string | null;
  /** A number starts at the left, as every other value does. Absent, it ends at the right, as in a table's column. */
  alignStart?: boolean;
  /** Wrap pills, relation chips, and long text onto multiple lines. */
  wrap?: boolean;
}) {
  const value = indexed?.value ?? null;
  if (value === null) return null;
  switch (field.type) {
    case "select": {
      const option = asText(value);
      return <OptionPill label={option} color={optionColor(field, option)} dot />;
    }
    case "multi-select":
      return (
        <span
          className={`flex min-w-0 items-center gap-1 ${wrap ? "flex-wrap py-1" : "overflow-hidden"}`}
        >
          {asTextArray(value).map((option) => (
            <OptionPill key={option} label={option} color={optionColor(field, option)} />
          ))}
        </span>
      );
    case "person": {
      const id = asText(value);
      return <PersonChip id={id} label={personLabel?.(id) ?? id} />;
    }
    case "date": {
      const date = asText(value);
      return <span className="truncate text-[13px]">{shortDate(date)}</span>;
    }
    case "number":
      return (
        <span className={`${alignStart ? "" : "ml-auto "}truncate text-[13px] tabular-nums`}>
          {groupedNumber(value)}
        </span>
      );
    case "relation": {
      const items = relationItems(field, value, indexed);
      return (
        <span
          className={`flex min-w-0 items-center gap-1 ${wrap ? "flex-wrap py-1" : "overflow-hidden"}`}
        >
          {items.map((item, index) => (
            <span
              key={`${item.recordId}:${index}`}
              className={`${RELATION_CHIP_CLASS} ${relationTone(item.missing)}`}
            >
              <Link2 size={12} strokeWidth={1.9} aria-hidden className="shrink-0 text-subtle" />
              <span className="truncate">{item.label}</span>
            </span>
          ))}
        </span>
      );
    }
    case "url":
      return (
        <span
          className={`text-[13px] underline decoration-line underline-offset-[3px] ${wrap ? "break-all" : "truncate"}`}
        >
          {fieldDisplayText(field, indexed, personLabel)}
        </span>
      );
    default:
      return (
        <span
          className={`text-[13px] ${wrap ? "whitespace-pre-wrap break-words py-1" : "truncate"}`}
        >
          {fieldDisplayText(field, indexed, personLabel)}
        </span>
      );
  }
}
