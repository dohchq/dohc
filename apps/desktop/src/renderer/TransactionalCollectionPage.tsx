import { useSeenWidget } from "./canvas/seen";
import { CanvasRecord, type CanvasRecordTarget } from "./canvas/CanvasRecord";
import type { DateChoice } from "./collections/calendarDateChoice";
import { useFieldRemovalBlocker } from "./fieldRemoval";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { useInWidget, WidgetList } from "./canvas/WidgetSettings";
import type { OfflineCollectionWritesRead } from "../ipc/offlineCollectionWritesContract";
import { keepTyped } from "./accountNotices";
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { PreloadableFallback, preloadableLazy } from "./preloadableLazy";
import { onEditHistory } from "./editHistory";
import { LastRowsContext } from "./lastRows";
import {
  AlertTriangle,
  Archive,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Eraser,
  FileCode,
  FileInput,
  FileSpreadsheet,
  History,
  Inbox,
  Pencil,
  LayoutList,
  Ellipsis,
  Maximize2,
  PanelsTopLeft,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import type { DatasetCopyStatus } from "@dohc/cli/dataset";
// The table alone: the package's index also loads the board and the calendar, which this page loads only for those views.
import {
  DISCARD_HINT,
  showsUnsaved,
  TableView,
  UnsavedValue,
  type CollectionCellChange,
  type TableAbandonedDraft,
  type TableCellStatus,
  type TableChangeMarks,
  type TableFieldMark,
  type TableHostCell,
  type TableNewRecord,
} from "@dohc/collection-views/table";
import { TransactionalChangeMarksReader } from "./collections/collectionChangeMarks";
import { useShownWorkspaceId } from "./workspace/workspaceSession";
import { CellStatusNote, RecordProperties } from "@dohc/collection-views/record";
import type {
  CollectionQuerySort,
  CollectionRecord,
  CollectionValue,
  FieldDefinition,
} from "@dohc/workspace-contracts";
import type { CollectionTableView } from "./collectionTableViews";
import { filterFields, QuickFilter, useColumnTools } from "./collections/QuickFilter";
import {
  isDatasetRateLimited,
  readCollectionReopenWait,
  readCollectionStorageFull,
} from "../ipc/errorWords";
import { EmptyState, FieldError, IconButton, PrimaryButton, SecondaryButton } from "./ui/controls";
import { CopyButton } from "./ui/CopyButton";
import { Menu, type MenuEntry, type MenuItem } from "./ui/Menu";
import { isComposingKey } from "./ui/keys";
import { PendingState } from "./ui/PendingState";
import {
  AutomationFieldIcon,
  automationFieldMarkLabel,
  type FieldMarks,
} from "./collections/collectionFieldMarks";
import { inputClass } from "./collections/FieldForm";
import { CalendarNeedsDateField } from "./collections/CalendarNeedsDateField";
import { collectionChangeShell } from "./collectionChangeShells";
import { useKeptRecords } from "./keptRecords";
import { listAccount, useListAccount } from "./listAccount";
import {
  CollectionFrame,
  type CollectionFrameCommand,
  type CollectionFrameMenuSection,
  type CollectionFrameTab,
  type CollectionFrameViewField,
  type CollectionFrameViews,
  type NewCollectionView,
} from "./collections/CollectionFrame";
import { RecordPanel, type RecordPanelCommand } from "./collections/RecordPanel";
import { useRecordPanel } from "./collections/useRecordPanel";
import { useRefusals } from "./collections/useRefusals";
import { refuse } from "./reducedMotion";
import { useFileViewHost } from "./fileViewHost";
import { invalidField } from "./CollectionResourceInputs";
import {
  ResourceCell,
  ResourceCellEditor,
  relationValues,
  type TransactionalRelationPeekTarget,
} from "./TransactionalResourceCells";
import {
  FILE_TABLE_GROUP,
  consumeTransactionalRecordFocus,
  requestTransactionalRecordFocus,
  subscribeTransactionalRecordFocus,
  type TransactionalRecordFocusRequest,
  type TransactionalRecordLookup,
} from "./collections/transactionalRecordFocus";
import type {
  CollectionResources,
  CollectionResourceScope,
} from "./transactionalCollectionResources";
import {
  boardGroup,
  tableRead,
  cannotTake,
  display,
  emptyValue,
  fieldShape,
  initialValue,
  inputProblem,
  isEmptyValue,
  sameValue,
  isGeneratedRecordIdField,
  object,
  isFormCreate,
  jsonValue,
  parsePage,
  supportsInput,
  type TransactionalCursor,
  type TransactionalDatasetDescription,
  type TransactionalField,
  type TransactionalPage,
  type TransactionalRow,
} from "./transactionalCollectionModel";
import {
  buttonColumn,
  buttonField,
  recordLabel,
  recordName,
  tableRecords,
  tableSchema,
  visualRecord,
  visualSchema,
} from "./transactionalVisualQueries";
import type { HistoryRecords } from "./CollectionHistoryPanel";
import {
  recordOf,
  RECORD_CHANGED,
  RULES_DISALLOW,
  subscribeToTableChanges,
  tableReady,
  WriteQueue,
  writeQueueFor,
  type QueuedWrite,
  type Typed,
  type UndoBinding,
  type WriteAttention,
  type WriteQueueRules,
} from "./transactionalWriteQueue";

export type { TransactionalDatasetDescription } from "./transactionalCollectionModel";
const LazyTransactionalCollectionViews = preloadableLazy(() =>
  import("./TransactionalCollectionViews").then((module) => module.TransactionalCollectionViews),
);
export type TransactionalInvoke = CollectionResourceScope & {
  operationId: string;
  input: AppBackendJson;
  idempotencyKey: string;
} & (
    | { undoOf?: string; historyUndo?: never }
    | { historyUndo: { revision: number; digest: string }; undoOf?: never }
  );
/** The table's Button fields, by name, and the button each record shows for one. */
export interface TransactionalButtons {
  fields: readonly string[];
  render(field: string, row: TransactionalRow): ReactNode;
}
export interface TransactionalCollectionPageProps extends CollectionResources {
  buttons?: TransactionalButtons;
  /**
   * The ⚡ panel's button: whether the panel is open, how many automations the table has, and what a press does.
   * `close` asks the open panel to close, then runs `then`. A person who keeps a draft there keeps the panel, and `then` never runs.
   */
  automations?: { open: boolean; count: number; onToggle(): void; close(then: () => void): void };
  /**
   * History at the right of the view: whether it is open, what opening it from the menu does, and `close`, which
   * closes it, then runs `then`. A new record keeps the place: History waits while one is open.
   */
  history?: { open: boolean; onOpen(): void; close(then: () => void): void };
  onNewRecordDraftOpenChange?(open: boolean): void;
  /** The ⚡ panel or History, docked at the right of the view. An open record takes its place: one side panel shows at a time. */
  panel?(records: HistoryRecords): ReactNode;
  /** The fields switched-on automations set, by name, with those automations' names. */
  fieldMarks?: FieldMarks;
  activeView?: CollectionTableView | null;
  canvasRecord?: CanvasRecordTarget;
  /** Canvas settings belong to this placement, outside the list's shared views. */
  placementView?: {
    compact?: boolean;
    value: CollectionTableView;
    change(view: CollectionTableView, defer?: DateChoice): void;
    openBeside?(view: CollectionTableView): void;
    offerHistory?(id: string, name: string, open: () => void): () => void;
    addRecordToCanvas?(recordId: string | number, title: string): void;
    /** Answers once whether a table just made here may start its first record. */
    claimFirstRow?(): boolean;
  };
  icon?: string;
  onSetIcon?(icon: string | undefined): void;
  /** Shared named views for this table. */
  views?: TransactionalViewControls;
  copy?: DatasetCopyStatus;
  /** The Collection is on a server, so its changes, and what the person typed here, belong to the account signed in there. */
  onServer?: boolean;
  /** The changes this computer kept for this table. */
  offlineWrites?: OfflineCollectionWritesRead;
  /** Keeps and forgets changes in this computer's file for the Collection. */
  onSaveChanges?: WriteQueueRules["saveChanges"];
  /** Asks the server whether it still has the epoch each change was made under. */
  onCheckChanges?: WriteQueueRules["checkChanges"];
  /** Who approved the rules the Collection runs, beside the copy's status. */
  rulesStatus?: ReactNode;
  /** What the Owner can do about those rules, above the records. */
  rulesNotice?: ReactNode;
  onRefresh?(): void;
  recordsVersion?: number;
  /** Rises when records changed outside this page, as an automation changes them; the page reads them again in place. */
  recordsChanged?: number;
  /** Rises whenever Collection History has a new entry (including local edits), so inline change marks stay fresh. */
  historyVersion?: number;
  workspaceId: string;
  owner?: boolean;
  dataset: TransactionalDatasetDescription;
  tableId: string;
  datasetPath?: string;
  onOpenRelatedTable?(target: { datasetPath: string; tableId: string; datasetId: string }): boolean;
  /** `revision`: how many changes the Collection had saved when it answered. `asked`: when it was asked. */
  invoke(
    request: TransactionalInvoke,
    signal: AbortSignal,
  ): Promise<{
    result: AppBackendJson;
    revision?: number;
    snapshotDigest?: string;
    asked?: number;
    copy?: DatasetCopyStatus;
  }>;
  /** `identity` names one row in Notices, which a newer report with it replaces. */
  onError(fallback: string, error: unknown, retry: (() => void) | null, identity?: string): void;
  /** The records loaded, so the row their last failed load left in Notices goes. */
  onSettled?(identity: string): void;
  /** Something finished that the page does not show, as a record made on another page of records. */
  onNotice?(message: string): void;
  /** Shell-owned confirmation states the real recovery path before deletion. */
  confirmDelete?(row: TransactionalRow): Promise<boolean>;
  onCustomAction?(operationId: string): void;
  onCreateForm?(): void;
  onTransferCsv?(): void;
  onPasteRows?(text: string, labels: string[]): string | void;
  onPendingResponses?(): void;
  onReviewSchema?(): void;
  /** Adds the first date or opens the editor when a choice is needed. */
  onAddDateField?(): void;
  addingDateField?: boolean;
  automaticDate?: DateChoice;
  onCustomize?(): void;
  /** Opens the file that describes the Collection. */
  onOpenSource?(): void;
  onManageAccess?(): void;
  onExportRecovery?(): void;
  onArchive?(): void;
}
/** A table's saved views, as the tabs show and change them. */
export interface TransactionalViewControls {
  list: readonly CollectionTableView[];
  /** The views file is being read or written. */
  busy: boolean;
  /** Opens a saved view, or All records for null. */
  select(viewId: string | null): void;
  /** Each answers what went wrong as a sentence, or null. */
  create(view: NewCollectionView): Promise<string | null>;
  rename(viewId: string, name: string): Promise<string | null>;
  remove(viewId: string): void;
  /** Saves the field a board groups by, or the date field a calendar uses. */
  setField(viewId: string, field: { groupBy: string } | { dateField: string }): void;
  /** Opens the editor for a view's search, sort and filters. */
  edit(viewId: string): void;
  /** Opens the list of views. */
  manage(): void;
}
const ALL_RECORDS = "all-records";
/** The tabs of someone who cannot save views: one per layout. A board shows only when a field can group it. */
const LAYOUT_TABS: readonly CollectionFrameTab[] = [
  { id: "table", name: "Table", kind: "table" },
  { id: "board", name: "Board", kind: "board" },
  { id: "calendar", name: "Calendar", kind: "calendar" },
];
const NEW_RECORD_OPEN = "Create or cancel the new record first.";
const RECORDS_LOADING = "Wait for the records to load.";
const FILE_UPLOADING = "Wait for the file to upload.";
const RECORDS_FAILED = "dohc could not load the records. Refresh to try again.";
// How soon a list reads again after the server refused its read for asking too often. That is slower than the
// server gives one person's requests back, so the list never holds them at the limit.
const READ_AGAIN_MS = 5_000;
type PreviousPages = Array<{ after: TransactionalCursor | null; end: number }>;
type Query = {
  after: TransactionalCursor | null;
  search: string;
  filters?: CollectionTableView["filters"];
  sort?: { fieldId: string; direction: "asc" | "desc" };
};
/** A new record open in the panel, before it exists. A record's fields change in its cells and in its panel. */
type Editor = { operation: DatasetOperation; column?: string };
/** The key of the record the panel shows before it exists. A record's key is its id as JSON, which this is not. */
const NEW_RECORD = "new-record";
/** The last confirmed edit that can be reversed: its record at the version its receipt reported, and the values it replaced. */
type Undo = UndoBinding & {
  writeId: number;
  operation: DatasetOperation;
  id: string | number;
  name?: string;
  version: number;
  values: Record<string, AppBackendJson>;
};
/** A field of the new record in the panel: its definition now, or the one its value was typed under once it is gone, and whether its value no longer fits. */
type FormField = { field: TransactionalField; value: AppBackendJson; changed: boolean };
const VALUE_CHANGED =
  "This field changed, so dohc cannot save this value. Copy it if you need it, then clear it.";
const CHANGE_GONE =
  "The Collection's rules no longer allow this change. Copy what you need, then choose Cancel.";
const SAVE_OFFLINE = "You can save this once the Collection is back online.";
const SAVE_NOT_UPDATED = "You can save this once dohc can update this Collection on this device.";
const EDIT_LEFT_OPEN = "This edit was still open, so dohc did not save it.";

function undoFromReceipt(
  write: QueuedWrite,
  operation: DatasetOperation | undefined,
  raw: AppBackendJson,
): Undo | null {
  if (
    !operation ||
    operation.kind !== "edit" ||
    !operation.reversible ||
    write.kind !== "edit" ||
    write.undo ||
    !write.request ||
    !write.record
  )
    return null;
  try {
    const result = object(parseAppBackendJson(raw));
    const prior = object(result.priorValues ?? null);
    const changedFields = Object.keys(write.values).sort();
    if (
      typeof result.version !== "number" ||
      !Number.isSafeInteger(result.version) ||
      result.version < 1 ||
      JSON.stringify(result.id) !== write.record.key ||
      JSON.stringify(Object.keys(prior).sort()) !== JSON.stringify(changedFields) ||
      Object.keys(prior).some((field) => !operation.fieldIds.includes(field))
    )
      return null;
    return {
      writeId: write.id,
      undoOf: write.request.idempotencyKey,
      undoRevisionSha256: write.request.revisionSha256,
      operation,
      id: write.record.id,
      name: write.name,
      version: result.version,
      values: prior,
    };
  } catch {
    return null;
  }
}

/** The record a create's receipt names, by its key, or null where it names none. */
function receiptKey(raw: AppBackendJson): string | null {
  try {
    const { id } = object(parseAppBackendJson(raw));
    return typeof id === "string" || typeof id === "number" ? JSON.stringify(id) : null;
  } catch {
    return null;
  }
}

/** A value dohc can't save: read-only, beside a copy of it and the one control that clears it. */
function ChangedValue({
  name,
  value,
  disabled,
  describedBy,
  onClear,
}: {
  name: string;
  value: AppBackendJson;
  disabled: boolean;
  describedBy?: string;
  onClear(): void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      <input
        aria-label={name}
        {...invalidField(describedBy)}
        readOnly
        value={display(value)}
        className={inputClass}
      />
      <CopyButton iconOnly pinName label="Copy value" getText={() => display(value)} />
      <IconButton
        title="Clear value"
        aria-label="Clear value"
        disabled={disabled}
        onClick={onClear}
      >
        <Eraser size={15} strokeWidth={1.9} aria-hidden />
      </IconButton>
    </span>
  );
}

/** What a cell shows: a change's value, or for one the Collection refused, the stored value. */
function cellValue(
  status: TableCellStatus | undefined,
  stored: AppBackendJson | undefined,
): AppBackendJson | undefined {
  if (!status) return stored;
  if (status.state !== "refused" || !status.stored) return status.value as AppBackendJson;
  return status.stored === true ? stored : (status.stored.value as AppBackendJson);
}
/** The stored value the person has last seen in a cell, which one of their own unsaved values may cover. */
const seenIn = (
  status: TableCellStatus | undefined,
  stored: AppBackendJson | undefined,
): AppBackendJson =>
  status?.seen === undefined
    ? (cellValue(status, stored) ?? null)
    : (status.seen as AppBackendJson);

/** What an editor that went had in it: its value, or its text where the field can't take that. */
function leftValue({ value, text }: TableAbandonedDraft): AppBackendJson {
  const taken = value === undefined ? undefined : jsonValue(value);
  return taken === undefined ? text : taken;
}

// The page draws again whenever a change is queued or confirmed. The table's props stay the same
// through that, so the table does not: each cell reads its own change from the queue.
const DataTable = memo(TableView);
const NO_BUTTONS: readonly string[] = [];
const NO_ROWS: ReadonlyMap<string, TransactionalRow> = new Map();
const noButton = () => null;

/** A new record by the first thing the person typed in it, such as `the new record “Lisbon”`. */
function newRecord(write: QueuedWrite): string {
  const first = Object.values(write.values).find((typed) => !isEmptyValue(typed.value));
  const text = first ? display(first.value) : "";
  return text
    ? `the new record “${text.length > 60 ? `${text.slice(0, 60)}…` : text}”`
    : "the new record";
}
function unconfirmedWords(write: QueuedWrite): string {
  if (write.undo)
    return `dohc could not confirm Undo for ${recordOf(write)}. It may already have run.`;
  if (write.kind === "create") return `dohc could not confirm ${newRecord(write)}.`;
  return write.kind === "delete"
    ? `dohc could not confirm the deletion of ${recordOf(write)}.`
    : `dohc could not confirm a change to ${recordOf(write)}.`;
}
/** A change that waits, in the words its cell would show: "Waiting for…" becomes "… is waiting for…". */
function waitingWords(write: QueuedWrite, reason: string): string {
  const subject =
    write.kind === "create"
      ? newRecord(write).replace(/^t/, "T")
      : write.kind === "delete"
        ? `The deletion of ${recordOf(write)}`
        : write.undo
          ? `Undo for ${recordOf(write)}`
          : `A change to ${recordOf(write)}`;
  return reason.startsWith("Waiting ")
    ? `${subject} is w${reason.slice(1)}.`
    : `${subject} is waiting. ${reason}.`;
}
/** A new record's values on one line, for its copy. */
const recordText = (values: Readonly<Record<string, Typed>>) =>
  Object.values(values)
    .filter((typed) => !isEmptyValue(typed.value))
    .map((typed) => `${typed.under.name}: ${display(typed.value)}`)
    .join(", ");
/**
 * The changes that need the person and that no cell on screen shows: a
 * change dohc could not confirm, with Try again and Discard, a change that
 * waits, a value or a new record dohc did not save, with a copy of it
 * and the control that clears it, and a deletion that did not happen, with
 * why and Dismiss.
 */
function UnshownChanges({
  items,
  onRetry,
  onDiscard,
  onDiscardQueued,
  onClear,
  onClearRecord,
  onDismissDeletion,
}: {
  items: readonly WriteAttention[];
  onRetry(id: number): void;
  onDiscard(id: number): void;
  onDiscardQueued(id: number): void;
  onClear(recordKey: string, fieldId: string): void;
  onClearRecord(id: number): void;
  onDismissDeletion(id: number): void;
}) {
  const ids = useId();
  return (
    <div
      role="group"
      aria-label="Changes dohc did not confirm"
      data-unshown-changes=""
      className="flex min-h-0 flex-col gap-2 overflow-y-auto rounded-lg border border-line bg-panel p-3 text-[12px] text-muted"
    >
      {items.map((item, index) =>
        item.kind === "unconfirmed" ? (
          <div key={`change:${item.write.id}`} className="flex flex-wrap items-center gap-2">
            <span>{unconfirmedWords(item.write)}</span>
            <SecondaryButton size="row" onClick={() => onRetry(item.write.id)}>
              Try again
            </SecondaryButton>
            <SecondaryButton
              size="row"
              title={DISCARD_HINT}
              onClick={() => onDiscard(item.write.id)}
            >
              Discard
            </SecondaryButton>
          </div>
        ) : item.kind === "waiting" ? (
          item.discardable ? (
            <div key={`waiting:${item.write.id}`} className="flex flex-wrap items-center gap-2">
              <span>{waitingWords(item.write, item.reason)}</span>
              <SecondaryButton size="row" onClick={() => onDiscardQueued(item.write.id)}>
                Discard
              </SecondaryButton>
            </div>
          ) : (
            <span key={`waiting:${item.write.id}`}>{waitingWords(item.write, item.reason)}</span>
          )
        ) : item.kind === "deletion" ? (
          <div key={`deletion:${item.id}`} className="flex flex-wrap items-center gap-2">
            <span>
              dohc did not delete {item.name}. {item.reason}
            </span>
            <SecondaryButton size="row" onClick={() => onDismissDeletion(item.id)}>
              Dismiss
            </SecondaryButton>
          </div>
        ) : item.kind === "held" ? (
          <div key={`value:${item.recordKey}:${item.fieldId}`} className="flex flex-col gap-1">
            <span>
              {item.fieldName} of {item.name}
            </span>
            <ChangedValue
              name={item.fieldName}
              value={item.value}
              disabled={false}
              describedBy={`${ids}-${index}`}
              onClear={() => onClear(item.recordKey, item.fieldId)}
            />
            <FieldError id={`${ids}-${index}`}>{item.reason}</FieldError>
          </div>
        ) : (
          <div key={`record:${item.id}`} className="flex flex-col gap-1">
            <span>New record</span>
            <ChangedValue
              name="New record"
              value={recordText(item.values)}
              disabled={false}
              describedBy={`${ids}-${index}`}
              onClear={() => onClearRecord(item.id)}
            />
            <FieldError id={`${ids}-${index}`}>{item.reason}</FieldError>
          </div>
        ),
      )}
    </div>
  );
}

/** What an owner's offline page says of its changes: which go by themselves, and which need the person. */
function offlineLine(queue: WriteQueue, host?: string): string {
  const queued = queue.offlineQueuedCount(),
    stay = queue.needPersonCount();
  if (queued === 0 && stay === 0)
    return `Offline — changes sync when ${host ?? "your server"} is reachable`;
  const parts: string[] = [];
  if (queued > 0)
    parts.push(
      `${queued} ${queued === 1 ? "change" : "changes"} queued${host ? ` for ${host}` : ""}`,
    );
  if (stay > 0)
    parts.push(`${stay} ${stay === 1 ? "change needs" : "changes need"} your attention`);
  return `Offline — ${parts.join(", ")}`;
}

/** Whether a field's values, read or typed under the `before` fields, may not show under the `now` ones. */
function staleUnder(
  before: readonly TransactionalField[],
  now: readonly TransactionalField[],
): (fieldId: string) => boolean {
  const old = new Map(before.map((field) => [field.fieldId, field])),
    current = new Map(now.map((field) => [field.fieldId, field]));
  return (fieldId) => {
    const a = old.get(fieldId),
      b = current.get(fieldId);
    return !a || !b || fieldShape(a) !== fieldShape(b);
  };
}
/** The row without the values `stale` names, or the same row when it has none. */
function withoutStale(
  row: TransactionalRow,
  stale: (fieldId: string) => boolean,
): TransactionalRow {
  return Object.keys(row.values).some(stale)
    ? {
        ...row,
        values: Object.fromEntries(
          Object.entries(row.values).filter(([fieldId]) => !stale(fieldId)),
        ),
      }
    : row;
}
/** Keep view state across refreshes, but never across Collection identities, or from a signed-out copy to the Collection. */
export function TransactionalCollectionPage(props: TransactionalCollectionPageProps) {
  const scope = JSON.stringify([props.workspaceId, props.dataset.datasetId, props.tableId]);
  const signedOut = props.copy?.signedOut === true;
  const ready = useSyncExternalStore(subscribeToTableChanges, () => tableReady(scope));
  if (props.canvasRecord && !props.owner) return null;
  if (!ready && !signedOut) return <PendingState label="Loading records…" />;
  return (
    <ScopedCollectionPage
      key={JSON.stringify([scope, signedOut, props.canvasRecord?.id])}
      {...props}
    />
  );
}
/** What the table's callbacks read when they run. They keep one identity, so the table's columns are built once. */
interface Live {
  dataset: TransactionalDatasetDescription;
  /** The page's records and the open record, by key. */
  rows: ReadonlyMap<string, TransactionalRow>;
  /** The records the table draws, which it only names: they can be what the list last showed. */
  drawnRows: ReadonlyMap<string, TransactionalRow>;
  openRecord(row: TransactionalRow): void;
  fields: TransactionalField[];
  /** The fields a cell can change now, by id. */
  editable: ReadonlySet<string>;
  editOperation(fieldId: string): DatasetOperation | undefined;
  /** A load or a new record open in the panel holds the page's own controls. */
  held: boolean;
  query: Query;
  changeQuery(next: Query): void;
  openCreate(opener: HTMLElement | null): void;
  changeDraft(fieldId: string, value: AppBackendJson): void;
  tableName: string;
  /** A file of the new record in the panel started or stopped uploading. */
  uploading(fieldId: string, busy: boolean): void;
  /** Keeps what a new row held and dohc did not save, by field id, with why. */
  keepUnsaved(
    words: string,
    values: Readonly<Record<string, CollectionValue>>,
    text?: { field: string; text: string },
  ): void;
  scope: CollectionResourceScope;
  offline: boolean;
  read: DatasetOperation;
  resources: CollectionResources;
  relationLabels: ReadonlyMap<string, ReadonlyMap<string, string>> | null;
  relationPeek(field: TransactionalField): TransactionalRelationPeekTarget | undefined;
  onError: TransactionalCollectionPageProps["onError"];
}
const FIELD_LOOKUP_PREFIX = "__field__:";
const fieldLookupKey = (fieldId: string, value: string | number) =>
  `${FIELD_LOOKUP_PREFIX}${fieldId}:${JSON.stringify(value)}`;
const MAX_REMEMBERED_FIELD_LOOKUPS = 32;
const rememberedFieldLookups = new Map<
  string,
  Extract<TransactionalRecordLookup, { kind: "field" }>
>();
const fieldLookupScopeKey = (
  workspaceId: string,
  datasetId: string,
  tableId: string,
  recordKey: string,
) => JSON.stringify([workspaceId, datasetId, tableId, recordKey]);

function rememberFieldLookup(
  scopeKey: string,
  lookup: Extract<TransactionalRecordLookup, { kind: "field" }>,
): void {
  rememberedFieldLookups.delete(scopeKey);
  rememberedFieldLookups.set(scopeKey, lookup);
  if (rememberedFieldLookups.size > MAX_REMEMBERED_FIELD_LOOKUPS) {
    const oldest = rememberedFieldLookups.keys().next().value;
    if (oldest !== undefined) rememberedFieldLookups.delete(oldest);
  }
}

function ScopedCollectionPage(props: TransactionalCollectionPageProps) {
  const { workspaceId, dataset, tableId, invoke, onError, confirmDelete, onCustomAction } = props;
  // On a canvas, the widget compares the records it now shows with those it last showed.
  const seen = useSeenWidget();
  // An answer can come after it is known who looks, so it goes to the record in use then.
  const seenNow = useRef(seen);
  seenNow.current = seen;
  const nowShows = (
    { operationId, input }: { operationId: string; input: AppBackendJson },
    { result, revision, asked }: { result: AppBackendJson; revision?: number; asked?: number },
    look?: string,
  ) => {
    if (revision !== undefined)
      seenNow.current?.list(
        { operationId, input, ...(look !== undefined && { look }) },
        { result, revision, asked },
      );
  };
  const offline = props.copy?.offline ?? false;
  const savedPages =
    props.copy !== undefined && "coverage" in props.copy && props.copy.coverage === "saved-pages";
  const allowOfflineQueue = props.owner === true && props.copy !== undefined && !savedPages;
  const canQueueOffline =
    offline && allowOfflineQueue && !props.copy?.signedOut && !props.copy?.updateFailed;
  const readOnlyOffline = offline && !canQueueOffline;
  const table = dataset.tables.find((entry) => entry.tableId === tableId);
  const operations = useMemo(
    () =>
      dataset.operations.filter(
        (operation) =>
          operation.tableId === tableId &&
          (!offline ||
            operation.readOnly ||
            (canQueueOffline &&
              (operation.kind === "create" ||
                operation.kind === "edit" ||
                operation.kind === "delete"))),
      ),
    [dataset.operations, tableId, offline, canQueueOffline],
  );
  const pinned = props.canvasRecord;
  const primary = table?.primaryKeyFieldId;
  const listRead = tableRead(operations, tableId);
  // A pin can only read its own record. Never fall back to opening the list.
  const read = pinned && (!primary || !listRead?.fieldIds.includes(primary)) ? undefined : listRead;
  const create = operations.find((operation) => operation.kind === "create" && !operation.readOnly);
  const remove = operations.find((operation) => operation.kind === "delete" && !operation.readOnly);
  const fields = useMemo(
    () =>
      table?.fields.filter(
        (field) => read?.fieldIds.includes(field.fieldId) && !isGeneratedRecordIdField(field),
      ) ?? [],
    [table, read],
  );
  // A vector is written by an app or agent, never typed, and is never required.
  const createFields = useMemo(
    () =>
      table?.fields.filter(
        (field) => create?.fieldIds.includes(field.fieldId) && field.type !== "vector",
      ) ?? [],
    [table, create],
  );
  const hasUploadFile = Boolean(props.uploadFile);
  const hasResolveRelation = Boolean(props.resolveRelation);
  const canInput = (field: TransactionalField) =>
    supportsInput(field) ||
    (!offline && field.type === "attachment" && hasUploadFile) ||
    (field.type === "relation" && !!field.relation && hasResolveRelation);
  const canCreate = create && createFields.every(canInput);
  const scope: CollectionResourceScope = {
    workspaceId,
    datasetId: dataset.datasetId,
    revision: dataset.revision,
    revisionSha256: dataset.revisionSha256,
  };
  // What a change to a field runs: its approved edit operation now. An offline copy has none, and neither
  // does a field the caller may read and not change, whoever owns the Collection.
  const editOperation = (fieldId: string) =>
    operations.find(
      (operation) =>
        operation.kind === "edit" && !operation.readOnly && operation.fieldIds.includes(fieldId),
    );
  const [localView, setLocalView] = useState<CollectionTableView | null>(null);
  const placement = props.placementView;
  // On a canvas the widget's head and … menu hold this list's controls. A list in a dialog keeps its own.
  const widget = useInWidget() && placement !== undefined;
  const [toolsOpen, setToolsOpen] = useState(false);
  const selectedView = pinned ? undefined : (placement?.value ?? localView ?? props.activeView);
  useLayoutEffect(() => {
    setLocalView(null);
  }, [props.activeView]);
  const [page, setPage] = useState<TransactionalPage | null>(null);
  // What this list last showed, until its first read ends. Only the table and the notes draw it: everything else
  // goes by `page`, so nothing edits, finds or links to a record that no read has shown yet.
  const [lastPage, setLastPage] = useState<TransactionalPage | null>(null);
  const [busy, setBusy] = useState(false);
  // The last read of records that failed, until a read succeeds: its words, the toast's retry, and the wait a reopening Collection set.
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [visualBusy, setVisualBusy] = useState(false),
    [visualRefresh, setVisualRefresh] = useState(0),
    [visualChanged, setVisualChanged] = useState(0);
  // Rises when a field change leaves a board or calendar holding groups, months or values of the old fields, so it opens afresh.
  const [visualEpoch, setVisualEpoch] = useState(0);
  const visual = selectedView?.kind === "board" || selectedView?.kind === "calendar";
  const calendarDay = useRef<string | null>(null);
  const groupable = fields.filter(supportsDatasetSort);
  const dateFields = fields.filter((field) => field.type === "date");
  // Resolve a newly added field only when unambiguous. Never redirect a saved placement to
  // a different field if access to its original field changed.
  const automatic = props.automaticDate;
  const firstDate = dateFields.length === 1 ? dateFields[0] : undefined;
  const temporary =
    automatic?.hash === dataset.revisionSha256 && automatic.fieldId === firstDate?.fieldId;
  let shownView = selectedView;
  if (
    selectedView?.kind === "calendar" &&
    (placement
      ? !selectedView.dateField && firstDate
      : !dateFields.some((field) => field.fieldId === selectedView.dateField))
  ) {
    shownView = {
      ...selectedView,
      dateField: placement ? firstDate?.fieldId : dateFields[0]?.fieldId,
    };
  } else if (placement && selectedView?.kind === "board" && !selectedView.groupBy) {
    const groupBy = boardGroup(groupable);
    if (groupBy) shownView = { ...selectedView, groupBy };
  }
  // Pin an unambiguous choice so another field won't displace it and + can find this widget again.
  useLayoutEffect(() => {
    if (!placement || !shownView || shownView === placement.value) return;
    if (shownView.kind === "calendar" && props.addingDateField) return;
    if (shownView.kind === "calendar" && temporary) placement.change(shownView, automatic);
    else placement.change(shownView);
  }, [placement, shownView, temporary, automatic, props.addingDateField]);
  const [search, setSearch] = useState("");
  // Letters in the box that no read has yet. `due`: they were sent while a read or a new record held the page, so they wait.
  const unsent = useRef<{ text: string; due: boolean } | null>(null);
  function showSearch(text: string): void {
    unsent.current = null;
    setSearch(text);
  }
  const [query, setQuery] = useState<Query>({ after: null, search: "" });
  function changeQuery(next: Query) {
    if (!placement) return void load(next, []);
    placement.change({
      ...placement.value,
      search: next.search,
      filters: next.filters ?? [],
      sort: next.sort ?? null,
    });
  }
  const [previous, setPrevious] = useState<PreviousPages>([]);
  const rowOffset = previous.at(-1)?.end ?? 0;
  const [editor, setEditor] = useState<Editor | null>(null);
  // The open record as last read: from the page, a board or calendar, or by its key. Null until a read shows it.
  const [details, setDetails] = useState<TransactionalRow | null>(null);
  const detailsRef = useRef(details);
  detailsRef.current = details;
  // What the panel says instead of the record's values, by the record's key, once a read could not find it.
  const [detailsUnavailable, setDetailsUnavailable] = useState<{ id: string; text: string } | null>(
    null,
  );
  const [pendingLookup, setPendingLookup] = useState<TransactionalRecordLookup | null>(null);
  const pendingLookupRef = useRef(pendingLookup);
  pendingLookupRef.current = pendingLookup;
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const readingOpenKey = useRef<string | null>(null);
  const pageAnchorRef = useRef<HTMLElement | null>(null);
  const refused = useRefusals(pageAnchorRef);
  const undoByKey = useRef((): boolean => false);
  const stopUndoKeys = useRef<(() => void) | null>(null);
  const setPageAnchor = useCallback((node: HTMLElement | null) => {
    pageAnchorRef.current = node;
    stopUndoKeys.current?.();
    // The frame holds the record panel too, where an edit can leave focus.
    const frame = node?.closest("section");
    stopUndoKeys.current = frame
      ? onEditHistory(frame, (command) => command === "undo" && undoByKey.current())
      : null;
  }, []);
  const openRecordRead = useRef<AbortController | null>(null);
  type RecordLookup = { key: string; row?: TransactionalRow; page?: TransactionalPage };
  const latestLookup = useRef<RecordLookup | null>(null);
  // Keep the grid and the panel's edit base on the same version, whichever
  // answer arrives first. A lookup never adds a row to a filtered page.
  function reconcile(loaded: TransactionalPage, row?: TransactionalRow) {
    if (!row || !loaded.rows.some((r) => r.id === row.id && r.version < row.version)) return loaded;
    return {
      ...loaded,
      snapshotDigest: undefined,
      rows: loaded.rows.map((r) => (r.id === row.id ? row : r)),
    };
  }
  function beginLookup(key: string) {
    const lookup: RecordLookup = { key };
    latestLookup.current = lookup;
    function remember(row: TransactionalRow) {
      if (latestLookup.current !== lookup) return row;
      const visible = lookup.page?.rows.find((r) => r.id === row.id);
      if (visible && visible.version > row.version) row = visible;
      lookup.page = undefined;
      lookup.key = JSON.stringify(row.id);
      lookup.row = row;
      setPage((current) => current && reconcile(current, row));
      return row;
    }
    // The refresh may already have found the record when the narrow read fails.
    function fallback(match: (row: TransactionalRow) => boolean) {
      return latestLookup.current === lookup ? lookup.page?.rows.find(match) : undefined;
    }
    function finish() {
      if (latestLookup.current === lookup && !lookup.row) latestLookup.current = null;
    }
    return { remember, fallback, finish };
  }
  const draftPanel = useRef<HTMLElement | null>(null);
  // What the person gave the new record in the panel, by field id. A field they have not touched shows a new
  // record's default, under the field's definition now.
  const [draft, setDraft] = useState<Record<string, Typed>>({});
  const draftNow = useRef(draft);
  draftNow.current = draft;
  const [invalid, setInvalid] = useState<Readonly<Record<string, string>>>({});
  const errorIds = useId(),
    focusInvalid = useRef(false);
  // The changes made to this table that its host has not confirmed. The queue is the table's one, by workspace,
  // Collection and table: every page of the table shares it, and an answer for another table reaches another queue.
  // A signed-out copy shows what the file holds and nothing of this window, so it has one of its own.
  const queue = useState(() => {
    const scope = JSON.stringify([workspaceId, dataset.datasetId, tableId]);
    return props.copy?.signedOut ? new WriteQueue(scope, null, true) : writeQueueFor(scope);
  })[0];
  // A page in a dialog or a shared canvas gives no way to take a notice back, so its workspace's shell does.
  const settleNotice = (identity: string) =>
    (props.onSettled ?? collectionChangeShell(workspaceId)?.onSettled)?.(identity);
  // This page's view of it, with the confirmed values this page's own records do not show yet.
  const view = useState(() => queue.page())[0];
  useSyncExternalStore(queue.subscribe, queue.version);
  // The change the panel's new record sent, while the panel waits for its answer.
  const [awaiting, setAwaiting] = useState<number | null>(null),
    awaitingRef = useRef<number | null>(null);
  const [formRefusal, setFormRefusal] = useState<string | null>(null);
  // The creates the table's new rows handed to the queue and it has not settled, by change. Several can be out at once.
  const rowCreates = useRef(new Map<number, (recordKey: string) => void>());
  // The records those rows made, each with the queue's count of outcomes when it was confirmed. A read that
  // started at or after that count shows the record.
  const rowMade = useRef<Array<{ key: string; at: number }>>([]);
  const shownRead = useRef(-1);
  // The table's side of its new row, while a table shows.
  const tableSide = useRef<Parameters<NonNullable<TableNewRecord["bind"]>>[0] | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  // Consuming Undo on one page also takes it off the other views of this record.
  useLayoutEffect(
    () =>
      queue.subscribeToDiscarded((id) => setUndo((last) => (last?.writeId === id ? null : last))),
    [queue],
  );
  // A file of the new record in the panel is uploading, by field. Until it ends, a create would go without the
  // file, so the page's controls and the panel's buttons wait, and reads that would redraw the page are put off.
  const [resourceBusy, setResourceBusy] = useState(false);
  const pendingResources = useRef(new Set<string>());
  function uploading(fieldId: string, busy: boolean): void {
    if (busy) pendingResources.current.add(fieldId);
    else pendingResources.current.delete(fieldId);
    if (alive.current) setResourceBusy(pendingResources.current.size > 0);
  }
  const account = useListAccount(),
    expired = props.onServer === true && account.expired;
  // The session of a Collection on a server ran out or is changing, and no read has shown the records since. The
  // page may yet have to go.
  const unsure = useRef(false);
  if (props.onServer && (account.expired || account.changing)) unsure.current = true;
  const alive = useRef(true),
    sequence = useRef(0),
    readActive = useRef<AbortController | null>(null);
  // The one read that waits after the server refused the last for asking too often. Any other read replaces it.
  const readAgain = useRef<ReturnType<typeof setTimeout>>(undefined);
  function cancelReadAgain(): void {
    clearTimeout(readAgain.current);
    readAgain.current = undefined;
  }
  // The shown records were read under rules that have changed since, which may hide some of them now.
  const underOldRules = useRef(false);
  // The records whose deletion a share confirmed, each with the page's newest read then. They stay out of what
  // the page reads until its server answers a read that started later, since an offline copy can be older.
  const deleted = useRef(new Map<string, number>());
  function readRows(
    { result, copy, snapshotDigest }: Awaited<ReturnType<typeof invoke>>,
    fieldIds: readonly string[],
    started: number,
  ): TransactionalPage {
    const loaded = parsePage(result, fieldIds, pinned ? 1 : undefined);
    if (pinned && loaded.rows.some((row) => row.id !== pinned.id))
      throw Error("This read returned a different record.");
    if (!copy?.offline)
      for (const [key, newest] of deleted.current)
        if (newest < started) deleted.current.delete(key);
    return {
      ...loaded,
      snapshotDigest,
      rows: loaded.rows.filter((row) => !deleted.current.has(JSON.stringify(row.id))),
    };
  }
  // A full read of records holds the page's own controls. A change never does.
  const locked = useRef(false);
  // The read in flight replaces a placement's rows with another search, filter or sort, so the old rows take no edits.
  const [replacing, setReplacing] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  // A cursor and the pages leading to it always travel together, including on retry.
  const currentQuery = useRef({ query, previous });
  currentQuery.current = { query, previous };
  const loadedVersion = useRef(props.recordsVersion),
    changedVersion = useRef(props.recordsChanged);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sequence.current++;
      cancelReadAgain();
      readActive.current?.abort();
      openRecordRead.current?.abort();
    };
  }, []);
  // Whether a new record is open in the panel. A change to the fields keeps it, and its focus.
  const opened = editor && editor.operation.operationId;
  useLayoutEffect(() => {
    if (!editor) return;
    // Focus goes to the new record's first field, or to its panel.
    const first = draftPanel.current?.querySelector<HTMLElement>(
      "[data-property-value] button:not(:disabled), [data-property-value] input:not(:disabled), [data-property-value] [tabindex='0']",
    );
    (first ?? draftPanel.current)?.focus({ preventScroll: true });
  }, [opened, editor?.column]);

  function request(
    operation: DatasetOperation,
    input: AppBackendJson,
    key: string,
  ): TransactionalInvoke {
    return {
      workspaceId,
      datasetId: dataset.datasetId,
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      operationId: operation.operationId,
      input,
      idempotencyKey: key,
    };
  }
  function pageInput(next: Query): AppBackendJson {
    if (pinned && primary) return { limit: 1, filters: [{ fieldId: primary, value: pinned.id }] };
    const input: Record<string, AppBackendJson> = { limit: 50 };
    if (next.after) input.after = { id: next.after.id, value: next.after.value };
    if (next.search) input.search = next.search;
    if (next.filters?.length) input.filters = next.filters;
    if (next.sort) input.sort = { ...next.sort };
    return input;
  }
  // Only a list on a canvas keeps its rows, and only the owner's on this computer. A file or a relation takes a
  // read of its own to draw, so a list with one waits for its records.
  const lastRows = useContext(LastRowsContext);
  const ownHere = props.owner && !props.onServer && !props.copy;
  const keptRows =
    placement &&
    ownHere &&
    fields.every((field) => field.type !== "attachment" && field.type !== "relation")
      ? lastRows
      : null;
  // Rows from while it was the owner's own here go once it is not, with those a read under way still finds.
  useEffect(() => {
    if (ownHere) return;
    lastRows?.forget(dataset.datasetId);
    setLastPage(null);
  }, [ownHere, lastRows, dataset.datasetId]);
  const drawn = page ?? (keptRows ? lastPage : null);
  const rowsKey = (next: Query) =>
    JSON.stringify([
      dataset.datasetId,
      dataset.revision,
      dataset.revisionSha256,
      tableId,
      read?.operationId,
      pageInput(next),
    ]);
  function keepRows(next: Query, loaded: TransactionalPage, since: number): void {
    if (next.after === null) keptRows?.keep(rowsKey(next), dataset.datasetId, loaded, since);
  }
  // One row in Notices for this table's failed loads: a newer failure replaces it, and a load that succeeds removes it.
  const loadIdentity =
    `collection-load:${dataset.datasetId}:${tableId}` +
    (pinned ? `:${JSON.stringify(pinned.id)}` : "");
  /** A read of records failed: the page says so in place, and Notices keeps one row for it. */
  function failLoad(words: string, cause: unknown, retry: () => void): void {
    lastRows?.forget(dataset.datasetId);
    const wait = readCollectionReopenWait(cause);
    setFailure({
      words: wait?.words ?? readCollectionStorageFull(cause) ?? words,
      retry,
      wait: wait && { ms: wait.waitMs, ended: false },
    });
    onError(words, cause, retry, loadIdentity);
  }
  /** A read of records succeeded, in a page, a view, or in place, so nothing about a failed one stays. */
  function settle(): void {
    unsure.current = expired;
    setFailure(null);
    props.onSettled?.(loadIdentity);
  }
  async function load(next: Query, history = previous, replaces = false): Promise<void> {
    if (!read || !alive.current) return;
    cancelReadAgain();
    readActive.current?.abort();
    if (visual) {
      // A table read still in flight is stale now: it must not settle, or end a load, on the view's behalf.
      readActive.current = null;
      sequence.current++;
      openRecordRead.current?.abort();
      locked.current = false;
      setBusy(false);
      // The view reads again, and the open record shows what that read finds of it.
      setQuery(next);
      setVisualRefresh((value) => value + 1);
      return;
    }
    const abort = new AbortController();
    readActive.current = abort;
    const mine = ++sequence.current,
      shows = view.readStarted(),
      since = keptRows?.start() ?? 0;
    locked.current = true;
    setBusy(true);
    setReplacing(replaces);
    let shown: readonly TransactionalRow[] | null = null;
    try {
      const asked = request(read, pageInput(next), crypto.randomUUID());
      const response = await invoke(asked, abort.signal);
      if (sequence.current !== mine) return;
      const loaded = readRows(response, read.fieldIds, mine);
      nowShows(asked, response, JSON.stringify(asked.input));
      if (replaces) {
        const grid = tableBox.current?.querySelector('[role="grid"]');
        if (grid) grid.scrollTop = 0;
      }
      setPage(loaded);
      underOldRules.current = false;
      keepRows(next, loaded, since);
      setPageReadVersion((value) => value + 1);
      setQuery(next);
      setPrevious(history);
      settle();
      showRead(response.copy?.offline ? -1 : shows, loaded.rows);
      shown = loaded.rows;
    } catch (cause) {
      if (sequence.current === mine) {
        if (!unsure.current) {
          setPage(null);
          setDetails(null);
        }
        // A placement's search, filters and sort still show, and Refresh reads with them.
        if (placement) {
          setQuery(next);
          setPrevious(history);
        }
        failLoad(`dohc could not load ${table?.name ?? "this Collection"}.`, cause, () => {
          if (alive.current) void load(next, history);
        });
      }
    } finally {
      if (readActive.current === abort) readActive.current = null;
      if (sequence.current === mine) {
        locked.current = false;
        setBusy(false);
        setLastPage(null);
      }
    }
    // The open record stays open on another page of records, a search or a sort. The read no longer holds
    // the page, so a record it left out is read by its key.
    if (shown) showOpenRecord(shown);
  }
  // The words state the wait when it began, so once it ends the page says so.
  useEffect(() => {
    if (!failure?.wait || failure.wait.ended) return;
    const timer = setTimeout(
      () =>
        setFailure((current) =>
          current === failure
            ? { ...failure, wait: { ms: failure.wait!.ms, ended: true } }
            : current,
        ),
      failure.wait.ms,
    );
    return () => clearTimeout(timer);
  }, [failure]);
  // The queue reads the page's rules and handlers when it sends and when an answer comes, so each commit gives
  // it the current ones. It is given them before the page opens it, and before the rules change under it below.
  // The queue keeps the rules of the newest revision a page of the table has given, and checks this page's changes against those.
  useLayoutEffect(() => {
    view.sync({
      workspaceId,
      datasetId: dataset.datasetId,
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      tableName: table?.name ?? "this Collection",
      fields: table?.fields ?? [],
      primaryKeyFieldId: table?.primaryKeyFieldId,
      operations,
      offline,
      allowOfflineQueue,
      signedOut: props.copy?.signedOut ?? false,
      copyOf: props.offlineWrites?.copyOf,
      updateFailed: props.copy?.updateFailed ?? false,
      offlineHost: props.copy?.host,
      onServer: props.onServer,
      saveChanges: props.onSaveChanges,
      checkChanges: props.onCheckChanges,
      widget: seen,
      invoke,
      onError,
      onSettled: settleNotice,
      confirmed,
      dropped,
      denied: (write, fields) => refused({ recordId: write.record?.key, fields }),
      unconfirmed,
      read: readForQueue,
      describe: () => props.onRefresh?.(),
    });
  });
  // A page that closes leaves the queue to go on without it: it sends what is unsent, and what it could not
  // confirm is on its cells when a page of the table opens again.
  useLayoutEffect(() => view.open(), [view]);
  useEffect(() => {
    if (!props.offlineWrites) return;
    queue.hydrateOfflineWrites(props.offlineWrites.writes);
  }, [queue, props.offlineWrites]);
  const contractKey = useMemo(
    () =>
      JSON.stringify([
        dataset.revision,
        dataset.revisionSha256,
        dataset.operations,
        props.copy?.offline ?? false,
      ]),
    [dataset.revision, dataset.revisionSha256, dataset.operations, props.copy?.offline],
  );
  const priorContract = useRef(contractKey);
  // What the shown records were read under. A person who may no longer change them still reads the same ones.
  const readKey = useMemo(
    () => JSON.stringify([dataset.revision, dataset.revisionSha256, read, table?.fields]),
    [dataset.revision, dataset.revisionSha256, read, table?.fields],
  );
  const priorRead = useRef(readKey),
    priorOffline = useRef(offline);
  // The fields the shown records, Undo and a board or calendar were read under.
  const priorFields = useRef(table?.fields ?? []);
  // Changing the grouping or date field leaves the current quick filters in place.
  const activeViewKey = useMemo(
    () =>
      JSON.stringify([
        selectedView?.viewId,
        selectedView?.kind,
        selectedView?.search,
        selectedView?.filters,
        selectedView?.sort,
      ]),
    [
      selectedView?.viewId,
      selectedView?.kind,
      selectedView?.search,
      selectedView?.filters,
      selectedView?.sort,
    ],
  );
  const [queryView, setQueryView] = useState<string | null>(null);
  // A change to the fields or rules keeps the page as it is: its records, search, page, open record, new record
  // and Undo. What the change leaves stale goes, and the same records are read again in place.
  useLayoutEffect(() => {
    if (priorContract.current === contractKey) return;
    priorContract.current = contractKey;
    const before = new Map(priorFields.current.map((field) => [field.fieldId, field]));
    const now = new Map((table?.fields ?? []).map((field) => [field.fieldId, field]));
    const stale = staleUnder(priorFields.current, table?.fields ?? []);
    priorFields.current = table?.fields ?? [];
    if (priorRead.current !== readKey) underOldRules.current = true;
    const sameRead =
      priorRead.current === readKey &&
      priorOffline.current === offline &&
      readActive.current === null;
    priorRead.current = readKey;
    priorOffline.current = offline;
    sequence.current++;
    readActive.current?.abort();
    openRecordRead.current?.abort();
    // A request sent under the old rules can't be confirmed now. Its change goes, and what the person gave stays on its cell.
    queue.rulesChanged();
    // The read stopped above can't end its own load now.
    locked.current = false;
    setBusy(false);
    setLastPage(null);
    // A value read under a field's old definition must not show under its new one, so it goes until the read below fills it in.
    const strip = (row: TransactionalRow) => withoutStale(row, stale);
    setPage(
      (current) =>
        current && { ...current, snapshotDigest: undefined, rows: current.rows.map(strip) },
    );
    setDetails((current) => current && strip(current));
    // Even compatible fields under new rules cannot reverse the old receipt.
    setUndo((current) => {
      const operation =
        current &&
        dataset.operations.find((entry) => entry.operationId === current.operation.operationId);
      if (
        !current ||
        current.undoRevisionSha256 !== dataset.revisionSha256 ||
        !operation?.reversible
      )
        return null;
      return Object.entries(current.values).every(([fieldId, value]) => {
        const old = before.get(fieldId);
        return (
          old !== undefined &&
          operation.fieldIds.includes(fieldId) &&
          !cannotTake(old, now.get(fieldId), value)
        );
      })
        ? { ...current, operation }
        : null;
    });
    if (visual) {
      // The view reads again, so what a read stopped here would have shown no longer counts.
      visualRead.current = Number.POSITIVE_INFINITY;
      const used = [
        shownView?.kind === "board" ? shownView.groupBy : shownView?.dateField,
        query.sort?.fieldId,
        ...(query.filters ?? []).map((filter) => filter.fieldId),
      ];
      if (
        used.some((fieldId) => fieldId !== undefined && stale(fieldId)) ||
        fields.some((field) => before.has(field.fieldId) && stale(field.fieldId))
      ) {
        // The board restarts at its first group. Keep a later column's draft in the panel.
        setEditor((current) => (current?.column ? { operation: current.operation } : current));
        setVisualEpoch((value) => value + 1);
      } else setVisualChanged((value) => value + 1);
      return;
    }
    // A page's cursor is a value of its sort field, so a change to that field starts again from the first page.
    let { query: next, previous: history } = currentQuery.current;
    if (next.after && next.sort && stale(next.sort.fieldId)) {
      next = { ...next, after: null };
      history = [];
      currentQuery.current = { query: next, previous: history };
      setQuery(next);
      setPrevious([]);
    }
    // This read shows the records of the answer that brought the rules, so that answer needs no other.
    if (!sameRead) loadedVersion.current = props.recordsVersion;
    if (page === null) void load(next, history);
    else if (!sameRead) void reread(`dohc could not load ${table?.name ?? "this Collection"}.`);
  }, [contractKey]);
  // The panel's new record's operation, by id in the rules now. Gone, the panel keeps what was typed but can't save it.
  const formOperation =
    (editor &&
      operations.find((operation) => operation.operationId === editor.operation.operationId)) ||
    null;
  const form: FormField[] =
    !editor || !table
      ? []
      : (() => {
          const allowed = (formOperation ?? editor.operation).fieldIds;
          const current = (fieldId: string) =>
            allowed.includes(fieldId)
              ? table.fields.find((field) => field.fieldId === fieldId)
              : undefined;
          const ids = table.fields
            .filter((field) => allowed.includes(field.fieldId) && field.type !== "vector")
            .map((field) => field.fieldId);
          // A value typed into a field the rules then dropped stays in the panel until the person clears it.
          ids.push(...Object.keys(draft).filter((fieldId) => !ids.includes(fieldId)));
          return ids.flatMap((fieldId) => {
            const field = current(fieldId),
              typed = draft[fieldId];
            if (!typed) return field ? [{ field, value: initialValue(field), changed: false }] : [];
            const changed = cannotTake(typed.under, field, typed.value);
            // A value emptied under a field's old definition is empty in the new one's own way, such as null for a number.
            const value =
              field &&
              !changed &&
              isEmptyValue(typed.value) &&
              fieldShape(field) !== fieldShape(typed.under)
                ? emptyValue(field)
                : typed.value;
            return field || changed ? [{ field: field ?? typed.under, value, changed }] : [];
          });
        })();
  const typed = form.some(
    ({ field, value, changed }) =>
      draft[field.fieldId] !== undefined &&
      (changed || JSON.stringify(value) !== JSON.stringify(initialValue(field))),
  );
  // One whose change is with the queue is not kept: the queue has the change, and reports how it ended.
  const kept = useKeptRecords(pinned ? null : queue, (untouched) =>
    editor &&
    awaitingRef.current === null &&
    (untouched ||
      (typed && (!editor.column || Object.keys(draft).some((id) => id !== editor.column))))
      ? { operation: editor.operation, draft: { ...draft } }
      : null,
  );
  useFieldRemovalBlocker(() => !!(kept.any() || editor || pendingResources.current.size));
  useLayoutEffect(() => {
    if (editor || (visual ? visualRefresh === 0 || visualBusy : page === null)) return;
    const next = kept.next();
    if (!next) return;
    // Fields that changed while the page was closed flag their values, as for a change while it is open.
    setDraft(next.draft);
    setInvalid({});
    setEditor({ operation: next.operation });
  }, [page, visual, visualRefresh, visualBusy, editor]);
  const shownViewId = useRef<string | null>(null);
  useEffect(() => {
    const view = selectedView,
      viewId = JSON.stringify([view?.viewId, view?.kind]),
      sameView = shownViewId.current === viewId,
      search = view?.search ?? "";
    shownViewId.current = viewId;
    setQueryView(activeViewKey);
    // Another search, filter or sort of the same view keeps its rows until the new ones arrive, and letters typed since.
    if (!sameView) setPage(null);
    if (!sameView || !unsent.current) showSearch(search);
    const next = { after: null, search, filters: view?.filters, sort: view?.sort ?? undefined };
    const last = sameView || visual || !read ? null : (keptRows?.find(rowsKey(next)) ?? null);
    setLastPage(last);
    // The rows show with the search, filters and sort they were read with, and they are the first ones.
    if (last) {
      setQuery(next);
      setPrevious([]);
    }
    void load(next, [], sameView && placement !== undefined);
  }, [activeViewKey]);
  useEffect(() => {
    if (loadedVersion.current === props.recordsVersion || busy || editor || resourceBusy) return;
    loadedVersion.current = props.recordsVersion;
    void load(currentQuery.current.query, currentQuery.current.previous);
  }, [props.recordsVersion, editor, resourceBusy, busy]);
  /**
   * Reads the shown page again in place: no loading line, nothing disabled,
   * and an open record stays open, with its new values. A later read
   * supersedes it, and one that fails keeps what the page shows, which
   * Refresh reads again. It never starts while a full read holds the page,
   * since superseding that one would leave the page busy.
   *
   * After a change to the fields, or to records by this page, the page's
   * last read is stale, so a failure is reported in `failure`'s words, as a
   * load's is. A server that refused only for being asked too often said
   * nothing of the records, so the page keeps those read under the rules
   * in force and reads again soon.
   */
  async function reread(failure?: string): Promise<void> {
    if (!read || !alive.current || locked.current) return;
    cancelReadAgain();
    readActive.current?.abort();
    const abort = new AbortController();
    readActive.current = abort;
    const mine = ++sequence.current,
      recordAtStart = latestLookup.current?.row,
      { query: next, previous: history } = currentQuery.current,
      shows = view.readStarted(),
      since = keptRows?.start() ?? 0;
    try {
      const asked = request(read, pageInput(next), crypto.randomUUID());
      const response = await invoke(asked, abort.signal);
      if (sequence.current !== mine) return;
      const lookup = latestLookup.current;
      const overlap =
        lookup && (lookup.row !== recordAtStart || readingOpenKey.current === lookup.key);
      const loaded = reconcile(
        readRows(response, read.fieldIds, mine),
        overlap ? lookup?.row : undefined,
      );
      // A pending app edit need not have opened a panel yet.
      if (lookup && !lookup.row) lookup.page = loaded;
      nowShows(asked, response, JSON.stringify(asked.input));
      setPage(loaded);
      underOldRules.current = false;
      keepRows(next, loaded, since);
      setPageReadVersion((value) => value + 1);
      settle();
      // Leave an overlapping lookup in charge only of its own row. If
      // both reads have answered, the higher version wins in both places.
      if (
        !overlap ||
        lookup.key !== openKeyRef.current ||
        (lookup.row && loaded.rows.some((row) => row.id === lookup.row?.id))
      )
        showOpenRecord(loaded.rows);
      showRead(response.copy?.offline ? -1 : shows, loaded.rows);
    } catch (cause) {
      // Otherwise nothing to say: the change happened elsewhere, and the page still shows its last read.
      if (failure === undefined || sequence.current !== mine) return;
      if (page !== null && !underOldRules.current && isDatasetRateLimited(cause)) {
        readAgain.current = setTimeout(() => {
          readAgain.current = undefined;
          void rereadNow.current(failure);
        }, READ_AGAIN_MS);
        return;
      }
      setPage(null);
      setDetails(null);
      failLoad(failure, cause, () => {
        if (alive.current) void load(next, history);
      });
    } finally {
      if (readActive.current === abort) readActive.current = null;
    }
  }
  // The rules may change while a read waits, so it runs as the page is then.
  const rereadNow = useRef(reread);
  rereadNow.current = reread;
  /**
   * The open record shows what a read found of it. One the read left out, as
   * a Calendar record moved to another month or a record on another page, is
   * read by its key, and one that is gone says so instead of showing its old
   * values.
   */
  function showOpenRecord(rows: readonly TransactionalRow[]): void {
    const key = openKeyRef.current;
    if (key === null) return;
    // This read is newer than a by-key read still in flight, which then changes nothing.
    openRecordRead.current?.abort();
    const lookup = pendingLookupRef.current;
    if (key.startsWith(FIELD_LOOKUP_PREFIX) && lookup?.kind === "field") {
      const matched = rows.find((row) => row.values[lookup.fieldId] === lookup.value);
      if (matched) {
        openPanel(matched, lookup);
        return;
      }
      void readOpenRecord(key, lookup);
      return;
    }
    const found = rows.find((row) => JSON.stringify(row.id) === key);
    if (!found) {
      void readOpenRecord(key, lookup);
      return;
    }
    setPendingLookup(null);
    setDetails(found);
    setDetailsUnavailable(null);
  }
  /**
   * Tells the queue the page shows a read's records, which ends the time of confirmed values on their
   * cells. An open record the read left out has no row to show them, so it takes them first, with the
   * version its receipt gave. `shows`: what the queue gave when the read started, or -1 for an offline
   * copy, which can be older than those values.
   */
  function showRead(shows: number, rows: readonly TransactionalRow[]): void {
    const key = openKeyRef.current;
    const shown = detailsRef.current;
    if (
      key !== null &&
      shown !== null &&
      JSON.stringify(shown.id) === key &&
      !rows.some((row) => JSON.stringify(row.id) === key)
    ) {
      // The version moves on from the one this copy of the record showed, by the receipts that follow it.
      const { values, version } = view.confirmed(shows, key, shown.version);
      if (version !== shown.version || Object.keys(values).length > 0) {
        setDetails((last) =>
          last && JSON.stringify(last.id) === key
            ? {
                ...last,
                version: last.version === shown.version ? version : last.version,
                values: { ...last.values, ...values },
              }
            : last,
        );
      }
    }
    view.readShown(shows, rows);
    shownRead.current = shows;
  }
  // A read that finds a record by this field and shows all the table shows: the table's own read if it can.
  const findReadWith = (fieldId: string | undefined) =>
    fieldId === undefined
      ? undefined
      : read?.fieldIds.includes(fieldId)
        ? read
        : operations.find(
            (op) =>
              op.kind === "read" &&
              op.readOnly &&
              op.fieldIds.includes(fieldId) &&
              fields.every((field) => op.fieldIds.includes(field.fieldId)),
          );
  async function readOpenRecord(
    key: string,
    lookup: TransactionalRecordLookup | null = null,
  ): Promise<void> {
    if (!read || !alive.current || locked.current) return;
    const resolvingField = key.startsWith(FIELD_LOOKUP_PREFIX) && lookup?.kind === "field";
    let filterFieldId: string | undefined;
    let filterValue: string | number | undefined;
    let lookupOp: DatasetOperation | undefined;
    if (resolvingField) {
      filterFieldId = lookup.fieldId;
      filterValue = lookup.value;
      lookupOp = findReadWith(filterFieldId);
    } else {
      let id: unknown;
      try {
        id = JSON.parse(key);
      } catch {}
      if (typeof id !== "string" && typeof id !== "number") {
        setPendingLookup(null);
        setDetailsUnavailable({ id: key, text: "This record is no longer in this Collection." });
        return;
      }
      const pkOp = findReadWith(table?.primaryKeyFieldId);
      const remembered = rememberedFieldLookups.get(
        fieldLookupScopeKey(workspaceId, dataset.datasetId, tableId, key),
      );
      if (pkOp && table?.primaryKeyFieldId) {
        filterFieldId = table.primaryKeyFieldId;
        filterValue = id;
        lookupOp = pkOp;
      } else if (remembered) {
        filterFieldId = remembered.fieldId;
        filterValue = remembered.value;
        lookupOp = findReadWith(filterFieldId);
      }
    }
    if (filterFieldId === undefined || filterValue === undefined || !lookupOp) {
      setPendingLookup(null);
      setDetailsUnavailable({
        id: key,
        text: "This record is no longer in this view. Close it, then search for it.",
      });
      return;
    }
    const abort = new AbortController();
    openRecordRead.current = abort;
    const { remember, fallback, finish } = beginLookup(key);
    const matches = (row: TransactionalRow) =>
      resolvingField ? row.values[lookup.fieldId] === lookup.value : JSON.stringify(row.id) === key;
    readingOpenKey.current = key;
    // A lookup and a background read can both finish. A successful page
    // refresh reconciles the open record in showOpenRecord.
    const current = () =>
      openRecordRead.current === abort && !abort.signal.aborted && openKeyRef.current === key;
    try {
      const asked = request(
        lookupOp,
        { limit: 1, filters: [{ fieldId: filterFieldId, value: filterValue }] },
        crypto.randomUUID(),
      );
      const response = await invoke(asked, abort.signal);
      if (!current()) return;
      const rowsFound = parsePage(response.result, lookupOp.fieldIds).rows;
      nowShows(asked, response);
      let found = rowsFound.find(matches);
      setPendingLookup(null);
      if (!found) {
        setDetailsUnavailable({ id: key, text: "This record is no longer in this Collection." });
        return;
      }
      found = remember(found);
      if (resolvingField) {
        const realKey = JSON.stringify(found.id);
        rememberFieldLookup(
          fieldLookupScopeKey(workspaceId, dataset.datasetId, tableId, realKey),
          lookup,
        );
        recordPanel.open(realKey, () => {
          setDetails(found);
          setDetailsUnavailable(null);
        });
      } else {
        const scopeKey = fieldLookupScopeKey(workspaceId, dataset.datasetId, tableId, key);
        const remembered = rememberedFieldLookups.get(scopeKey);
        if (remembered) {
          const nextValue = found.values[remembered.fieldId];
          if (typeof nextValue === "string" || typeof nextValue === "number") {
            rememberFieldLookup(scopeKey, { ...remembered, value: nextValue });
          }
        }
        setDetails(found);
        setDetailsUnavailable(null);
      }
    } catch {
      if (current()) {
        setPendingLookup(null);
        const visible = fallback(matches);
        if (visible) openPanel(remember(visible), resolvingField ? lookup : null);
        else if (detailsRef.current === null)
          setDetailsUnavailable({
            id: key,
            text: "dohc could not read this record. Close it, then open it again.",
          });
      }
    } finally {
      finish();
      if (openRecordRead.current === abort) readingOpenKey.current = null;
    }
  }
  // The open record's panel: which record it shows, by its key, and where focus goes.
  // History or the ⚡ panel, whichever is open, has the side panel's place before a record takes it.
  const otherPanel = props.history?.open ? props.history : props.automations;
  const recordPanel = useRecordPanel({
    otherPanel,
    onClose: () => {
      openRecordRead.current?.abort();
      setDetails(null);
      setDetailsUnavailable(null);
      setPendingLookup(null);
    },
  });
  const { openKey, openKeyRef, otherPanelOpen } = recordPanel,
    closePanel = recordPanel.close;
  function openPanel(
    row: TransactionalRow,
    fieldLookup: Extract<TransactionalRecordLookup, { kind: "field" }> | null = null,
    then?: () => void,
  ): void {
    const key = JSON.stringify(row.id);
    if (fieldLookup) {
      rememberFieldLookup(
        fieldLookupScopeKey(workspaceId, dataset.datasetId, tableId, key),
        fieldLookup,
      );
    }
    setPendingLookup(null);
    recordPanel.open(key, (changed) => {
      setDetails(row);
      setDetailsUnavailable(null);
      // A by-key read of the record this one replaces changes nothing now.
      if (changed) openRecordRead.current?.abort();
      then?.();
    });
  }
  // What changed elsewhere waits for a full read in flight to end, then shows in place. The lock is
  // read now, not from this render, since a read the effect above started in this same commit has taken it.
  useEffect(() => {
    if (
      changedVersion.current === props.recordsChanged ||
      busy ||
      visualBusy ||
      resourceBusy ||
      locked.current
    )
      return;
    changedVersion.current = props.recordsChanged;
    if (visual) setVisualChanged((value) => value + 1);
    // A read that waits for the server shows this too, and clears the list if access is lost.
    else if (readAgain.current === undefined) void reread();
  }, [props.recordsChanged, busy, visualBusy, resourceBusy]);
  // A read the queue asked for while another read held the page, which runs once that one ends.
  const readWanted = useRef(false);
  /** The queue's changes are confirmed or refused, so the page reads its records again in place, with nothing disabled. */
  function readForQueue(): void {
    if (!alive.current) return;
    if (locked.current || visualBusy) {
      readWanted.current = true;
      return;
    }
    readWanted.current = false;
    if (visual) setVisualChanged((value) => value + 1);
    // A read that waits for the server shows this change too.
    else if (readAgain.current === undefined)
      void reread(`dohc could not load ${table?.name ?? "this Collection"}.`);
  }
  useEffect(() => {
    if (readWanted.current && !busy && !visualBusy) readForQueue();
  }, [busy, visualBusy]);
  // The reads a board or calendar made since it last showed records. The earliest tells the queue which changes they show.
  const visualRead = useRef(Number.POSITIVE_INFINITY);

  function closeEditor(): void {
    setEditor(null);
    setInvalid({});
    setFormRefusal(null);
    awaitingRef.current = null;
    setAwaiting(null);
    // An upload of the record that is gone holds nothing more.
    pendingResources.current.clear();
    setResourceBusy(false);
  }
  /**
   * Text still in an editor of the new record when the editor went, neither saved nor cancelled. While the page
   * is open it goes into the record as a value. Once the page has closed, as with its tab or its workspace, it
   * goes into the record the page keeps. Text its field cannot take is kept as the text, with its field, which
   * Create record then points at.
   */
  function keepDraftText(left: TableAbandonedDraft): void {
    const field = table?.fields.find((entry) => entry.fieldId === left.field);
    if (!field) return;
    const value = leftValue(left);
    if (alive.current) {
      changeDraft(field.fieldId, value);
      return;
    }
    kept.add(field.fieldId, { value, under: field });
  }
  const leftInDraft = useRef(keepDraftText);
  leftInDraft.current = keepDraftText;
  function changeDraft(fieldId: string, value: AppBackendJson): void {
    const field = table?.fields.find((entry) => entry.fieldId === fieldId);
    if (!field) return;
    setDraft((current) => ({ ...current, [fieldId]: { value, under: field } }));
    setInvalid((current) =>
      current[fieldId] === undefined
        ? current
        : Object.fromEntries(Object.entries(current).filter(([id]) => id !== fieldId)),
    );
  }
  function clearValue(fieldId: string): void {
    // The control that cleared the value goes with it, so the panel takes focus.
    draftPanel.current?.focus({ preventScroll: true });
    setDraft((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => id !== fieldId)),
    );
    setInvalid((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => id !== fieldId)),
    );
  }
  /** The host confirmed a change. The table shows it once a read does. */
  function confirmed(write: QueuedWrite, receipt: AppBackendJson): void {
    // All pages hear every receipt in the table. A pin only offers Undo for its own record.
    if (pinned && write.record?.id !== pinned.id) return;
    // The read that leaves a deleted record out may have to wait for a share's server.
    if (write.kind === "delete" && !props.owner && write.record) {
      const { key } = write.record;
      deleted.current.set(key, sequence.current);
      setPage(
        (current) =>
          current && {
            ...current,
            rows: current.rows.filter((row) => JSON.stringify(row.id) !== key),
          },
      );
    }
    // Undo holds only under the rules its edit ran under.
    const current =
      write.request?.revision === dataset.revision &&
      write.request.revisionSha256 === dataset.revisionSha256;
    const reversal = current
      ? undoFromReceipt(
          write,
          operations.find((operation) => operation.operationId === write.operationId),
          receipt,
        )
      : null;
    setUndo(reversal);
    // An Undo pressed while this edit saved runs now, before anything the person did after the press. A list that
    // lost its records or its connection since then takes no change, so it forgets the press.
    if (reversal && write.undoNext?.from === view && !offline && failure === null)
      reverse(reversal, write.undoNext.order);
    if (awaitingRef.current === write.id) closeEditor();
    // A new row made the record. The page reads its records next, and the table then says whether a row on screen shows it.
    const made = rowCreates.current.get(write.id);
    const key = rowCreates.current.delete(write.id) ? receiptKey(receipt) : null;
    if (key === null) return;
    rowMade.current.push({ key, at: offline ? -1 : view.readStarted() });
    made?.(key);
  }
  /**
   * A change went unsaved. A new row's create is the queue's from the moment the row hands it over, so the
   * queue keeps what it held in the page's list, with why. A new record comes back for typing in the panel
   * that sent it only when the Collection did not run its create and no answer of it was ever missing: one it
   * refused at the first try, or one never sent. A create that was sent and not refused may have run, and so
   * may one whose answer was once missing, whatever a later try answers. Such a record is never put where it
   * can be sent again under a new key: its panel goes, and the queue keeps what it held in the page's list.
   * The same goes for one the queue lists, which it keeps on this computer until the person lets go of it there.
   */
  function dropped(write: QueuedWrite, reason: string, refused: boolean, listed: boolean): boolean {
    if (pinned) return false;
    if (rowCreates.current.delete(write.id)) return false;
    if (listed) {
      if (awaitingRef.current === write.id) closeEditor();
      return false;
    }
    const typable = (refused || !write.request) && !write.doubted;
    if (awaitingRef.current !== write.id) {
      // A new record the Collection refused, with no panel left to show it, opens in the panel with what was typed and why, while the panel holds no other.
      // The ⚡ panel or History holds the side panel while it is open, and the ⚡ panel may hold a draft of its own, so the record stays in the page's list then.
      if (
        !typable ||
        !refused ||
        write.kind !== "create" ||
        editor !== null ||
        !create ||
        !canCreate ||
        otherPanelOpen
      )
        return false;
      trigger.current = null;
      setDraft({ ...write.values });
      setInvalid({});
      setFormRefusal(reason);
      setEditor({ operation: create });
      return true;
    }
    if (!typable) {
      closeEditor();
      return false;
    }
    awaitingRef.current = null;
    setAwaiting(null);
    setFormRefusal(reason);
    return true;
  }
  /** A change went offline, was unconfirmed or someone let go of it. A panel that sent it closes, and the page lists one the queue still has. */
  function unconfirmed(write: QueuedWrite): void {
    if (awaitingRef.current === write.id) closeEditor();
  }
  /**
   * Keeps what a new row held and dohc did not save where the person can copy it: a notice of this workspace's
   * shell while the window shows the workspace, and once it shows another, the list of unsaved Collection
   * changes, which outlives the shell and keeps entries by workspace. `text`: what an editor held that its
   * field cannot take, kept under its field.
   */
  function keepUnsaved(
    words: string,
    values: Readonly<Record<string, CollectionValue>>,
    text?: { field: string; text: string },
  ): void {
    if (create && rowLeft()) {
      const typed = Object.entries({ ...values, ...(text ? { [text.field]: text.text } : {}) });
      const draft = Object.fromEntries(
        typed.flatMap(([fieldId, value]) => {
          const under = knownFields.current.get(fieldId),
            json = jsonValue(value);
          return under && json !== undefined ? [[fieldId, { value: json, under }]] : [];
        }),
      );
      return kept.keep({ operation: create, draft });
    }
    const named = (fieldId: string) => knownFields.current.get(fieldId)?.name ?? fieldId;
    const shown: Record<string, CollectionValue> = Object.fromEntries(
      Object.entries(values).map(([fieldId, value]) => [named(fieldId), value]),
    );
    if (text) shown[named(text.field)] = text.text;
    const collection = table?.name ?? dataset.name;
    keepTyped(queue.account, { workspaceId, collection, words, values: shown });
  }
  /**
   * The table went with a row half typed, as its account left or while the page can't tell whether the Collection
   * is still there. The row opens in the panel again and nothing is created. Any other table that closes saves its row.
   */
  function rowLeft(): boolean {
    return !tableSide.current && (listAccount().phase === "closing" || unsure.current);
  }
  /**
   * Saves the table's new row: one create with every value typed in it, and
   * a new record's default in each field left alone. A value that stops the
   * save is answered to the table, and nothing is sent. Otherwise the create
   * is the queue's, and the row is gone.
   */
  const saveRow = useRef<TableNewRecord["save"]>(() => undefined);
  saveRow.current = (values, made) => {
    // The page stopped taking new records as its table closed, so what the row held is kept where the window can still show it.
    if (!create || !table) {
      refused({});
      return keepUnsaved(
        collectionChangeShell(workspaceId)
          ? `dohc did not create a record in ${table?.name ?? "this Collection"}. ${RULES_DISALLOW}`
          : `dohc did not create this record. ${RULES_DISALLOW}`,
        values,
      );
    }
    if (rowLeft()) return keepUnsaved("", values);
    // The table gives a value back as soon as the create stops taking its field and the row takes typing. One can
    // still reach a save, as from an editor that was open over the row when the rules changed. It is never sent
    // and never dropped in silence: it is kept where the person can copy it, and the rest is saved.
    const stray = Object.fromEntries(
      Object.entries(values).filter(
        ([fieldId, value]) =>
          !create.fieldIds.includes(fieldId) && !isEmptyValue(jsonValue(value) ?? null),
      ),
    );
    if (Object.keys(stray).length > 0)
      keepUnsaved(
        `dohc did not save part of the new record, because a new record in ${table.name} no longer takes it.`,
        stray,
      );
    const typed: Record<string, Typed> = {};
    for (const field of createFields) {
      // The row's cells show each field's default, so what they hold is what is sent: a default left alone, and an
      // explicit empty value where the person cleared one. A field the row does not show takes its default.
      const given = Object.hasOwn(values, field.fieldId)
        ? jsonValue(values[field.fieldId] ?? null)
        : initialValue(field);
      const problem =
        given === undefined
          ? `Enter a value ${field.name} can take.`
          : inputProblem(field, given, dataset);
      if (given === undefined || problem !== null)
        return { field: field.fieldId, reason: problem ?? "" };
      typed[field.fieldId] = { value: given, under: field };
    }
    // The create is known as a row's from before it is queued, since the queue can answer as it takes the change.
    rowCreates.current.set(queue.nextWrite, made);
    enqueueCreate(create.operationId, typed);
  };
  function enqueueCreate(operationId: string, values: Record<string, Typed>) {
    queue.enqueue(
      { kind: "create", record: null, operationId, values, label: "Created a record" },
      view,
    );
  }
  function submitEditor(repeat = false): void {
    if (!editor || awaitingRef.current !== null) return;
    if (!formOperation) return;
    // An editor that holds a value it has not saved keeps the panel and takes focus, as in the table.
    const unsaved = draftPanel.current?.querySelector<HTMLElement>(
      "[data-cell-editor] [data-unsaved]",
    );
    if (unsaved) {
      refuse(unsaved);
      return unsaved.focus();
    }
    // A value its field can no longer take is never sent: Create record points at the first one instead.
    if (form.some((entry) => entry.changed)) {
      focusInvalid.current = true;
      setInvalid((current) => ({ ...current }));
      return refused({});
    }
    const problems = form.flatMap(({ field, value }) => {
      const problem = inputProblem(field, value, dataset);
      return problem ? [[field.fieldId, problem] as const] : [];
    });
    if (problems.length > 0) {
      focusInvalid.current = true;
      setInvalid(Object.fromEntries(problems));
      return refused({});
    }
    setFormRefusal(null);
    const values: Record<string, Typed> = Object.fromEntries(
      form.map(({ field, value }) => [field.fieldId, { value, under: field }]),
    );
    // Nothing answers until the server is back, or the person signed in again.
    if (canQueueOffline || expired || repeat) {
      enqueueCreate(formOperation.operationId, values);
      if (repeat && editor.column) setDraft({ [editor.column]: values[editor.column]! });
      else closeEditor();
      return;
    }
    // The panel waits from before the change is queued, since the queue can answer as it takes the change.
    awaitingRef.current = queue.nextWrite;
    setAwaiting(queue.nextWrite);
    enqueueCreate(formOperation.operationId, values);
  }
  // One confirmation at a time: a second press while the shell asks does nothing.
  const asking = useRef(false);
  async function deleteRecord(row: TransactionalRow): Promise<void> {
    if (!remove || !confirmDelete || asking.current) return;
    asking.current = true;
    try {
      const confirmed = await confirmDelete(row);
      if (!alive.current || !confirmed) return;
      // The record's row goes with it, so focus goes to the table.
      if (openKeyRef.current === JSON.stringify(row.id)) closePanel("table");
      // The deletion follows the record's changes still queued, at the version they leave it.
      queue.enqueue(
        {
          kind: "delete",
          record: row,
          name: recordLabel(row, fields),
          operationId: remove.operationId,
          label: "Deleted the record",
        },
        view,
      );
    } catch (cause) {
      if (alive.current) onError("dohc could not confirm deletion.", cause, null);
    } finally {
      asking.current = false;
    }
  }
  function undoLast(): void {
    if (undo) reverse(undo);
  }
  /** `order`: the place of an Undo pressed while its edit saved. */
  function reverse(last: Undo, order?: number): void {
    if (!table) return;
    const values: Record<string, Typed> = {};
    for (const [fieldId, value] of Object.entries(last.values)) {
      const field = table.fields.find((entry) => entry.fieldId === fieldId);
      if (field) values[fieldId] = { value, under: field };
    }
    queue.retire(last.writeId);
    queue.enqueue(
      {
        kind: "edit",
        undo: true,
        undoOf: last.undoOf,
        undoRevisionSha256: last.undoRevisionSha256,
        order,
        record: { id: last.id, version: last.version },
        name: last.name,
        operationId: last.operation.operationId,
        values,
        label: "Reversed the last edit",
      },
      view,
    );
  }
  // The panel's new record's change, while its host has not answered.
  const sent = awaiting === null ? undefined : queue.find(awaiting);
  // A full read, a view opening, or an upload holds the page's own controls. A change waiting to be confirmed never does.
  const disabled = busy || visualBusy || resourceBusy;
  // The page's own controls wait for a read or a new record open in the panel.
  const paused = disabled || editor !== null;
  function submitSearch(text: string): void {
    if (paused || locked.current) {
      unsent.current = { text, due: true };
      return;
    }
    unsent.current = null;
    // A placement's own filters and sort can be newer than the last read's.
    if (placement) placement.change({ ...placement.value, search: text });
    else changeQuery({ ...query, after: null, search: text });
  }
  useEffect(() => {
    if (!paused && unsent.current?.due) submitSearch(unsent.current.text);
  }, [paused]);
  // A box that is hidden or disabled drops its own send, so the page sends the letters left in it.
  const searchOpen = editor === null && (!widget || toolsOpen);
  useEffect(() => {
    if (!searchOpen && unsent.current) submitSearch(unsent.current.text);
  }, [searchOpen]);
  // The new record's fields wait for a read, and while its change is with the host. An upload does not hold them,
  // so the file's own editor can still stop it.
  const draftLocked = busy || visualBusy || sent !== undefined;
  // Its buttons wait for an upload too: Create record would go without the file, and Cancel would drop it.
  const formDisabled = draftLocked || resourceBusy;
  // Records that could not load take no changes until a read shows them; Search and Refresh still read again.
  const writeDisabled = disabled || failure !== null;
  // ⌘Z and Edit > Undo among the records run Undo last edit while it is offered. While the last edit still saves,
  // they wait for it, unless they were pressed in an open editor.
  undoByKey.current = () => {
    if (offline || writeDisabled) return false;
    if (queue.size > 0)
      return (
        !pinned &&
        !document.activeElement?.closest("[data-cell-editor]") &&
        queue.undoOnceSaved(view)
      );
    if (!undo) return false;
    undoLast();
    return true;
  };
  // A new record that leaves the panel returns focus to its opener once that is enabled again, unless the person has moved on.
  const returningFocus = useRef(false);
  useLayoutEffect(() => {
    if (editor) {
      returningFocus.current = true;
      return;
    }
    if (!returningFocus.current) return;
    const target = trigger.current?.isConnected ? trigger.current : null;
    if (target?.matches(":disabled")) return;
    returningFocus.current = false;
    if (document.activeElement === null || document.activeElement === document.body)
      target?.focus();
  }, [editor, writeDisabled]);
  // Pressing Create record with a wrong field moves focus to the first one.
  useLayoutEffect(() => {
    if (!focusInvalid.current) return;
    focusInvalid.current = false;
    draftPanel.current
      ?.querySelector<HTMLElement>(
        '[data-invalid] [data-property-value] button, [data-invalid] [data-property-value] input, [aria-invalid="true"]',
      )
      ?.focus();
  }, [invalid]);

  const buttonNames = props.buttons?.fields ?? NO_BUTTONS;
  const fieldKey = useMemo(() => JSON.stringify(fields), [fields]);
  const buttonKey = useMemo(() => JSON.stringify(buttonNames), [buttonNames]);
  const schema = useMemo(() => tableSchema(fields, buttonNames), [fieldKey, buttonKey]);
  const searchable = useMemo(() => filterFields(fields), [fieldKey]);
  const columnToolsKey = useMemo(
    () => JSON.stringify([activeViewKey, contractKey]),
    [activeViewKey, contractKey],
  );
  const tools = useColumnTools(columnToolsKey, searchable, disabled || editor !== null);
  const { records, rows: drawnRows } = useMemo(
    () => tableRecords(drawn?.rows ?? [], fields),
    [drawn, fieldKey],
  );
  const rows = page ? drawnRows : NO_ROWS;
  const currentValuesByRecord = useMemo(() => {
    const map = new Map<string, Readonly<Record<string, AppBackendJson>>>();
    if (page) {
      for (const row of page.rows) map.set(JSON.stringify(row.id), row.values);
    }
    return map;
  }, [page]);
  const hasWorkspaceSession = useShownWorkspaceId() !== null;
  const changeMarksEnabled = Boolean(
    hasWorkspaceSession && props.owner && !offline && props.datasetPath,
  );
  const [changeMarksStore, setChangeMarksStore] = useState<TableChangeMarks | undefined>(undefined);
  const transactionalChangeMarks = changeMarksEnabled ? changeMarksStore : undefined;
  const changeMarksReader =
    changeMarksEnabled && props.datasetPath ? (
      <TransactionalChangeMarksReader
        workspaceId={workspaceId}
        datasetPath={props.datasetPath}
        datasetId={dataset.datasetId}
        tableId={tableId}
        operations={dataset.operations}
        refreshKey={props.historyVersion ?? 0}
        currentValuesByRecord={currentValuesByRecord}
        onOpenHistory={props.history?.onOpen}
        onError={onError}
        onSettled={props.onSettled}
        onStore={setChangeMarksStore}
      />
    ) : null;
  // The records new rows made that the table has no row for get one notice, once a read that started after the
  // last of them shows its records. The queue reads when it has nothing more to send, so a burst of rows gets one.
  useEffect(() => {
    if (rowMade.current.length === 0 || rowMade.current.some((made) => made.at > shownRead.current))
      return;
    const side = tableSide.current;
    const unseen = rowMade.current
      .splice(0)
      .filter((made) => side !== null && !side.shows(made.key)).length;
    if (unseen > 0)
      props.onNotice?.(
        unseen === 1
          ? "Created 1 record. It is not shown in this view."
          : `Created ${unseen} records. They are not shown in this view.`,
      );
  }, [records]);
  const { editableIds, editableKey } = useMemo(() => {
    const ids = fields
      .filter((field) => editOperation(field.fieldId) !== undefined && canInput(field))
      .map((field) => field.fieldId);
    return { editableIds: ids, editableKey: JSON.stringify(ids) };
  }, [fields, operations, offline, hasUploadFile, hasResolveRelation]);
  const live = useRef<Live | null>(null);
  const names = useMemo(() => {
    const labels = new Map<string, string>([
      ...fields.map((field) => [field.fieldId, field.name] as const),
      ...buttonNames.map((name) => [buttonColumn(name), name] as const),
    ]);
    const sortable = new Set(fields.filter(supportsDatasetSort).map((field) => field.fieldId));
    return {
      fieldLabel: (key: string) => labels.get(key) ?? key,
      canSortField: (field: FieldDefinition) => sortable.has(field.name),
    };
  }, [fieldKey, buttonKey]);
  // The page asks again when it sends, since the rules can change while an editor is open.
  const canEditCell = useMemo(() => {
    const editable = new Set(editableIds);
    return (_record: CollectionRecord, field: FieldDefinition) => editable.has(field.name);
  }, [editableKey]);
  const tableMarks = useMemo(
    () =>
      new Map(
        fields.flatMap((field): Array<[string, TableFieldMark]> => {
          const automations = props.fieldMarks?.get(field.name);
          return automations
            ? [
                [
                  field.fieldId,
                  { icon: <AutomationFieldIcon />, label: automationFieldMarkLabel(automations) },
                ],
              ]
            : [];
        }),
      ),
    [props.fieldMarks, fieldKey],
  );
  const sort = useMemo(
    (): CollectionQuerySort[] =>
      query.sort ? [{ field: query.sort.fieldId, direction: query.sort.direction }] : [],
    [query.sort?.fieldId, query.sort?.direction],
  );
  /**
   * A change to one cell, from the table's editors or the page's own. The
   * table asked before it opened the editor, so the page asks again here.
   * What it can't send stays on the cell with why. `openedOn`: the stored
   * value the person had last seen there when they began. If another is
   * stored now, they never saw what theirs would replace, so theirs stays
   * beside it instead.
   */
  const commitTo = useCallback(
    (
      row: TransactionalRow,
      fieldId: string,
      value: AppBackendJson | undefined,
      openedOn?: AppBackendJson,
      /** Dragged to a value the view shows, which needs no editor for the field. */
      moved = false,
    ): number => {
      const now = live.current,
        recordKey = JSON.stringify(row.id),
        field = now?.fields.find((entry) => entry.fieldId === fieldId);
      if (!now || !field) return queue.skip();
      const name = recordLabel(row, now.fields);
      const shown = view.statuses.get(recordKey, fieldId),
        notSaved = shown?.state === "refused",
        { stored, unseen, seen, version } = view.cell(row, fieldId, openedOn),
        kept = { name, seen, base: version, from: view };
      const hold = (value: AppBackendJson, why: string, conflict?: true) => {
        refused({ recordId: recordKey, fields: [fieldId] });
        return queue.hold(row, field, value, why, conflict ? { ...kept, conflict } : kept);
      };
      // A held draft compares with the record, not with its own text.
      const current =
        (notSaved && !shown.stored ? row.values[fieldId] : cellValue(shown, row.values[fieldId])) ??
        null;
      // The same value saves nothing, and takes back a value dohc did not save. One typed again after an Undo stays.
      if (value !== undefined && sameValue(value, current) && !queue.undoes(recordKey, fieldId)) {
        if (notSaved) queue.dismiss(recordKey, fieldId);
        return queue.skip();
      }
      if (value !== undefined && unseen) {
        // The very value that arrived is no change.
        if (sameValue(value, stored)) return queue.skip();
        return hold(value, RECORD_CHANGED, true);
      }
      const operation = now.editOperation(fieldId);
      if (!operation || !(moved || now.editable.has(fieldId)))
        return hold(value ?? null, RULES_DISALLOW);
      if (value === undefined) return hold(null, `Enter a value ${field.name} can take.`);
      const problem = inputProblem(field, value, now.dataset);
      if (problem !== null) return hold(value, problem);
      return queue.enqueue(
        {
          kind: "edit",
          record: { id: row.id, version },
          name,
          operationId: operation.operationId,
          values: { [fieldId]: { value, under: field } },
          label: moved ? "Moved the record" : "Saved the edit",
          ...(seen === undefined ? {} : { seen: { [fieldId]: seen } }),
        },
        view,
      );
    },
    [queue, view, refused],
  );
  const commitCell = useCallback(
    (
      recordKey: string,
      fieldId: string,
      value: AppBackendJson | undefined,
      openedOn?: AppBackendJson,
    ): number => {
      const now = live.current,
        row = now?.rows.get(recordKey);
      // A record that does not exist yet keeps the value, which its create sends.
      if (now && recordKey === NEW_RECORD) now.changeDraft(fieldId, value ?? null);
      else if (row) return commitTo(row, fieldId, value, openedOn);
      else refused({ recordId: recordKey, fields: [fieldId] });
      return queue.skip();
    },
    [queue, commitTo, refused],
  );
  const changeCell = useCallback(
    (change: CollectionCellChange) =>
      commitCell(
        change.recordId,
        change.field,
        jsonValue(change.value),
        change.openedOn === undefined ? undefined : jsonValue(change.openedOn),
      ),
    [commitCell],
  );
  // Each field's definition as the page last had it, so text typed under a field that is gone keeps its name.
  const knownFields = useRef(new Map<string, TransactionalField>());
  for (const field of table?.fields ?? []) knownFields.current.set(field.fieldId, field);
  /**
   * Text typed in a cell whose editor went with its record, its field, or the
   * page, before it was saved. It stays on its cell, or in the page's list
   * once the cell is gone, and is never sent until the person saves it.
   */
  const keepDraft = useCallback(
    (draft: TableAbandonedDraft) => {
      const field = knownFields.current.get(draft.field),
        now = live.current,
        row = now?.rows.get(draft.recordId);
      if (draft.recordId === NEW_RECORD) return leftInDraft.current(draft);
      if (!field) return;
      const shown = view.statuses.get(draft.recordId, draft.field),
        value = draft.picker ? leftValue(draft) : draft.text,
        there = row && (cellValue(shown, row.values[draft.field]) ?? null),
        openedOn = jsonValue(draft.openedOn);
      // What the cell shows already is no change to keep. Choices can read alike and differ.
      if (
        there !== undefined &&
        (draft.picker ? sameValue(value, there) : value === display(there))
      )
        return;
      queue.hold(
        { id: JSON.parse(draft.recordId) as string | number },
        field,
        value,
        EDIT_LEFT_OPEN,
        {
          ...(row && now ? { name: recordLabel(row, now.fields) } : {}),
          from: view,
          seen: openedOn,
          ...(row ? { seen: view.cell(row, draft.field, openedOn).seen, base: row.version } : {}),
        },
      );
    },
    [queue, view],
  );
  const sortTable = useCallback((next: CollectionQuerySort[]) => {
    const now = live.current,
      by = next[0];
    if (!now || now.held) return;
    now.changeQuery({
      ...now.query,
      after: null,
      sort: by ? { fieldId: by.field, direction: by.direction } : undefined,
    });
  }, []);
  const startRow = useCallback(() => tableSide.current?.start(), []);
  const startPanel = useCallback((opener: HTMLElement) => live.current?.openCreate(opener), []);
  const openRecord = useCallback((record: CollectionRecord) => {
    const now = live.current,
      row = now?.rows.get(record.id);
    if (now && row && !now.held) now.openRecord(row);
    // A row no read has shown yet opens as a link to its record does, with what the read finds.
    else if (now && !row) applyFocusRef.current({ lookup: { kind: "key", recordKey: record.id } });
  }, []);
  // A row's menu follows the record panel's available actions.
  const [rowMenu, setRowMenu] = useState<{
    key: string;
    at: { x: number; y: number };
    keyboard: boolean;
  } | null>(null);
  const tableBox = useRef<HTMLDivElement | null>(null);
  const openRowMenu = useCallback(
    (record: CollectionRecord, at: { x: number; y: number }, keyboard: boolean) => {
      const now = live.current;
      if (now && !now.held && now.rows.has(record.id)) setRowMenu({ key: record.id, at, keyboard });
    },
    [],
  );
  // The table's new row, where every field the create operation needs can be typed in a cell: a required field
  // the table does not show, or one with no cell editor, takes the new record to the panel instead.
  const shownIds = useMemo(() => new Set(fields.map((field) => field.fieldId)), [fields]);
  const rowTakes = (field: TransactionalField) =>
    shownIds.has(field.fieldId) && supportsInput(field);
  const needsPanel = createFields.some(
    (field) => field.required && isEmptyValue(initialValue(field)) && !rowTakes(field),
  );
  const { creatableIds, rowDefaults, creatableKey } = useMemo(() => {
    const ids = createFields.filter(rowTakes).map((field) => field.fieldId);
    const defaults = Object.fromEntries(
      createFields
        .filter((field) => rowTakes(field) && field.default !== undefined && field.default !== null)
        .map((field) => [field.fieldId, field.default as CollectionValue]),
    );
    return {
      creatableIds: ids,
      rowDefaults: defaults,
      creatableKey: JSON.stringify([ids, defaults]),
    };
  }, [createFields, shownIds]);
  const claimFirstRow = useRef(placement?.claimFirstRow);
  claimFirstRow.current = placement?.claimFirstRow;
  // Built again only when the fields a new record takes change, so a queued change builds nothing in the table.
  const tableNewRecord = useMemo((): TableNewRecord => {
    const takes = new Set(creatableIds);
    return {
      canEdit: (field) => takes.has(field.name),
      defaults: rowDefaults,
      bind: (side) => {
        tableSide.current = side;
        if (claimFirstRow.current?.()) side.start();
        return () => {
          if (tableSide.current === side) tableSide.current = null;
        };
      },
      save: (values, made) => saveRow.current(values, made),
      // What the row held and did not save is kept in a notice, with all of it in its details. Nothing is created.
      onUnsaved: (row) => {
        const named = (fieldId: string) => knownFields.current.get(fieldId)?.name ?? "removed";
        const shell = collectionChangeShell(workspaceId) !== undefined;
        if (row.why === "closed") {
          const why =
            row.stopped?.reason ?? `Enter a value ${named(row.text?.field ?? "")} can take.`;
          live.current?.keepUnsaved(
            shell
              ? `dohc did not create a record in ${live.current.tableName}. ${why}`
              : `dohc did not create this record. ${why}`,
            row.values,
            row.text,
          );
          return;
        }
        const field = named(Object.keys(row.values)[0] ?? "");
        live.current?.keepUnsaved(
          `dohc did not save what you typed in the ${field} field of the new record. The field changed, or a new record no longer takes it.`,
          row.values,
        );
        return `The ${field} field changed or a new record no longer takes it, so its value was cleared. Check Notices for what you typed.`;
      },
    };
  }, [creatableKey]);
  const nameRecord = useCallback((record: CollectionRecord) => {
    const now = live.current,
      row = now?.rows.get(record.id) ?? now?.drawnRows.get(record.id);
    return now && row ? recordName(row, now.fields) : `record ${record.path}`;
  }, []);
  const buttons = props.buttons;
  const renderButton = useMemo(
    () =>
      buttons &&
      ((field: FieldDefinition, record: CollectionRecord) => {
        const row = live.current?.rows.get(record.id);
        return row ? buttons.render(buttonField(field.name), row) : null;
      }),
    [buttons],
  );
  // A file or a relation is not a kind of value the table knows, so the page draws its cell and its editor.
  // Neither ever opens the table's text editor.
  const relationScope = useMemo(
    () =>
      JSON.stringify([workspaceId, dataset.datasetId, dataset.revision, dataset.revisionSha256]),
    [workspaceId, dataset.datasetId, dataset.revision, dataset.revisionSha256],
  );
  const relationLabelsIdentity = `collection-relation-labels:${dataset.datasetId}:${tableId}`;
  const [relationLabelsState, setRelationLabelsState] = useState<{
    scope: string;
    version: number;
    byField: ReadonlyMap<string, ReadonlyMap<string, string>>;
  }>({ scope: "", version: 0, byField: new Map() });
  const [relationRetry, setRelationRetry] = useState(0);
  const [pageReadVersion, setPageReadVersion] = useState(0);
  const resolveRelationRef = useRef(props.resolveRelation);
  resolveRelationRef.current = props.resolveRelation;
  const relationOnErrorRef = useRef(onError);
  relationOnErrorRef.current = onError;
  const relationOnSettledRef = useRef(props.onSettled);
  relationOnSettledRef.current = props.onSettled;
  const activeRelationLabels =
    relationLabelsState.scope === relationScope ? relationLabelsState.byField : null;
  const admittedRelationRead = (relation: NonNullable<TransactionalField["relation"]>) =>
    dataset.operations.find(
      (operation) =>
        operation.tableId === relation.tableId &&
        operation.kind === "read" &&
        operation.readOnly &&
        operation.fieldIds.includes(relation.fieldId),
    );
  const relationFields = useMemo(() => {
    const byId = new Map<string, TransactionalField>();
    for (const field of [...fields, ...createFields]) {
      if (field.type !== "relation" || field.relation?.datasetId !== dataset.datasetId) continue;
      if (admittedRelationRead(field.relation)) byId.set(field.fieldId, field);
    }
    return [...byId.values()];
  }, [fields, createFields, dataset.datasetId, dataset.operations]);
  async function readLinkedRow(
    operation: DatasetOperation,
    fieldId: string,
    value: string | number,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const response = await invoke(
      request(operation, { limit: 1, filters: [{ fieldId, value }] }, crypto.randomUUID()),
      signal,
    );
    signal.throwIfAborted();
    return (
      parsePage(response.result, operation.fieldIds, 1).rows.find(
        (row) => row.values[fieldId] === value,
      ) ?? null
    );
  }
  const populatedRelationTargets = useMemo(() => {
    const groups = new Map<
      string,
      { representativeFieldId: string; fieldIds: string[]; keys: Set<string | number> }
    >();
    for (const field of relationFields) {
      const relation = field.relation!;
      const targetKey = JSON.stringify([relation.tableId, relation.fieldId]);
      const group = groups.get(targetKey) ?? {
        representativeFieldId: field.fieldId,
        fieldIds: [] as string[],
        keys: new Set<string | number>(),
      };
      const primary =
        dataset.tables.find((table) => table.tableId === relation.tableId)?.primaryKeyFieldId ===
        relation.fieldId;
      const keys = [
        details?.values[field.fieldId],
        draft[field.fieldId]?.value,
        ...(page?.rows ?? []).map((row) => row.values[field.fieldId]),
      ].flatMap((value) => relationValues(value, primary));
      if (!keys.length) continue;
      for (const key of keys) group.keys.add(key);
      group.fieldIds.push(field.fieldId);
      groups.set(targetKey, group);
    }
    return Array.from(groups.values(), (group) => ({ ...group, keys: [...group.keys] }));
  }, [relationFields, page, details, draft, dataset.tables]);
  const relationTargetsKey = useMemo(
    () => JSON.stringify(populatedRelationTargets),
    [populatedRelationTargets],
  );
  useEffect(() => {
    if (offline || !hasResolveRelation || populatedRelationTargets.length === 0) return;
    const resolve = resolveRelationRef.current;
    if (!resolve) return;
    const abort = new AbortController();
    void (async () => {
      const next = new Map<string, ReadonlyMap<string, string>>();
      let failed = false;
      let firstError: unknown = null;
      const names: Parameters<NonNullable<typeof seen>["list"]>[] = [];
      function publish() {
        // Keep snapshots immutable when later lookups fill in more names.
        const byField = new Map([...next].map(([id, labels]) => [id, new Map(labels)]));
        setRelationLabelsState((previous) => ({
          scope: relationScope,
          version: previous.scope === relationScope ? previous.version + 1 : 1,
          byField,
        }));
      }
      await Promise.all(
        populatedRelationTargets.map(async (target) => {
          try {
            const response = await resolve(
              {
                workspaceId,
                datasetId: dataset.datasetId,
                revision: dataset.revision,
                revisionSha256: dataset.revisionSha256,
                fieldId: target.representativeFieldId,
                search: "",
                limit: 100,
              },
              abort.signal,
            );
            if (abort.signal.aborted || !Array.isArray(response.options)) return;
            const map = new Map<string, string>();
            for (const option of response.options) {
              if (
                ((typeof option.value === "string" &&
                  option.value.length > 0 &&
                  option.value.length <= 1024) ||
                  (typeof option.value === "number" && Number.isFinite(option.value))) &&
                typeof option.label === "string" &&
                option.label.length <= 2000
              ) {
                map.set(JSON.stringify(option.value), option.label);
              }
            }
            for (const fieldId of target.fieldIds) next.set(fieldId, map);
            // A picker page is not the whole table. Look up only the missing
            // links, one at a time, using the peek card's exact read.
            if (response.hasMore) {
              const field = relationFields.find(
                (entry) => entry.fieldId === target.representativeFieldId,
              )!;
              const relation = field.relation!;
              const read = admittedRelationRead(relation);
              const table = dataset.tables.find((entry) => entry.tableId === relation.tableId);
              const label = table?.fields.find(
                (entry) =>
                  entry.type === "text" &&
                  entry.fieldId !== relation.fieldId &&
                  read?.fieldIds.includes(entry.fieldId),
              );
              if (read && label) {
                const missing = target.keys.filter((key) => !map.has(JSON.stringify(key)));
                if (missing.length) {
                  publish();
                  for (const key of missing) {
                    const row = await readLinkedRow(read, relation.fieldId, key, abort.signal);
                    const name = row && display(row.values[label.fieldId]);
                    if (name && name.length <= 2000) map.set(JSON.stringify(key), name);
                  }
                }
              }
            }
            if (response.revision === undefined) return;
            // The names the page's records show. Others can come and go without changing it.
            const named = new Set(
              (page?.rows ?? []).flatMap((row) =>
                target.fieldIds.flatMap((id) => row.values[id] ?? []).map((v) => JSON.stringify(v)),
              ),
            );
            const rows = [...map]
              .filter(([id]) => named.has(id))
              .map(([id, name]) => ({ id, name }));
            const operationId = `names:${target.representativeFieldId}`;
            names.push([{ operationId }, { result: { rows }, revision: response.revision }]);
          } catch (cause) {
            if (abort.signal.aborted) return;
            if (!failed) {
              failed = true;
              firstError = cause;
            }
          }
        }),
      );
      if (abort.signal.aborted) return;
      for (const read of names) seenNow.current?.list(...read);
      if (next.size || failed) publish();
      if (failed) {
        relationOnErrorRef.current(
          "dohc could not read related records.",
          firstError,
          () => setRelationRetry((value) => value + 1),
          relationLabelsIdentity,
        );
      } else {
        relationOnSettledRef.current?.(relationLabelsIdentity);
      }
    })();
    return () => {
      abort.abort();
    };
  }, [
    relationScope,
    relationLabelsIdentity,
    relationTargetsKey,
    offline,
    hasResolveRelation,
    props.recordsVersion,
    props.recordsChanged,
    pageReadVersion,
    relationRetry,
  ]);
  const hasReadFile = props.readFile !== undefined;
  const fileHost = useFileViewHost(workspaceId);
  const openInFile = props.owner && !props.onOpenRelatedTable ? fileHost?.openTable : undefined;
  const hasOpenRelatedTable = !!(props.onOpenRelatedTable || openInFile);
  const relationLabelsVersion =
    relationLabelsState.scope === relationScope ? relationLabelsState.version : 0;
  const resourceKey = useMemo(
    () =>
      JSON.stringify([
        editableKey,
        offline,
        hasUploadFile,
        hasReadFile,
        hasResolveRelation,
        props.datasetPath ?? "",
        hasOpenRelatedTable,
        read?.operationId,
        dataset.revision,
        dataset.revisionSha256,
        relationLabelsVersion,
      ]),
    [
      editableKey,
      offline,
      hasUploadFile,
      hasReadFile,
      hasResolveRelation,
      props.datasetPath,
      hasOpenRelatedTable,
      read?.operationId,
      dataset.revision,
      dataset.revisionSha256,
      relationLabelsVersion,
    ],
  );
  const admittedRelations = useMemo(() => {
    const map = new Map<
      string,
      {
        targetTable: TransactionalDatasetDescription["tables"][number];
        targetFieldId: string;
        targetRead: DatasetOperation;
        visibleFields: TransactionalField[];
      }
    >();
    for (const field of fields) {
      if (field.type !== "relation" || field.relation?.datasetId !== dataset.datasetId) continue;
      const relation = field.relation;
      const targetTable = dataset.tables.find(
        (candidate) => candidate.tableId === relation.tableId,
      );
      if (!targetTable) continue;
      const targetRead = admittedRelationRead(relation);
      if (!targetRead) continue;
      map.set(field.fieldId, {
        targetTable,
        targetFieldId: relation.fieldId,
        targetRead,
        visibleFields: targetTable.fields.filter(
          (candidate) =>
            targetRead.fieldIds.includes(candidate.fieldId) && !isGeneratedRecordIdField(candidate),
        ),
      });
    }
    return map;
  }, [fields, dataset.datasetId, dataset.tables, dataset.operations]);
  const resourceCells = (of: readonly TransactionalField[]) =>
    new Map(
      of
        .filter((field) => field.type === "attachment" || field.type === "relation")
        .map((field): [string, TableHostCell] => [
          field.fieldId,
          {
            copyText(record) {
              const now = live.current;
              const labels = now?.relationLabels?.get(field.fieldId);
              if (field.type !== "relation" || !now || !labels) return "";
              const value = cellValue(
                view.statuses.get(record.id, field.fieldId),
                now.rows.get(record.id)?.values[field.fieldId],
              );
              return (Array.isArray(value) ? value : [value])
                .flatMap((id) => {
                  const label = id == null ? undefined : labels.get(JSON.stringify(id));
                  return label && label !== String(id) ? [label] : [];
                })
                .join(", ");
            },
            cell: (record, tabStop) => {
              const now = live.current;
              if (!now) return null;
              // A record that does not exist yet has no file to download, and takes a value in each field its create does.
              const unmade = record.id === NEW_RECORD;
              const status = view.statuses.get(record.id, field.fieldId);
              const value = cellValue(status, now.rows.get(record.id)?.values[field.fieldId]);
              const readFile = now.resources.readFile;
              const shows = (value: AppBackendJson | undefined) => (
                <ResourceCell
                  scope={now.scope}
                  field={field}
                  value={value}
                  relationLabels={now.relationLabels?.get(field.fieldId)}
                  relationPeek={unmade ? undefined : now.relationPeek(field)}
                  unconfirmed={status !== undefined || unmade}
                  editable={unmade || now.editable.has(field.fieldId)}
                  offline={now.offline}
                  tabStop={tabStop}
                  onError={now.onError}
                  download={
                    readFile && typeof value === "string"
                      ? (request, signal) =>
                          readFile(
                            {
                              ...request,
                              read: {
                                operationId: now.read.operationId,
                                fieldId: field.fieldId,
                                input: { limit: 1, filters: [{ fieldId: field.fieldId, value }] },
                              },
                            },
                            signal,
                          )
                      : undefined
                  }
                />
              );
              return showsUnsaved(status) ? (
                <>
                  {shows(value)}
                  <UnsavedValue>{shows(status!.value as AppBackendJson)}</UnsavedValue>
                </>
              ) : (
                shows(value)
              );
            },
            editor: canInput(field)
              ? (record, close) => {
                  const now = live.current;
                  if (!now) return null;
                  const status = view.statuses.get(record.id, field.fieldId);
                  const initial = status
                    ? (status.value as AppBackendJson)
                    : (now.rows.get(record.id)?.values[field.fieldId] ?? emptyValue(field));
                  // A new definition, such as another related table, gets a new editor with nothing it found under the old one.
                  return (
                    <ResourceCellEditor
                      key={fieldShape(field)}
                      scope={now.scope}
                      field={field}
                      initial={initial}
                      seen={seenIn(status, now.rows.get(record.id)?.values[field.fieldId])}
                      relationLabels={now.relationLabels?.get(field.fieldId)}
                      upload={now.resources.uploadFile}
                      resolve={now.resources.resolveRelation}
                      onError={now.onError}
                      onBusy={
                        record.id === NEW_RECORD
                          ? (busy) => live.current?.uploading(field.fieldId, busy)
                          : undefined
                      }
                      onSave={(value, openedOn) => {
                        commitCell(record.id, field.fieldId, value, openedOn);
                      }}
                      onClose={close}
                      refused={status?.state === "refused"}
                      onAbandon={(value, openedOn) =>
                        keepDraft({
                          recordId: record.id,
                          field: field.fieldId,
                          text: display(value),
                          value: value as CollectionValue,
                          picker: true,
                          openedOn: openedOn as CollectionValue,
                        })
                      }
                    />
                  );
                }
              : undefined,
          },
        ]),
    );
  const hostCells = useMemo(() => resourceCells(fields), [fieldKey, resourceKey]);
  const createKey = useMemo(() => JSON.stringify(createFields), [createFields]);
  const draftHostCells = useMemo(() => resourceCells(createFields), [createKey, resourceKey]);
  const layoutViewId = props.placementView?.value.viewId ?? props.activeView?.viewId;
  const tableLayoutKey = useMemo(
    () => JSON.stringify([workspaceId, "data", dataset.datasetId, tableId, layoutViewId]),
    [workspaceId, dataset.datasetId, tableId, layoutViewId],
  );
  // The panel shows the open record's fields as the table shows them, by the same schema, without the Button columns:
  // the record's buttons stand in one row above its fields. The record's name is the panel's heading, not a row.
  const panelSchema = useMemo(() => visualSchema(fields), [fieldKey]);
  const panelRecord = useMemo(() => details && visualRecord(details, fields), [details, fieldKey]);
  const nameFieldId = fields.find((field) => field.type === "text")?.fieldId;
  const nameOmitted = useMemo(
    () => (nameFieldId === undefined ? [] : [nameFieldId]),
    [nameFieldId],
  );
  const applyFocusRef = useRef<
    (focusRequest: Pick<TransactionalRecordFocusRequest, "lookup" | "edit">) => void
  >(() => {});
  // A record an app asks to edit opens once it is found, with its first field that edits focused. One
  // not here, or a read that fails, changes nothing, and focus stays in the app.
  const editAsked = useRef(0),
    [editShown, showEdit] = useState(0);
  async function openToEdit(key: string): Promise<void> {
    const mine = editAsked.current,
      before = openKeyRef.current,
      fieldId = table?.primaryKeyFieldId,
      byKey = findReadWith(fieldId);
    let row = (live.current?.rows ?? rows).get(key);
    if (!row) {
      if (!byKey || !fieldId) return;
      const { remember, fallback, finish } = beginLookup(key);
      const matches = (r: TransactionalRow) => JSON.stringify(r.id) === key;
      try {
        const filters = [{ fieldId, value: JSON.parse(key) as string | number }];
        const reply = await invoke(
          request(byKey, { limit: 1, filters }, crypto.randomUUID()),
          new AbortController().signal,
        );
        row = parsePage(reply.result, byKey.fieldIds).rows.find(matches);
      } catch {
        row = fallback(matches);
      }
      if (
        !row ||
        !alive.current ||
        editAsked.current !== mine ||
        openKeyRef.current !== before ||
        editorRef.current !== null
      ) {
        finish();
        return;
      }
      row = remember(row);
    }
    openPanel(row, null, () => showEdit((shown) => shown + 1));
  }
  const waitingEdit = useRef<string | null>(null);
  applyFocusRef.current = ({ lookup, edit }) => {
    waitingEdit.current = null;
    editAsked.current++;
    if (!table || !read || editorRef.current !== null) return;
    if (lookup.kind === "history") return props.history?.onOpen();
    if (edit && lookup.kind === "key") {
      // Claim the request immediately. The primary field can be hidden,
      // so first give the visible page a chance to supply the record id.
      if (!visual && !page) waitingEdit.current = lookup.recordKey;
      else void openToEdit(lookup.recordKey);
      return;
    }
    const candidateRows = live.current?.rows ?? rows;
    const found =
      lookup.kind === "key"
        ? candidateRows.get(lookup.recordKey)
        : [...candidateRows.values()].find((r) => r.values[lookup.fieldId] === lookup.value);
    if (found) {
      return openPanel(found, lookup.kind === "field" ? lookup : null);
    }
    const targetKey =
      lookup.kind === "key" ? lookup.recordKey : fieldLookupKey(lookup.fieldId, lookup.value);
    setPendingLookup(lookup);
    recordPanel.open(targetKey, (changed) => {
      if (changed) openRecordRead.current?.abort();
      setDetails(null);
      setDetailsUnavailable(null);
    });
  };
  useEffect(() => {
    const key = waitingEdit.current;
    if (key !== null && page) {
      waitingEdit.current = null;
      if (editorRef.current === null) void openToEdit(key);
    }
  }, [page]);
  useEffect(() => {
    if (!props.datasetPath || pinned) return;
    const focusScope = {
      workspaceId,
      datasetPath: props.datasetPath,
      tableId,
      datasetId: dataset.datasetId,
    };
    const groupId = () =>
      pageAnchorRef.current?.closest<HTMLElement>("[data-editor-group-id]")?.dataset
        .editorGroupId ?? null;
    const tryConsume = () => {
      if (editorRef.current !== null) return false;
      const pending = consumeTransactionalRecordFocus({ ...focusScope, groupId: groupId() });
      if (!pending) return false;
      applyFocusRef.current(pending);
      return true;
    };
    tryConsume();
    return subscribeTransactionalRecordFocus(focusScope, {
      tryConsume,
      groupId,
    });
  }, [workspaceId, props.datasetPath, tableId, dataset.datasetId, pinned]);
  useEffect(() => {
    if (
      pendingLookup !== null &&
      openKey !== null &&
      !busy &&
      !locked.current &&
      details === null &&
      detailsUnavailable?.id !== openKey &&
      readingOpenKey.current !== openKey &&
      (visual || page !== null)
    ) {
      void readOpenRecord(openKey, pendingLookup);
    }
  }, [pendingLookup, openKey, busy, details, detailsUnavailable, visual, page]);
  useLayoutEffect(() => {
    if (editShown === 0) return;
    const fields =
      'h2 button, .dohc-row-open .dohc-row-open-target, [data-property-value] input[type="checkbox"]:not(:disabled)';
    recordPanel.element.current?.querySelector<HTMLElement>(fields)?.focus({ preventScroll: true });
  }, [editShown]);

  // The widget offers its own menu action only while it can show History.
  // A new record keeps its panel, including while the canvas sheet is open.
  const historyAction = useRef(props.history?.onOpen);
  historyAction.current = props.history?.onOpen;
  const offerHistory = placement?.offerHistory;
  const historyName =
    props.owner &&
    props.history &&
    table &&
    read &&
    !offline &&
    !failure &&
    !disabled &&
    !editor &&
    (page || visual)
      ? dataset.name === table.name
        ? table.name
        : `${dataset.name} · ${table.name}`
      : null;
  const placementId = placement?.value.viewId;
  useLayoutEffect(() => {
    if (offerHistory && historyName && placementId)
      return offerHistory(placementId, historyName, () => historyAction.current?.());
  }, [offerHistory, historyName, placementId]);

  const onNewRecordDraftOpenChange = useRef(props.onNewRecordDraftOpenChange);
  onNewRecordDraftOpenChange.current = props.onNewRecordDraftOpenChange;
  useLayoutEffect(() => {
    onNewRecordDraftOpenChange.current?.(editor !== null);
  }, [editor !== null]);
  useLayoutEffect(() => () => onNewRecordDraftOpenChange.current?.(false), []);
  // A new record keeps the side panel's place, so History asked for while one is open, as by a timeline row, closes unseen.
  const historyOpen = props.history?.open ?? false;
  useLayoutEffect(() => {
    if (editor !== null && historyOpen) props.history?.close(() => {});
  }, [editor !== null, historyOpen]);

  if (pinned && (!table || !read))
    return (
      <CanvasRecord
        target={pinned}
        list={table?.name ?? dataset.name}
        refresh={() => props.onRefresh?.()}
      >
        <p role="status">This record is unavailable. Check the source list and its access.</p>
      </CanvasRecord>
    );
  if (!table || !read)
    return (
      <section aria-label={placement ? "List" : "Collection"} className="p-4 text-sm text-muted">
        {placement
          ? "This list is unavailable. Check its source and access."
          : table && props.owner
            ? "This table has no table view yet. Ask the agent that built this Collection to add a read operation for it."
            : "This Collection is unavailable. Ask its owner for access."}
      </section>
    );
  // Why the panel's new record can't be made, or why its buttons wait, over them.
  const formBlocked =
    editor && !formOperation
      ? offline
        ? props.copy?.updateFailed
          ? SAVE_NOT_UPDATED
          : SAVE_OFFLINE
        : CHANGE_GONE
      : null;
  const formProblem = formBlocked === SAVE_OFFLINE ? null : (formBlocked ?? formRefusal);
  const formNote =
    formProblem !== null ? (
      <FieldError id={`${errorIds}-form`}>{formProblem}</FieldError>
    ) : formBlocked !== null ? (
      <p className="m-0 text-[12px] text-muted">{formBlocked}</p>
    ) : resourceBusy ? (
      <p role="status" className="m-0 text-[12px] text-muted">
        {FILE_UPLOADING}
      </p>
    ) : null;
  /** Opens a new record in the panel, in place of the record, the automations or History it shows. `filled`: values it starts with, as a board column's. */
  const openCreate = (
    opener: HTMLElement | null,
    filled: Record<string, Typed> = {},
    column?: string,
  ) => {
    if (!create) return;
    const show = () => {
      trigger.current = opener;
      setDraft(filled);
      setInvalid({});
      setFormRefusal(null);
      setEditor({ operation: create, column });
    };
    if (openKeyRef.current !== null) closePanel("none");
    // One side panel shows at a time. The other panel closes first, and Automations keeps its place if the person keeps a draft there.
    if (otherPanel?.open) otherPanel.close(show);
    else show();
  };
  // A record open from a board, a calendar or another page of records is not among the table's, and its fields change the same way.
  // The new record in the panel is no row either: its values are what the person gave it, and a new record's defaults.
  const liveRows = new Map(rows);
  if (openKey !== null && details !== null && !rows.has(openKey)) liveRows.set(openKey, details);
  if (editor)
    liveRows.set(NEW_RECORD, {
      id: NEW_RECORD,
      version: 0,
      values: Object.fromEntries(form.map((entry) => [entry.field.fieldId, entry.value])),
    });
  live.current = {
    dataset,
    rows: liveRows,
    drawnRows,
    openRecord: openPanel,
    fields,
    editable: new Set(editableIds),
    editOperation,
    held: disabled || editor !== null,
    query,
    changeQuery,
    openCreate,
    scope,
    offline,
    read,
    changeDraft,
    tableName: table.name,
    uploading,
    keepUnsaved,
    resources: {
      uploadFile: props.uploadFile,
      readFile: props.readFile,
      resolveRelation: props.resolveRelation,
    },
    relationLabels: activeRelationLabels,
    relationPeek: (field) => {
      const admitted = admittedRelations.get(field.fieldId);
      if (!admitted) return undefined;
      const isPrimaryKey = admitted.targetFieldId === admitted.targetTable.primaryKeyFieldId;
      const sameTable = !pinned && admitted.targetTable.tableId === table.tableId;
      const canOpenCross = !sameTable && !!props.datasetPath && hasOpenRelatedTable;
      const onOpen =
        sameTable || canOpenCross
          ? (value: string | number) => {
              if (live.current?.held) return;
              const lookup: TransactionalRecordLookup = isPrimaryKey
                ? { kind: "key", recordKey: JSON.stringify(value) }
                : {
                    kind: "field",
                    fieldId: admitted.targetFieldId,
                    value,
                  };
              if (sameTable) {
                applyFocusRef.current({ lookup });
              } else if (props.datasetPath) {
                const tableId = admitted.targetTable.tableId;
                const opened = openInFile
                  ? openInFile(props.datasetPath, tableId)
                  : props.onOpenRelatedTable?.({
                      datasetPath: props.datasetPath,
                      tableId,
                      datasetId: dataset.datasetId,
                    });
                if (!opened) return;
                requestTransactionalRecordFocus({
                  ...(openInFile ? { targetGroupId: FILE_TABLE_GROUP } : {}),
                  workspaceId,
                  datasetPath: props.datasetPath,
                  expectedDatasetId: dataset.datasetId,
                  tableId,
                  lookup,
                });
              }
            }
          : undefined;
      return {
        workspaceId,
        tableName: admitted.targetTable.name,
        readOperationId: admitted.targetRead.operationId,
        isPrimaryKey,
        visibleFields: admitted.visibleFields,
        ...(sameTable
          ? {
              findLoaded: (value: string | number) =>
                [...(live.current?.rows ?? liveRows).values()].find(
                  (r) => r.id !== NEW_RECORD && r.values[admitted.targetFieldId] === value,
                ),
            }
          : {}),
        loadRow: (value, signal) =>
          readLinkedRow(admitted.targetRead, admitted.targetFieldId, value, signal),
        ...(onOpen ? { onOpen } : {}),
      };
    },
    onError,
  };
  const rowHosted = !visual && page !== null && canCreate === true && !needsPanel;
  const startRecord = rowHosted
    ? startRow
    : (opener: HTMLElement) => {
        const date =
          placement &&
          shownView?.kind === "calendar" &&
          createFields.find(
            (field) => field.type === "date" && field.fieldId === shownView.dateField,
          );
        if (date && date.default === undefined && calendarDay.current) {
          openCreate(opener, { [date.fieldId]: { under: date, value: calendarDay.current } });
        } else startPanel(opener);
      };
  // What needs the person and has no cell to say so: on a board or calendar, on another page of records, or in a
  // field the table no longer shows or changes.
  const inCell = (recordKey: string, fieldId: string) =>
    // A failed refresh can retain the last page while the pin shows only its retry panel.
    (!pinned || failure === null) &&
    fields.some((field) => field.fieldId === fieldId) &&
    ((!visual && page !== null && rows.has(recordKey)) ||
      (recordKey === openKey && details !== null && failure === null && !otherPanelOpen));
  // A cell shows a change's own state only while no later change to the cell shows over it, so a cell that
  // can't offer the change's Try again leaves it to the list.
  const cellShows = (write: QueuedWrite, state: "unconfirmed" | "waiting") =>
    write.record !== null &&
    Object.keys(write.values).some(
      (fieldId) =>
        inCell(write.record!.key, fieldId) &&
        view.statuses.get(write.record!.key, fieldId)?.state === state,
    );
  const unshown = queue
    .attention()
    .filter(
      (item) =>
        !pinned ||
        (item.kind === "held" || item.kind === "deletion"
          ? item.recordId === pinned.id
          : item.kind !== "record" && item.write.record?.id === pinned.id),
    )
    .filter((item) =>
      item.kind === "unconfirmed" || item.kind === "waiting"
        ? item.write.id !== awaiting &&
          ((item.kind === "waiting" && item.discardable) || !cellShows(item.write, item.kind))
        : item.kind !== "held" ||
          !(inCell(item.recordKey, item.fieldId) && editableIds.includes(item.fieldId)),
    );
  const recordFields = {
    schema: panelSchema,
    fieldLabel: names.fieldLabel,
    fieldMarks: tableMarks,
    onCellChange: changeCell,
    onDraftAbandoned: keepDraft,
    editingDisabled: readOnlyOffline,
    canEditCell,
    cellStatuses: view.statuses,
    acknowledgedWriteId: view.acknowledged,
    subscribeToDiscardedWrites: queue.subscribeToDiscarded,
    hostCells,
  };
  const unsaved = unshown.length > 0 && (
    <UnshownChanges
      items={unshown}
      onRetry={(id) => queue.retry(id)}
      onDiscard={(id) => queue.discard(id)}
      onDiscardQueued={(id) => queue.discardQueued(id)}
      onClear={(recordKey, fieldId) => queue.dismiss(recordKey, fieldId)}
      onClearRecord={(id) => queue.dismissRecord(id)}
      onDismissDeletion={(id) => queue.dismissDeletion(id)}
    />
  );
  if (pinned) {
    const row = page?.rows[0];
    const refresh = () => (props.onRefresh ? props.onRefresh() : void load(query));
    return (
      <div className="relative flex min-w-0 flex-1">
        <CanvasRecord
          target={pinned}
          anchor={setPageAnchor}
          name={row && recordName(row, fields)}
          list={table.name}
          titleField={nameFieldId}
          properties={row && !failure ? { ...recordFields, record: records[0]! } : undefined}
          status={
            canQueueOffline
              ? offlineLine(queue, props.copy?.host)
              : offline
                ? "Offline copy, read-only"
                : row && !editableIds.length
                  ? "Read-only"
                  : undefined
          }
          refresh={refresh}
          history={props.history?.onOpen}
          undo={
            undo && !offline
              ? { disabled: writeDisabled || queue.size > 0, onClick: undoLast }
              : undefined
          }
        >
          {unsaved}
          {failure ? (
            <CollectionUnavailable
              waiting={failure.wait !== null}
              words={failure.wait?.ended ? WAIT_ENDED : failure.words}
              onRetry={failure.retry}
            />
          ) : !page ? (
            <PendingState label="Loading record…" />
          ) : !row ? (
            <p role="status">This record is no longer in the list.</p>
          ) : null}
        </CanvasRecord>
        {props.panel?.({ tableId, fields, rows, snapshotDigest: page?.snapshotDigest })}
      </div>
    );
  }
  // A value its field can no longer take stays available to copy or clear.
  const changedValue = (entry: FormField) => {
    const id = `${errorIds}-${encodeURIComponent(entry.field.fieldId)}`;
    return (
      <div
        key={entry.field.fieldId}
        data-field={entry.field.fieldId}
        className="flex flex-col gap-1 pt-2 text-[12px] text-muted"
      >
        <span>{entry.field.name}</span>
        <ChangedValue
          name={entry.field.name}
          value={entry.value}
          disabled={formDisabled}
          describedBy={id}
          onClear={() => clearValue(entry.field.fieldId)}
        />
        <FieldError id={id}>{VALUE_CHANGED}</FieldError>
      </div>
    );
  };
  const canCreateForm = !offline && operations.some(isFormCreate);
  // A menu row says why the page's own controls wait.
  const why = (needsRecords = false) =>
    editor !== null
      ? NEW_RECORD_OPEN
      : disabled
        ? RECORDS_LOADING
        : needsRecords && failure !== null
          ? RECORDS_FAILED
          : undefined;
  const icon = (Icon: typeof Archive) => <Icon size={14} strokeWidth={1.9} aria-hidden />;
  // A canvas placement or a local reader switches layouts without touching shared named views.
  const saved = placement ? undefined : props.views;
  const tabs: readonly CollectionFrameTab[] = saved
    ? [
        { id: ALL_RECORDS, name: "All records", kind: "table" },
        ...saved.list.map((view): CollectionFrameTab => ({
          id: view.viewId,
          name: view.name,
          kind: view.kind,
          saved: true,
        })),
      ]
    : LAYOUT_TABS.filter(
        (tab) =>
          (tab.kind !== "board" || groupable.length > 0) &&
          (tab.kind !== "calendar" ||
            !placement ||
            dateFields.length > 0 ||
            !!props.onAddDateField),
      );
  const criteria = { search: query.search, filters: query.filters ?? [], sort: query.sort ?? null };
  const showLayout = (kind: CollectionTableView["kind"], beside = false) => {
    if (placement) {
      if (kind === placement.value.kind) return;
      const change = beside ? placement.openBeside : placement.change;
      change?.({
        viewId: placement.value.viewId,
        name: kind,
        kind,
        ...criteria,
        ...(kind === "board" && { groupBy: boardGroup(groupable) }),
        ...(kind === "calendar" &&
          !temporary &&
          !props.addingDateField &&
          dateFields.length === 1 && { dateField: dateFields[0]!.fieldId }),
      });
      return;
    }
    setLocalView({
      viewId: "local",
      name: "Current view",
      ...criteria,
      kind,
      ...(kind === "board"
        ? {
            groupBy:
              fields.find((field) => field.type === "select")?.fieldId ?? groupable[0]?.fieldId,
          }
        : {}),
      ...(kind === "calendar" ? { dateField: dateFields[0]?.fieldId } : {}),
    });
  };
  const groupableRank = (fieldType: string): number =>
    fieldType === "select" ? 0 : fieldType === "checkbox" ? 1 : 2;
  const frameViews: CollectionFrameViews | undefined = saved && {
    groupFields: [...groupable]
      .sort((a, b) => groupableRank(a.type) - groupableRank(b.type))
      .map((field) => ({ id: field.fieldId, name: field.name })),
    dateFields: dateFields.map((field) => ({ id: field.fieldId, name: field.name })),
    onAddDateField: props.onAddDateField,
    nameMaxLength: 100,
    create: saved.create,
    rename: saved.rename,
    remove: saved.remove,
    onEdit: saved.edit,
  };
  // A saved view keeps the field its board groups by and its calendar's date field. A layout that is not saved changes here only.
  const changeViewField = (field: { groupBy: string } | { dateField: string }) => {
    if (!shownView) return;
    if (placement) placement.change({ ...shownView, ...field });
    else if (saved && localView === null && props.activeView?.viewId === shownView.viewId)
      saved.setField(shownView.viewId, field);
    else setLocalView({ ...shownView, ...field });
  };
  const viewField: CollectionFrameViewField | undefined =
    shownView?.kind === "board"
      ? {
          label: "Group board by",
          prefix: "Group by",
          value: shownView.groupBy,
          options: groupable.map((field) => ({ id: field.fieldId, name: field.name })),
          onChange: (groupBy) => changeViewField({ groupBy }),
        }
      : shownView?.kind === "calendar" && (shownView.dateField || placement)
        ? {
            label: "Calendar date",
            prefix: placement ? "Date field" : "Date",
            value: shownView.dateField,
            options: dateFields.map((field) => ({ id: field.fieldId, name: field.name })),
            onChange: (dateField) => changeViewField({ dateField }),
          }
        : undefined;
  const shownRecords = !visual && page ? page.rows.length : null;
  const { filters } = criteria;
  const filter = (next: typeof filters) => changeQuery({ ...query, after: null, filters: next });
  const sortField = fields.find((field) => field.fieldId === query.sort?.fieldId);
  const activeQuery = {
    disabled: paused,
    items: [
      ...(widget && query.search
        ? [
            {
              id: "search",
              label: `“${query.search}”`,
              onRemove: () => {
                showSearch("");
                changeQuery({ ...query, after: null, search: "" });
              },
            },
          ]
        : []),
      ...filters.map(({ fieldId, value }, index) => {
        const field = searchable.find((f) => f.fieldId === fieldId);
        const shown =
          value === null
            ? "empty"
            : value === true
              ? "Yes"
              : value === false
                ? "No"
                : String(value);
        return {
          id: "filter-" + index,
          label: field ? `${field.name} is ${shown}` : "Saved filter",
          onEdit: field ? (opener: HTMLElement) => tools.open(fieldId, opener, index) : undefined,
          onRemove: () => filter(filters.filter((_, i) => i !== index)),
        };
      }),
      ...(query.sort
        ? [
            {
              id: "sort",
              label: sortField
                ? `Sorted by ${sortField.name}, ${query.sort.direction === "asc" ? "ascending" : "descending"}`
                : "Saved sort",
              onRemove: () => sortTable([]),
            },
          ]
        : []),
    ],
    onClearAll: () => {
      showSearch("");
      changeQuery({ after: null, search: "" });
    },
  };
  // A record widget needs to be able to read this row again by its primary key.
  const placeRecord =
    props.owner &&
    !offline &&
    !failure &&
    table.primaryKeyFieldId &&
    read.fieldIds.includes(table.primaryKeyFieldId)
      ? placement?.addRecordToCanvas
      : undefined;
  const addToCanvas = placeRecord
    ? (row: TransactionalRow) => placeRecord(row.id, recordName(row, fields))
    : undefined;
  // The open record, in the panel. It shows no key and no version: the record's name is its heading.
  const nameField = fields.find((field) => field.fieldId === nameFieldId);
  const shownPanel = (() => {
    // Records that could not load show no record, and the ⚡ panel or History has the side panel's place while it is open.
    if (openKey === null || failure !== null || otherPanelOpen) return null;
    const unavailable = detailsUnavailable?.id === openKey ? detailsUnavailable.text : undefined;
    const nameStatus = nameField && view.statuses.get(openKey, nameField.fieldId);
    const nameShown = nameField
      ? cellValue(nameStatus, details?.values[nameField.fieldId])
      : undefined;
    const nameSeen = seenIn(nameStatus, nameField && details?.values[nameField.fieldId]);
    const nameText = !details ? undefined : nameField ? display(nameShown) : "";
    // An offline copy lists no action, as it takes no change.
    const recordActions =
      onCustomAction && !offline
        ? operations.filter((operation) => operation.kind === "action")
        : [];
    const commands: RecordPanelCommand[] =
      details && remove && confirmDelete
        ? [
            {
              id: "delete",
              label: "Delete record…",
              icon: icon(Trash2),
              danger: true,
              disabled,
              reason: RECORDS_LOADING,
              onSelect: () => {
                void deleteRecord(details);
              },
            },
          ]
        : [];
    const canRename =
      nameField !== undefined && !readOnlyOffline && editableIds.includes(nameField.fieldId);
    // The name opens only where a cell of its field would. An open name stays with its record and its field,
    // and saves as a cell does: the page asks the rules again, and keeps what they refuse.
    return (
      <RecordPanel
        key={openKey}
        panelRef={recordPanel.element}
        collectionName={table.name}
        name={nameText || (details ? recordName(details, fields) : "")}
        nameText={nameText}
        nameLabel={nameField?.name}
        nameField={nameField?.fieldId}
        canRename={canRename}
        onNameChange={
          nameField &&
          ((value, seen) => {
            commitCell(
              openKey,
              nameField.fieldId,
              value === "" ? null : value,
              seen as AppBackendJson,
            );
          })
        }
        onNameAbandoned={
          nameField &&
          ((text, seen) =>
            keepDraft({
              recordId: openKey,
              field: nameField.fieldId,
              text,
              openedOn: seen as CollectionValue,
            }))
        }
        nameSeen={nameSeen}
        nameNote={
          nameField ? (
            <CellStatusNote
              statuses={view.statuses}
              recordId={openKey}
              field={nameField.fieldId}
              onUse={
                canRename
                  ? (value) =>
                      void commitCell(openKey, nameField.fieldId, jsonValue(value), nameSeen)
                  : undefined
              }
            />
          ) : undefined
        }
        loading={details === null && unavailable === undefined}
        unavailable={unavailable}
        {...(!visual && recordPanel.navigation(records, openRecord, disabled || editor !== null))}
        commands={commands}
        onAddToCanvas={details && addToCanvas && !paused ? () => addToCanvas(details) : undefined}
        width={recordPanel.width}
        onWidthChange={recordPanel.setWidth}
        onClose={() => closePanel("opener")}
        properties={
          details && panelRecord ? (
            <>
              {props.buttons?.fields.length ? (
                <div
                  data-testid="record-buttons"
                  className="flex flex-wrap items-center gap-2 pb-3"
                >
                  {props.buttons.fields.map((field) => (
                    <Fragment key={field}>{props.buttons!.render(field, details)}</Fragment>
                  ))}
                </div>
              ) : null}
              <RecordProperties {...recordFields} record={panelRecord} omitFields={nameOmitted} />
              {recordActions.length ? (
                <div className="mt-4 flex flex-col gap-2">
                  <p className="m-0 text-[12px] text-muted">
                    Choose an action to review its inputs before running it.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {recordActions.map((operation) => (
                      <SecondaryButton
                        key={operation.operationId}
                        disabled={disabled}
                        onClick={() => onCustomAction?.(operation.operationId)}
                      >
                        Open {operation.label}
                      </SecondaryButton>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          ) : undefined
        }
        footer={
          canQueueOffline
            ? offlineLine(queue, props.copy?.host)
            : offline
              ? props.copy?.updateFailed
                ? "Copy on this device, read-only"
                : "Offline copy, read-only"
              : editableIds.length === 0 && recordActions.length === 0
                ? "No edit action is available for this record."
                : undefined
        }
      />
    );
  })();
  // A new record in the panel, before it exists: one row per field its create takes, with the table's own editors.
  // It has no buttons, actions or file to download yet. Cancel, Close and Escape let it go.
  const draftShown = form.filter((entry) => !entry.changed);
  const draftRecord: CollectionRecord = {
    id: NEW_RECORD,
    path: "",
    conflicted: false,
    values: draftShown.map(({ field, value }) => ({
      field: field.fieldId,
      value: value as CollectionValue,
      validation: { status: "valid" },
      resolvedRelations: [],
    })),
  };
  const cancelDraft = () => {
    if (!formDisabled) closeEditor();
  };
  // A board column already supplies the group. Keep the same draft for More fields,
  // and fall back to the panel if the rules or the placement change.
  const column = editor?.column;
  const titleField = fields.find((field) => field.type === "text");
  const nameEntry = form.find((entry) => entry.field.fieldId === titleField?.fieldId);
  const groupEntry = form.find((entry) => entry.field.fieldId === column);
  const inline =
    editor &&
    placement &&
    column &&
    shownView?.kind === "board" &&
    column === shownView.groupBy &&
    groupEntry?.field.type === "select" &&
    nameEntry &&
    isEmptyValue(initialValue(nameEntry.field)) &&
    formOperation &&
    !failure &&
    !form.some(
      (entry) =>
        entry.changed || (entry !== nameEntry && inputProblem(entry.field, entry.value, dataset)),
    ) &&
    !Object.keys(invalid).length &&
    !formRefusal;
  const cardEntry = inline
    ? {
        value: groupEntry.value,
        control: (
          <div
            className="flex flex-col gap-1 rounded-lg border border-line bg-panel p-2"
            onBlur={(event) => {
              if (!nameEntry.value && !event.currentTarget.contains(event.relatedTarget))
                cancelDraft();
            }}
          >
            <input
              autoFocus
              aria-label="Card name"
              disabled={formDisabled}
              placeholder="Card name"
              className={inputClass}
              value={String(nameEntry.value ?? "")}
              onChange={(event) => changeDraft(nameEntry.field.fieldId, event.currentTarget.value)}
              onKeyDown={(event) => {
                if (isComposingKey(event) || !["Enter", "Escape"].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") cancelDraft();
                else if (!formDisabled && event.currentTarget.value.trim()) submitEditor(true);
              }}
            />
            <div className="flex items-center justify-between">
              <button
                type="button"
                className="text-xs whitespace-nowrap text-muted hover:text-ink"
                disabled={formDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setEditor({ operation: editor.operation })}
              >
                More fields
              </button>
              <div className="flex items-center gap-1">
                <IconButton
                  aria-label="Cancel"
                  title="Cancel"
                  disabled={formDisabled}
                  onClick={cancelDraft}
                >
                  <X size={14} aria-hidden />
                </IconButton>
                <PrimaryButton
                  size="compact"
                  aria-label="Add card"
                  disabled={formDisabled || !String(nameEntry.value ?? "").trim()}
                  onClick={() => submitEditor()}
                >
                  Add
                </PrimaryButton>
              </div>
            </div>
          </div>
        ),
      }
    : undefined;
  const showDraftPanel = editor && !cardEntry;
  const draftPanelNode = showDraftPanel ? (
    <RecordPanel
      key={NEW_RECORD}
      panelRef={draftPanel}
      collectionName={table.name}
      name="New record"
      width={recordPanel.width}
      onWidthChange={recordPanel.setWidth}
      onClose={cancelDraft}
      properties={
        <>
          <RecordProperties
            schema={visualSchema(draftShown.map((entry) => entry.field))}
            record={draftRecord}
            fieldLabel={(fieldId) => knownFields.current.get(fieldId)?.name ?? fieldId}
            onCellChange={(change) => {
              changeDraft(change.field, jsonValue(change.value) ?? null);
              return queue.skip();
            }}
            onDraftAbandoned={keepDraftText}
            editingDisabled={draftLocked || !formOperation}
            acknowledgedWriteId={view.acknowledged}
            hostCells={draftHostCells}
            problems={new Map(Object.entries(invalid))}
          />
          {form.filter((entry) => entry.changed).map(changedValue)}
        </>
      }
      actions={
        <>
          {formNote}
          <div data-form-actions="" className="flex flex-wrap justify-end gap-2">
            <SecondaryButton disabled={formDisabled} onClick={cancelDraft}>
              Cancel
            </SecondaryButton>
            <PrimaryButton disabled={formDisabled || !formOperation} onClick={() => submitEditor()}>
              {sent ? "Saving…" : "Create record"}
            </PrimaryButton>
          </div>
        </>
      }
    />
  ) : null;
  // The menu goes with its row, and while the page is held. A pick puts focus back on the table
  // first, so what the pick opens, such as the confirmation, returns focus there.
  const menuRow = rowMenu && !paused && !visual ? rows.get(rowMenu.key) : undefined;
  if (rowMenu && !menuRow) setRowMenu(null);
  const rowPick = (act: (row: TransactionalRow) => unknown) => () => {
    setRowMenu(null);
    tableBox.current?.querySelector<HTMLElement>('[role="grid"]')?.focus();
    if (menuRow) act(menuRow);
  };
  const shownRowMenu = menuRow ? (
    <Menu
      key={rowMenu!.key}
      label="Record actions"
      at={rowMenu!.at}
      fromKeyboard={rowMenu!.keyboard}
      open
      onOpenChange={(open) => {
        if (!open) setRowMenu(null);
      }}
      closeOnPick={false}
      width={208}
      items={[
        { id: "open", label: "Open", icon: icon(Maximize2), onSelect: rowPick(openPanel) },
        ...(addToCanvas
          ? [
              {
                id: "add-to-canvas",
                label: "Add to canvas",
                icon: icon(PanelsTopLeft),
                onSelect: rowPick(addToCanvas),
              },
            ]
          : []),
        ...(remove && confirmDelete
          ? [
              {
                id: "delete",
                label: "Delete record…",
                icon: icon(Trash2),
                danger: true,
                onSelect: rowPick(deleteRecord),
              },
            ]
          : []),
      ]}
    />
  ) : null;
  function command(
    id: string,
    label: string,
    Icon: typeof Archive,
    onSelect: () => void,
    needsRecords = false,
  ) {
    const reason = why(needsRecords);
    return { id, label, icon: icon(Icon), onSelect, disabled: reason !== undefined, reason };
  }
  const editFields =
    props.onReviewSchema &&
    command("fields", "Fields and names", LayoutList, props.onReviewSchema, true);
  const menu: readonly CollectionFrameMenuSection[] = [
    {
      label: "View",
      commands: [
        !placement && editFields,
        saved && {
          id: "views",
          label: "Views",
          icon: icon(PanelsTopLeft),
          disabled: paused || saved.busy,
          reason: why() ?? "dohc is reading the saved views.",
          onSelect: saved.manage,
        },
        command("refresh", "Refresh", RefreshCw, () =>
          props.onRefresh ? props.onRefresh() : void load(query),
        ),
      ],
    },
    {
      label: placement ? "List" : "Collection",
      commands: [
        props.automations && {
          id: "automations",
          label: "Automations",
          icon: icon(Zap),
          count: props.automations.count,
          disabled: editor !== null,
          reason: editor !== null ? NEW_RECORD_OPEN : undefined,
          onSelect: props.automations.onToggle,
        },
        props.onCustomize &&
          command("customize", "Customize…", SlidersHorizontal, props.onCustomize),
        canCreateForm &&
          props.onCreateForm &&
          command("form", "Create form", FileInput, props.onCreateForm, true),
        props.onManageAccess && command("access", "Manage access", Shield, props.onManageAccess),
        props.onTransferCsv &&
          command("csv", "Import or export CSV", FileSpreadsheet, props.onTransferCsv, true),
        props.history && command("history", "History", History, props.history.onOpen),
        props.onPendingResponses &&
          command("pending", "Pending responses", Inbox, props.onPendingResponses),
        props.onExportRecovery &&
          command("recovery", "Export recovery", Download, props.onExportRecovery),
        props.onOpenSource && {
          id: "source",
          label: "Open source",
          icon: icon(FileCode),
          onSelect: props.onOpenSource,
        },
        props.onArchive && command("archive", "Archive", Archive, props.onArchive),
      ],
    },
  ];
  const customActions =
    onCustomAction && !offline
      ? operations
          .filter((operation) => operation.kind === "action")
          .map((operation) => ({
            id: operation.operationId,
            label: operation.label,
            disabled: writeDisabled,
            onClick: () => onCustomAction(operation.operationId),
          }))
      : [];
  // Narrow all-text lists read as notes. Pencil opens one, and Search and filter brings the table.
  const letters =
    placement?.compact &&
    !toolsOpen &&
    props.owner &&
    !offline &&
    !failure &&
    !editor &&
    !otherPanelOpen &&
    drawn &&
    !visual &&
    openKey === null &&
    !props.activeView &&
    !activeQuery.items.length &&
    !previous.length &&
    !drawn.nextCursor &&
    !props.rulesNotice &&
    !props.rulesStatus &&
    !props.copy &&
    !queue.size &&
    !unshown.length &&
    drawn.rows.length > 0 &&
    fields.length > 1 &&
    fields.every((field) => field.type === "text");
  const widgetEntries = (): MenuEntry[] => {
    const entries: MenuEntry[] = [];
    if (placement?.openBeside) {
      for (const tab of tabs) {
        if (tab.kind === placement.value.kind || (tab.kind === "calendar" && !dateFields.length))
          continue;
        entries.push({
          id: "beside:" + tab.id,
          label: "Show " + tab.name.toLowerCase() + " beside " + placement.value.kind,
          icon: icon(PanelsTopLeft),
          disabled: paused,
          onSelect: () => showLayout(tab.kind, true),
        });
      }
      if (entries.length) entries.push("separator");
    }
    if (tabs.length > 1 || !tabs.some((tab) => tab.kind === placement?.value.kind))
      entries.push(
        { section: "View as" },
        ...tabs.map((tab) => ({
          id: "view:" + tab.id,
          label: tab.name,
          checked: tab.kind === placement?.value.kind,
          disabled: paused,
          onSelect: () => showLayout(tab.kind),
        })),
      );
    if (viewField?.options.some((option) => option.id !== viewField.value))
      entries.push(
        { section: viewField.prefix },
        ...viewField.options.map((option) => ({
          id: "by:" + option.id,
          label: option.name,
          checked: option.id === viewField.value,
          disabled: paused,
          onSelect: () => viewField.onChange(option.id),
        })),
      );
    if (entries.length) entries.push("separator");
    // A row that can't run says why under its name.
    const item = (command: CollectionFrameCommand): MenuItem => ({
      ...command,
      description: command.disabled ? command.reason : undefined,
    });
    entries.push({
      id: "search",
      label: toolsOpen ? "Hide search and filter" : "Search and filter",
      icon: icon(Search),
      disabled: paused,
      onSelect: () => setToolsOpen(!toolsOpen),
    });
    if (editFields) entries.push(item(editFields));
    for (const { id, label, disabled, onClick } of customActions)
      entries.push({ id: "action:" + id, label, disabled, onSelect: onClick });
    const more = menu.flatMap(({ commands }) => commands.flatMap((c) => (c ? [item(c)] : [])));
    if (more.length === 1) entries.push(...more);
    else if (more.length)
      entries.push({
        id: "more",
        label: "More",
        icon: icon(Ellipsis),
        onSelect: () => {},
        items: more,
      });
    return entries;
  };
  const widgetList = widget && (
    <WidgetList
      entries={widgetEntries()}
      newRecord={
        canCreate
          ? {
              disabled: writeDisabled || editor !== null,
              // Notes have no table to hold a new row.
              onClick: letters ? startPanel : startRecord,
            }
          : undefined
      }
      undo={
        undo && !offline
          ? { disabled: writeDisabled || queue.size > 0, onClick: undoLast }
          : undefined
      }
    />
  );
  if (letters)
    return (
      <section
        ref={setPageAnchor}
        className="canvas-letters"
        aria-label={table.name}
        // Text it last showed can't be copied. Inline, because add.css lets notes be selected.
        style={page ? undefined : { userSelect: "none" }}
      >
        {widgetList}
        {drawn.rows.map((row) => {
          const name = recordName(row, fields);
          return (
            <article key={typeof row.id === "string" ? `s:${row.id}` : `n:${row.id}`}>
              <div className="flex items-center gap-2">
                <span aria-hidden>{Array.from(name)[0]}</span>
                <strong className="min-w-0 flex-1 truncate">{name}</strong>
                <button
                  type="button"
                  aria-label={`Open ${name}`}
                  disabled={paused}
                  onClick={() => openPanel(row)}
                >
                  <Pencil size={15} aria-hidden />
                </button>
              </div>
              {fields.slice(1).map((field) => {
                const value = row.values[field.fieldId];
                return typeof value === "string" && value ? (
                  <p key={field.fieldId} title={field.name}>
                    {value}
                  </p>
                ) : null;
              })}
            </article>
          );
        })}
      </section>
    );
  // A copy that is up to date needs no words on a canvas.
  const copyNote =
    !widget || offline || savedPages || props.copy?.signedOut || props.copy?.updateFailed
      ? props.copy
      : undefined;
  return (
    <CollectionFrame
      name={table.name}
      icon={props.icon}
      onSetIcon={props.onSetIcon}
      aria-busy={busy}
      onKeyDown={recordPanel.onPageKeyDown}
      // A count of this page's records. It says so when the Collection holds more pages.
      count={
        shownRecords === null
          ? undefined
          : `${shownRecords} ${shownRecords === 1 ? "record" : "records"}${previous.length > 0 || (page?.nextCursor ?? null) !== null ? " on this page" : ""}`
      }
      status={
        copyNote || props.rulesStatus ? (
          <span className="flex min-w-0 flex-[999_1_0%] items-center justify-end gap-2">
            {props.rulesStatus}
            {props.rulesStatus && copyNote ? (
              <span aria-hidden className="h-3 w-px shrink-0 bg-line" />
            ) : null}
            {copyNote ? (
              <span role="status" className="truncate text-[12px] text-muted">
                {savedPages
                  ? "Offline, saved pages only. Saved"
                  : copyNote.signedOut
                    ? "Offline copy, read-only until you connect your server. Saved"
                    : copyNote.updateFailed
                      ? "Copy on this device, read-only until dohc can update it. Saved"
                      : canQueueOffline
                        ? `${offlineLine(queue, copyNote.host)}. Saved`
                        : copyNote.offline
                          ? `Offline copy, read-only${copyNote.host ? ` until ${copyNote.host} is reachable` : ""}. Saved`
                          : `${copyNote.host ? `From ${copyNote.host}, saved` : "Saved"} on this device`}{" "}
                {new Date(copyNote.savedAtMs).toLocaleString()}
              </span>
            ) : null}
          </span>
        ) : undefined
      }
      showTabs={!placement}
      widget={widget ? { tools: toolsOpen } : undefined}
      tabs={tabs}
      activeTabId={
        saved ? (props.activeView?.viewId ?? ALL_RECORDS) : (selectedView?.kind ?? "table")
      }
      onSelectTab={(tabId) => {
        if (saved) saved.select(tabId === ALL_RECORDS ? null : tabId);
        else showLayout(tabId as CollectionTableView["kind"]);
      }}
      onTabPointed={(tab) => {
        if (tab.kind !== "table") void LazyTransactionalCollectionViews.preload();
      }}
      tabsDisabled={paused || saved?.busy === true}
      views={frameViews}
      viewField={widget ? undefined : viewField}
      activeQuery={activeQuery}
      search={{
        value: search,
        onChange: (text) => {
          unsent.current = { text, due: false };
          setSearch(text);
        },
        // A read never stops typing: what is sent during one waits for it.
        disabled: editor !== null,
        onSubmit: (nextSearch = search) => submitSearch(nextSearch),
      }}
      actions={[
        ...tools.actions,
        ...(!widget && canCreateForm && props.onCreateForm
          ? [
              {
                id: "form",
                atTitle: true,
                label: "Create form",
                icon: icon(FileInput),
                disabled: writeDisabled || editor !== null,
                onClick: props.onCreateForm,
              },
            ]
          : []),
        ...(!widget && undo && !offline
          ? [
              {
                id: "undo",
                label: "Undo last edit",
                icon: icon(Undo2),
                disabled: writeDisabled || queue.size > 0,
                onClick: undoLast,
              },
            ]
          : []),
        ...(widget ? [] : customActions),
      ]}
      // A new record in the panel holds the side panel until it is created or cancelled, so the ⚡ panel waits.
      automations={
        widget
          ? undefined
          : props.automations && { ...props.automations, disabled: editor !== null }
      }
      // In a table that takes a new row, the button starts it. Elsewhere the new record opens in the panel.
      newRecord={
        canCreate
          ? { disabled: writeDisabled || editor !== null, onClick: (opener) => startRecord(opener) }
          : undefined
      }
      menuLabel={placement ? "Manage list" : "Manage Collection"}
      menu={menu}
      panel={
        draftPanelNode ??
        shownPanel ??
        props.panel?.({ tableId, fields, rows, snapshotDigest: page?.snapshotDigest })
      }
      // The table starts at the tabs' line, as a document Collection's does. What stands above or in place of it keeps 12px under the tabs.
    >
      {widgetList}
      {changeMarksReader}
      <div ref={setPageAnchor} className="flex min-h-0 flex-1 flex-col gap-3">
        {props.rulesNotice ? (
          <div className="shrink-0 px-5 first:pt-3">{props.rulesNotice}</div>
        ) : null}
        {unsaved ? (
          // Many changes scroll here, so the records stay in view under them.
          <div className="flex max-h-[40%] shrink-0 flex-col px-5 first:pt-3">{unsaved}</div>
        ) : null}
        {/* Lines stand in only for records not yet shown; a table already shown keeps its records under a loading line. */}
        {busy && !drawn ? <PendingState label="Loading records…" className="first:mt-3" /> : null}
        {shownView?.kind === "calendar" &&
        !dateFields.length &&
        (!placement || props.onAddDateField) ? (
          <CalendarNeedsDateField
            disabled={writeDisabled || editor !== null || props.addingDateField}
            onAddDateField={props.onAddDateField}
          />
        ) : placement &&
          viewField &&
          !viewField.options.some((option) => option.id === viewField.value) ? (
          <div className="m-auto flex flex-col items-center gap-3 px-4 text-sm text-muted">
            {viewField.options.length
              ? shownView?.kind === "board"
                ? "Group records by"
                : "Choose a date field."
              : "No suitable field. Switch to Table to see the records."}
            {widget && viewField.options.length > 0 && (
              <div className="flex flex-wrap justify-center gap-2">
                {viewField.options.map((option) => (
                  <SecondaryButton
                    key={option.id}
                    disabled={paused}
                    onClick={() => viewField.onChange(option.id)}
                  >
                    {option.name}
                  </SecondaryButton>
                ))}
              </div>
            )}
          </div>
        ) : visual && shownView && queryView === activeViewKey ? (
          <div className={`flex min-h-0 flex-1 flex-col ${widget ? "" : "px-5 pb-3 first:pt-3"}`}>
            <PreloadableFallback fallback={<PendingState label="Opening view…" />}>
              <LazyTransactionalCollectionViews
                key={`${activeViewKey}\0${shownView.groupBy ?? ""}\0${shownView.dateField ?? ""}\0${visualEpoch}`}
                view={{ ...shownView, ...criteria }}
                calendarDay={placement ? calendarDay : undefined}
                widget={widget}
                fields={fields}
                refresh={visualRefresh}
                changed={visualChanged}
                rules={contractKey}
                cellStatuses={view.statuses}
                onShows={(answers, look) => {
                  for (const { input, ...answer } of answers)
                    nowShows({ operationId: read.operationId, input }, answer, look);
                }}
                onReadInPlace={(rows) => {
                  const shows = Number.isFinite(visualRead.current) ? visualRead.current : -1;
                  visualRead.current = Number.POSITIVE_INFINITY;
                  showOpenRecord(rows);
                  showRead(shows, rows);
                }}
                disabled={busy || resourceBusy || editor !== null}
                onBusy={setVisualBusy}
                onError={failLoad}
                onLoaded={settle}
                read={(input, signal) => {
                  // A loading read can outlast the connection it started with, so this asks how the page is now.
                  visualRead.current = Math.min(
                    visualRead.current,
                    priorOffline.current ? -1 : view.readStarted(),
                  );
                  return invoke(request(read, input, crypto.randomUUID()), signal);
                }}
                openRecord={openKey}
                recordDay={
                  shownView.dateField && openKey !== null
                    ? details?.values[shownView.dateField]
                    : undefined
                }
                onOpen={openPanel}
                cardEntry={cardEntry}
                canNew={(fieldId) => canCreate === true && create.fieldIds.includes(fieldId)}
                onNew={(fieldId, value) => {
                  const field = table.fields.find((entry) => entry.fieldId === fieldId);
                  openCreate(
                    document.activeElement instanceof HTMLElement ? document.activeElement : null,
                    field ? { [fieldId]: { value, under: field } } : {},
                    placement &&
                      shownView.kind === "board" &&
                      field?.type === "select" &&
                      titleField &&
                      create?.fieldIds.includes(titleField.fieldId) &&
                      createFields.every(
                        (entry) =>
                          entry === titleField ||
                          !inputProblem(
                            entry,
                            entry === field ? value : initialValue(entry),
                            dataset,
                          ),
                      )
                      ? fieldId
                      : undefined,
                  );
                }}
                canMove={(fieldId) => editOperation(fieldId) !== undefined}
                onRefused={(recordId) => refused({ recordId })}
                onMove={(row, fieldId, value, openedOn) => {
                  if (disabled) refused({ recordId: JSON.stringify(row.id) });
                  else commitTo(row, fieldId, value, openedOn, true);
                }}
              />
            </PreloadableFallback>
          </div>
        ) : null}
        {failure && !busy && !visualBusy && (visual || !page) ? (
          <CollectionUnavailable
            waiting={failure.wait !== null}
            words={failure.wait?.ended ? WAIT_ENDED : failure.words}
            onRetry={failure.retry}
          />
        ) : null}
        {/* The table always shows its columns, so an empty Collection already says what a record holds. An offline copy pauses an open editor with what it holds. */}
        {!visual && drawn ? (
          <div ref={tableBox} className="relative min-h-0 flex-1">
            <DataTable
              schema={schema}
              records={records}
              sort={sort}
              layoutKey={tableLayoutKey}
              renderColumnMenu={tools.menu}
              onSortChange={sortTable}
              onAddField={widget ? undefined : props.onReviewSchema}
              onAddRecord={canCreate ? startRecord : undefined}
              onPasteRows={create && !offline ? props.onPasteRows : undefined}
              actionsDisabled={writeDisabled || editor !== null}
              rowOffset={rowOffset}
              canSortField={names.canSortField}
              fieldLabel={names.fieldLabel}
              recordName={nameRecord}
              onCellChange={changeCell}
              onDraftAbandoned={keepDraft}
              editingDisabled={readOnlyOffline || page === null || (busy && replacing)}
              copyDisabled={page === null}
              canEditCell={canEditCell}
              cellStatuses={view.statuses}
              changeMarks={transactionalChangeMarks}
              acknowledgedWriteId={view.acknowledged}
              subscribeToDiscardedWrites={queue.subscribeToDiscarded}
              hostCells={hostCells}
              fieldMarks={tableMarks}
              renderButton={page ? renderButton : noButton}
              onOpenRecord={openRecord}
              onRecordMenu={openRowMenu}
              openRecordId={openKey}
              onPinnedOrder={recordPanel.setPinnedOrder}
              newRecord={page && canCreate && !needsPanel ? tableNewRecord : undefined}
              emptyText={
                drawn.rows.length > 0 || (!filters.length && !query.search && canCreate)
                  ? undefined
                  : filters.length || query.search
                    ? "No matching records."
                    : "No records yet."
              }
            />
            {busy ? (
              <div
                role="status"
                className="dohc-reveal-if-slow pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
              >
                <span className="sr-only">Loading records…</span>
                <div aria-hidden className="dohc-progress-slide h-full bg-accent" />
              </div>
            ) : null}
            {shownRowMenu}
          </div>
        ) : null}
        {!visual && drawn && (drawn.nextCursor !== null || previous.length > 0) ? (
          <footer className="-mt-3 flex shrink-0 items-center justify-between gap-2 border-t border-line bg-panel px-4 py-1 text-[12px] text-muted tabular-nums">
            <span>
              {drawn.rows.length
                ? `Rows ${rowOffset + 1}–${rowOffset + drawn.rows.length}`
                : "No rows on this page"}
            </span>
            <div className="flex items-center gap-2">
              <span>Page {previous.length + 1}</span>
              <IconButton
                aria-label="Previous"
                title="Previous page"
                disabled={disabled || editor !== null || previous.length === 0}
                onClick={() =>
                  void load(
                    { ...query, after: previous.at(-1)?.after ?? null },
                    previous.slice(0, -1),
                  )
                }
              >
                <ChevronLeft size={16} strokeWidth={1.9} aria-hidden />
              </IconButton>
              <IconButton
                aria-label="Next"
                title="Next page"
                disabled={disabled || editor !== null || drawn.nextCursor === null}
                onClick={() =>
                  void load({ ...query, after: drawn.nextCursor }, [
                    ...previous,
                    { after: query.after, end: rowOffset + drawn.rows.length },
                  ])
                }
              >
                <ChevronRight size={16} strokeWidth={1.9} aria-hidden />
              </IconButton>
            </div>
          </footer>
        ) : null}
      </div>
      {tools.editor && (
        <QuickFilter
          key={JSON.stringify([tools.editor.target.id, tools.editor.target.index])}
          {...tools.editor}
          filters={filters}
          apply={(next, _, at) => {
            filter(at < 0 ? [...filters, next] : filters.map((f, i) => (i === at ? next : f)));
          }}
        />
      )}
    </CollectionFrame>
  );
}

type LoadFailure = { words: string; retry(): void; wait: { ms: number; ended: boolean } | null };
const WAIT_ENDED = "Ready to try again.";
/** Records that could not load: why, and Try again, which reads them as the toast's Try again does. A Collection waiting to reopen shows a clock. */
export function CollectionUnavailable({
  waiting,
  words,
  onRetry,
}: {
  waiting: boolean;
  words: string;
  onRetry(): void;
}) {
  return (
    <EmptyState
      icon={waiting ? Clock : AlertTriangle}
      tone={waiting ? "ghost" : "danger"}
      title={words}
    >
      <SecondaryButton onClick={onRetry}>Try again</SecondaryButton>
    </EmptyState>
  );
}
