import { cutText } from "@dohc/workspace-contracts/names";
import type { SaveState } from "@dohc/workspace-contracts/save-state";
import { Code, Database, LoaderCircle, Plus, Table, Trash2 } from "lucide-react";
import { EmptyState, IconButton, SecondaryButton } from "./ui/controls";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import type { ImportToDatabaseResult } from "../ipc/bridgeContract";
import { hasPrimaryModifier } from "../shortcuts/shortcutRegistry";
import { bridge } from "./bridge";
import type { ReportButtonError } from "./collections/useAutomationButtons";
import { useInWidget, WidgetMenuItems } from "./canvas/WidgetSettings";
import { ViewActions, ViewModes } from "./fileInspectorUi";
import { EMPTY_ART } from "./workbench/EmptyArt";
import { isNormalizedRelativePath } from "@dohc/workspace-contracts/collection-values";
import { extensionOf } from "./path";
import type { SharedLocalDocument } from "./sharedLocalDocument";
import {
  cellMeasure,
  DataGrid,
  DataGridCell,
  type DataGridColumn,
  DataGridColumnAction,
  DataGridGutter,
  DataGridGutterHeader,
  DataGridHeaderCell,
  DataGridRow,
  STICKY_HEADER,
} from "./ui/DataGrid";
import type { SegmentedOption } from "./ui/SegmentedControl";
import { StateMark } from "./ui/StateMark";
import { isComposingKey } from "./ui/keys";
import { useAutosavedTextDraft } from "./useAutosavedTextDraft";

// Derives where a CSV/JSON import materializes: a sibling .sqlite, table named
// after the file. Keeps the import one click and the result next to its source.
function deriveImportTarget(sourcePath: string): { dbPath: string; tableName: string } {
  const slash = sourcePath.lastIndexOf("/");
  const dir = slash === -1 ? "" : sourcePath.slice(0, slash + 1);
  const base = sourcePath.slice(slash + 1).replace(/\.[^.]+$/, "");
  const tableName = base.replace(/[^a-zA-Z0-9_]/g, "_") || "imported";
  return { dbPath: `${dir}${base}.sqlite`, tableName };
}

const MAX_CSV_PREVIEW_ROWS = 500;

// Imports running now, by workspace and file, so a header click and a stored
// Try again never import one file twice at once, and every view of the file
// shows the import until it ends.
const runningImports = new Map<string, Promise<ImportToDatabaseResult>>();
const importListeners = new Set<() => void>();
const importKey = (workspaceId: string, path: string) => `${workspaceId}\u0000${path}`;
const subscribeImports = (listener: () => void) => {
  importListeners.add(listener);
  return () => {
    importListeners.delete(listener);
  };
};

function useImportRunning(workspaceId: string, path: string): boolean {
  const key = importKey(workspaceId, path);
  return useSyncExternalStore(subscribeImports, () => runningImports.has(key));
}

const notifyImports = () => {
  for (const listener of importListeners) listener();
};

// Imports a CSV into a SQLite file beside it. While an import of the same
// file runs, a header click starts nothing and answers null, and a retry
// (`join`) waits for that import and answers with its result.
function importCsv(
  workspaceId: string,
  path: string,
  join = false,
): Promise<ImportToDatabaseResult | null> {
  const key = importKey(workspaceId, path);
  const running = runningImports.get(key);
  if (running) return join ? running : Promise.resolve(null);
  const { dbPath, tableName } = deriveImportTarget(path);
  // Started on the next tick, so the import is listed before it can end.
  const started = Promise.resolve()
    .then(() =>
      bridge().importToDatabase({
        workspaceId,
        sourceRelativePath: path,
        databaseRelativePath: dbPath,
        tableName,
      }),
    )
    .finally(() => {
      runningImports.delete(key);
      notifyImports();
    });
  runningImports.set(key, started);
  notifyImports();
  return started;
}

// What failed, naming the database the import makes; the error's words say
// why and what to do next (ipc/errorWords.ts).
const importFailed = (path: string) =>
  `dohc could not import this file to ${deriveImportTarget(path).dbPath}.`;
// Main's refusals start with these words and go on to say why.
const UNDO_FAILED = "dohc could not undo this import.";

// The shell's hooks an import answers through. They outlive the CSV's view,
// and the shell remounts for each workspace (DesktopRoot), so they never
// reach another.
type CsvNoticeCallback = (message: string, undo: () => void) => (() => void) | void;

type PointerPlace = { x: number; y: number };
type DeleteRun = {
  rows: Array<{ index: number; row: string[] }>;
  dismiss?: () => void;
};

function deletedWords(deleted: DeleteRun["rows"]): string {
  if (deleted.length > 1) return `Deleted ${deleted.length} rows.`;
  const { index, row } = deleted[0]!;
  const name = row.map((cell) => cell.replace(/\s+/g, " ").trim()).find(Boolean);
  return name ? `Deleted "${cutText(name, 40)}".` : `Deleted row ${index}.`;
}

interface ImportHooks {
  onOpenPath?: (path: string) => void;
  onNotice?: CsvNoticeCallback;
  onError?: ReportButtonError;
}

function imported(workspaceId: string, result: ImportToDatabaseResult, hooks: ImportHooks) {
  hooks.onOpenPath?.(result.path);
  hooks.onNotice?.(
    `Imported ${result.rowCount} ${result.rowCount === 1 ? "row" : "rows"} to ${result.path}.`,
    undoImport(workspaceId, result, hooks),
  );
}

// Undo on an import's notice. It closes every tab showing the database first,
// and the views unmount before main is asked, so none holds the file open or
// reads it while it goes. Main moves it to the trash only while it is
// unchanged; a refusal says why, and its row offers Try again. Undo and Try
// again run from a click, never while React renders.
function undoImport(
  workspaceId: string,
  result: ImportToDatabaseResult,
  hooks: ImportHooks,
): () => void {
  const run = async () => {
    try {
      await bridge().undoDatabaseImport({ workspaceId, operationId: result.operationId });
    } catch (cause) {
      hooks.onError?.(UNDO_FAILED, cause, () => void run());
    }
  };
  return () => void run();
}

// Try again on a failed import's Notices row. The person asked for it, so it
// answers through the shell's own hooks whether or not the CSV is still open:
// success opens the database, and a failure files a new row. An import of the
// file already running answers it.
function retryImport(workspaceId: string, path: string, hooks: ImportHooks): () => void {
  const run = async () => {
    try {
      const result = await importCsv(workspaceId, path, true);
      if (result) imported(workspaceId, result, hooks);
    } catch (cause) {
      hooks.onError?.(importFailed(path), cause, () => void run());
    }
  };
  return () => void run();
}

export type CsvMode = "table" | "raw";

const CSV_MODES: ReadonlyArray<SegmentedOption<CsvMode>> = [
  { value: "table", label: "Table", icon: Table },
  { value: "raw", label: "CSV text", icon: Code },
];

// A CSV's controls, right of Share: Table or CSV text, and Import to SQLite where
// the view can open the database it makes. A CSV still opening, or one that
// could not be read, draws them disabled in the same places. A running import
// keeps its button, and the focus on it, marks it busy, and says so.
export function CsvControls(props: {
  mode: CsvMode;
  onModeChange?: (mode: CsvMode) => void;
  importable: boolean;
  importing?: boolean;
  onImport?: () => void;
  disabled?: boolean;
  importDisabled?: boolean;
}) {
  const inWidget = useInWidget();
  const importDisabled = props.disabled || props.importDisabled;
  const modes = (
    <ViewModes
      testId="csv-raw-toggle"
      label="Show as"
      value={props.mode}
      options={CSV_MODES}
      onChange={props.onModeChange ?? noop}
      disabled={props.disabled}
    />
  );
  const importing = props.importing ? (
    <LoaderCircle
      data-testid="csv-import-sqlite-pending"
      size={14}
      aria-hidden
      className="animate-spin"
    />
  ) : null;
  const importWords = (
    <span role="status" aria-live="polite" className="sr-only">
      {props.importing ? "Importing to SQLite…" : ""}
    </span>
  );
  if (inWidget)
    return (
      <>
        {modes}
        {props.importable && !importDisabled ? (
          <WidgetMenuItems
            order={1}
            entries={[
              {
                id: "import-sqlite",
                label: "Import to SQLite",
                icon: <Database size={15} />,
                testId: "csv-import-sqlite",
                disabled: props.importing,
                onSelect: () => props.onImport?.(),
              },
            ]}
          />
        ) : null}
        {importing}
        {importWords}
      </>
    );
  return (
    <div className="flex shrink-0 items-center gap-1">
      {modes}
      {props.importable ? (
        <IconButton
          data-testid="csv-import-sqlite"
          aria-label="Import to SQLite"
          aria-busy={props.importing || undefined}
          title="Import to SQLite"
          disabled={importDisabled}
          onClick={props.onImport}
        >
          {importing ?? <Database size={14} aria-hidden />}
        </IconButton>
      ) : null}
      {/* As the chat composer says a slow send: the button keeps its name,
          and a polite status says the import started. */}
      {props.importable ? importWords : null}
    </div>
  );
}

const noop = () => undefined;

// A CSV's actions in its tab row: the save state, Share, then its controls.
export function CsvViewActions(props: {
  onShare?: () => void;
  saveState: SaveState;
  truncated?: boolean;
  notUtf8?: boolean;
  readOnly?: boolean;
  mode: CsvMode;
  onModeChange: (mode: CsvMode) => void;
  importing?: boolean;
  onImport?: () => void;
}) {
  const locked = Boolean(props.truncated || props.notUtf8 || props.readOnly);
  return (
    <ViewActions
      onShare={props.onShare}
      status={
        <StateMark
          testId="csv-save-state"
          truncate
          quietWhenCalm
          state={props.saveState}
          shown={
            props.readOnly
              ? "read-only"
              : props.notUtf8
                ? "read-only-unavailable"
                : props.truncated
                  ? "too-large"
                  : props.saveState
          }
        />
      }
      actions={
        <CsvControls
          mode={props.mode}
          onModeChange={props.onModeChange}
          importable={props.onImport !== undefined}
          importing={props.importing}
          onImport={props.onImport}
          importDisabled={locked}
        />
      }
    />
  );
}

// An input fills its column and adds no width of its own (`size={1}`): the
// grid sets the width from the column's text. The grid's cell draws the
// focus outline, so the input drops its own ring.
const CELL_INPUT = "dohc-csv-cell w-full bg-transparent outline-none [text-align:inherit]";
const DELETE_BUTTON =
  "grid size-5 place-items-center rounded text-subtle transition-colors hover:bg-hover hover:text-danger";

// Enter/Shift+Enter and ArrowUp/ArrowDown step vertically between rows in the
// same column. Pressing Enter on the last row appends a new row when editable.
const handleCellKeyDown =
  (
    rowIndex: number,
    cellIndex: number,
    onEndEdit: (cellIndex: number) => void,
    onStepRow: (rowIndex: number, cellIndex: number, delta: -1 | 1, addIfLast: boolean) => void,
  ) =>
  (event: KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      onEndEdit(cellIndex);
      onStepRow(rowIndex, cellIndex, event.shiftKey ? -1 : 1, !event.shiftKey);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      onEndEdit(cellIndex);
      onStepRow(rowIndex, cellIndex, 1, false);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onEndEdit(cellIndex);
      onStepRow(rowIndex, cellIndex, -1, false);
    }
  };

const CsvTableHeader = memo(function CsvTableHeader({
  header,
  columnCount,
  columns,
  truncated,
  onUpdateCell,
  onEndEdit,
  onStepRow,
  onDeleteColumn,
  onAddColumn,
}: {
  header: string[];
  columnCount: number;
  columns: readonly DataGridColumn[];
  truncated?: boolean;
  onUpdateCell: (rowIndex: number, cellIndex: number, value: string) => void;
  onEndEdit: (cellIndex: number) => void;
  onStepRow: (rowIndex: number, cellIndex: number, delta: -1 | 1, addIfLast: boolean) => void;
  onDeleteColumn: (cellIndex: number) => void;
  onAddColumn: () => void;
}) {
  return (
    <thead>
      <tr>
        <DataGridGutterHeader aria-label="Row" />
        {Array.from({ length: columnCount }, (_, index) => (
          <DataGridHeaderCell key={index} column={index}>
            {/* A number column's name ends at its numbers' edge, so its
                Delete column sits on the left. */}
            <div
              className={`flex items-center gap-1 ${columns[index]?.numeric ? "flex-row-reverse" : ""}`}
            >
              <input
                data-testid="csv-cell"
                data-csv-row={0}
                data-csv-col={index}
                aria-label={`Header column ${index + 1}`}
                size={1}
                value={header[index] ?? ""}
                readOnly={truncated}
                onChange={(event) => onUpdateCell(0, index, event.target.value)}
                onKeyDown={handleCellKeyDown(0, index, onEndEdit, onStepRow)}
                onBlur={() => onEndEdit(index)}
                className={CELL_INPUT}
              />
              {!truncated ? (
                <DataGridColumnAction>
                  <button
                    type="button"
                    data-testid="csv-delete-column"
                    aria-label={`Delete column ${index + 1}`}
                    title="Delete column"
                    onClick={() => onDeleteColumn(index)}
                    className={DELETE_BUTTON}
                  >
                    <Trash2 size={12} aria-hidden />
                  </button>
                </DataGridColumnAction>
              ) : null}
            </div>
          </DataGridHeaderCell>
        ))}
        {!truncated ? (
          <th className={`${STICKY_HEADER} w-8 border-l border-line bg-panel-2 p-0`}>
            <IconButton
              data-testid="csv-add-column"
              aria-label="Add column"
              title="Add column"
              onClick={onAddColumn}
              className="mx-auto"
            >
              <Plus size={12} aria-hidden />
            </IconButton>
          </th>
        ) : null}
      </tr>
    </thead>
  );
});

const CsvTableRow = memo(function CsvTableRow({
  row,
  rowIndex,
  columnCount,
  truncated,
  onUpdateCell,
  onEndEdit,
  onStepRow,
  onDeleteRow,
}: {
  row: string[];
  rowIndex: number;
  columnCount: number;
  truncated?: boolean;
  onUpdateCell: (rowIndex: number, cellIndex: number, value: string) => void;
  onEndEdit: (cellIndex: number) => void;
  onStepRow: (rowIndex: number, cellIndex: number, delta: -1 | 1, addIfLast: boolean) => void;
  onDeleteRow: (rowIndex: number, at?: PointerPlace) => void;
}) {
  return (
    <DataGridRow>
      <DataGridGutter
        number={rowIndex}
        action={
          !truncated ? (
            <button
              type="button"
              data-testid="csv-delete-row"
              aria-label={`Delete row ${rowIndex}`}
              title="Delete row"
              onClick={(event) => {
                if (event.detail > 1) return;
                if (event.detail === 0) return onDeleteRow(rowIndex);
                event.currentTarget.blur();
                onDeleteRow(rowIndex, { x: event.clientX, y: event.clientY });
              }}
              className={DELETE_BUTTON}
            >
              <Trash2 size={12} aria-hidden />
            </button>
          ) : undefined
        }
      />
      {Array.from({ length: columnCount }, (_, cellIndex) => (
        <DataGridCell key={cellIndex} column={cellIndex}>
          <input
            data-testid="csv-cell"
            data-csv-row={rowIndex}
            data-csv-col={cellIndex}
            aria-label={`Row ${rowIndex} column ${cellIndex + 1}`}
            size={1}
            value={row[cellIndex] ?? ""}
            readOnly={truncated}
            onChange={(event) => onUpdateCell(rowIndex, cellIndex, event.target.value)}
            onKeyDown={handleCellKeyDown(rowIndex, cellIndex, onEndEdit, onStepRow)}
            onBlur={() => onEndEdit(cellIndex)}
            className={`${CELL_INPUT} text-ink`}
          />
        </DataGridCell>
      ))}
      {/* Under Add column, so the row's hairline runs to the table's edge. */}
      {!truncated ? <td aria-hidden className="border-t border-line" /> : null}
    </DataGridRow>
  );
});

// The table's quiet last row: clicking anywhere on the row adds a new row and
// focuses its first cell.
function CsvAddRow(props: { columnCount: number; onAddRow: () => void }) {
  return (
    <tr
      onClick={props.onAddRow}
      className="cursor-pointer transition-colors duration-75 hover:bg-hover"
    >
      <td className="h-7 border-t border-line pr-1 text-right">
        <button
          type="button"
          data-testid="csv-add-row"
          aria-label="Add row"
          title="Add row"
          onClick={(event) => {
            event.stopPropagation();
            props.onAddRow();
          }}
          className="ml-auto grid size-5 place-items-center rounded text-subtle transition-colors hover:bg-hover hover:text-ink"
        >
          <Plus size={12} aria-hidden />
        </button>
      </td>
      <td
        colSpan={props.columnCount + 1}
        className="border-t border-line px-2 text-[12px] text-subtle"
      >
        New row
      </td>
    </tr>
  );
}

export function CsvView({
  body,
  contentHash,
  contentRequestId,
  contentReadTicket,
  latestContentRequestId,
  refreshAfterConflict,
  workspaceId,
  path,
  onOpenPath,
  truncated,
  notUtf8,
  readOnly,
  reopenKey,
  switchReadPending,
  switchUnresyncedRef,
  localBuffer,
  csvSource,
  onShare,
  onError,
  onNotice,
}: {
  reopenKey?: number;
  switchReadPending: boolean;
  switchUnresyncedRef: { current: boolean };
  body: string;
  contentHash: string | null;
  contentRequestId: number;
  contentReadTicket: number;
  latestContentRequestId: number;
  refreshAfterConflict: () => void;
  workspaceId: string;
  path: string;
  onOpenPath?: (path: string) => void;
  // Why the table cannot take edits, kept apart so the chip can name the
  // right reason: the bounded read cut the file short, the file isn't UTF-8,
  // or the share is read-only.
  truncated?: boolean;
  notUtf8?: boolean;
  readOnly?: boolean;
  localBuffer: SharedLocalDocument;
  // Where the file comes from. Only a workspace's own CSV is offered Import
  // on its preview's bound.
  csvSource?: "workspace-file" | "received-share";
  onShare?: () => void;
  // A failed import is a toast and a Notices row, and a finished one a toast
  // with Undo.
  onError?: ReportButtonError;
  onNotice?: CsvNoticeCallback;
}) {
  const locked = Boolean(truncated || notUtf8 || readOnly);
  const [raw, setRaw] = useState(false);
  const importing = useImportRunning(workspaceId, path);
  const pendingUndoDismissRef = useRef<Array<() => void>>([]);
  const tableSessionRef = useRef(1);
  const deleteRunRef = useRef<DeleteRun | null>(null);
  const editedAfterDeleteRef = useRef(new Set<number>());
  const retirePendingUndos = useCallback(() => {
    tableSessionRef.current += 1;
    deleteRunRef.current = null;
    editedAfterDeleteRef.current.clear();
    for (const dismiss of pendingUndoDismissRef.current.splice(0)) dismiss();
  }, []);
  const clearDismiss = useCallback((dismiss?: () => void) => {
    if (!dismiss) return;
    const index = pendingUndoDismissRef.current.indexOf(dismiss);
    if (index >= 0) pendingUndoDismissRef.current.splice(index, 1);
  }, []);
  // The file the view shows, or null once it closes, so a late import answer
  // never opens or reports into a workspace or file the view has left.
  const target = useRef<{ workspaceId: string; path: string } | null>(null);
  useEffect(() => {
    target.current = { workspaceId, path };
    return () => {
      target.current = null;
    };
  }, [workspaceId, path]);
  useEffect(
    () => () => retirePendingUndos(),
    [workspaceId, path, reopenKey, locked, localBuffer, retirePendingUndos],
  );
  const draft = useAutosavedTextDraft({
    body,
    contentHash,
    contentRequestId,
    contentReadTicket,
    latestContentRequestId,
    refreshAfterConflict,
    workspaceId,
    path,
    disabled: locked,
    reopenKey,
    switchReadPending,
    switchUnresyncedRef,
    localBuffer,
  });
  const delimiter = delimiterForPath(path);
  // Source-of-truth rule: raw mode owns the draft string and never parses its
  // edits; table mode owns the row model, serializes only for persistence, and
  // recognizes that serialized draft identity instead of parsing its own output.
  const [grid, setGrid] = useState(() => {
    const initial = parseDelimitedRows(draft.draft, delimiter);
    return { ...initial, columns: csvColumns(initial.rows) };
  });
  const rows = grid.rows;
  const rowsRef = useRef(rows);
  const rawRef = useRef(raw);
  rawRef.current = raw;
  const undoScopeRef = useRef({ reopenKey, locked, localBuffer });
  undoScopeRef.current = { reopenKey, locked, localBuffer };
  const showRows = useCallback((nextRows: string[][], editedColumn?: number) => {
    rowsRef.current = nextRows;
    setGrid((shown) => ({
      ...shown,
      rows: nextRows,
      columns:
        editedColumn !== undefined && editedColumn < shown.columns.length
          ? shown.columns
          : csvColumns(nextRows),
    }));
  }, []);
  // A cell that loses focus, or takes Enter, ends its edit: its column is
  // found again, alone.
  const endEdit = useCallback((column: number) => {
    setGrid((shown) => {
      const current = shown.columns[column];
      if (!current) return shown;
      const next = csvColumn(shown.rows, column);
      if (
        next.numeric === current.numeric &&
        next.header === current.header &&
        next.cell === current.cell
      )
        return shown;
      const columns = [...shown.columns];
      columns[column] = next;
      return { ...shown, columns };
    });
  }, []);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const tableDraftIdentity = useRef<{
    text: string;
    delimiter: "," | "\t";
    newline: string;
    rowOffsets?: number[];
  }>({ text: draft.draft, delimiter, newline: grid.newline });

  const loadTable = useCallback(
    (text: string) => {
      const { rows, newline } = parseDelimitedRows(text, delimiter);
      tableDraftIdentity.current = { text, delimiter, newline };
      retirePendingUndos();
      rowsRef.current = rows;
      setGrid({ rows, newline, columns: csvColumns(rows) });
    },
    [delimiter, retirePendingUndos],
  );

  useEffect(() => {
    if (raw) return;
    // Compare with the newest draft, not this render's. A busy renderer can
    // deliver a cell edit before this effect runs for the render that showed
    // the table, and the edit has already recorded its own text as the table's
    // identity. Reading this render's draft then reparsed the old text, then
    // the edit's own output, and dropped the row offsets.
    const text = draftRef.current.getDraft();
    const identity = tableDraftIdentity.current;
    if (identity.text === text && identity.delimiter === delimiter) return;
    loadTable(text);
  }, [delimiter, draft.draft, raw, loadTable]);

  const offer =
    onOpenPath &&
    !locked &&
    csvSource === "workspace-file" &&
    rows.length > MAX_CSV_PREVIEW_ROWS + 1 &&
    isNormalizedRelativePath(path) &&
    path.split("/")[0]?.toLowerCase() !== "shared-with-me" &&
    /\.csv$/i.test(path);

  const setRows = useCallback(
    (nextRows: string[][], changedRowIndex?: number, editedColumn?: number) => {
      const previous = tableDraftIdentity.current;
      const { newline } = previous;
      let rowOffsets = previous.rowOffsets;
      let nextDraft: string;
      if (
        changedRowIndex !== undefined &&
        previous.delimiter === delimiter &&
        rowOffsets &&
        changedRowIndex + 1 < rowOffsets.length &&
        nextRows.length === rowsRef.current.length
      ) {
        const start = rowOffsets[changedRowIndex]!;
        const end =
          rowOffsets[changedRowIndex + 1]! -
          (changedRowIndex < nextRows.length - 1 ? newline.length : 0);
        const row = stringifyDelimitedRow(nextRows[changedRowIndex]!, delimiter);
        nextDraft = [previous.text.slice(0, start), row, previous.text.slice(end)].join("");
        const delta = row.length - (end - start);
        for (let index = changedRowIndex + 1; index < rowOffsets.length; index++) {
          rowOffsets[index]! += delta;
        }
      } else {
        rowOffsets = [];
        const bom = previous.text.startsWith("\uFEFF") ? "\uFEFF" : "";
        nextDraft = stringifyDelimitedRows(nextRows, delimiter, newline, rowOffsets, bom);
        if (nextRows.length && previous.text.endsWith("\n")) nextDraft += newline;
      }
      tableDraftIdentity.current = { text: nextDraft, delimiter, newline, rowOffsets };
      showRows(nextRows, editedColumn);
      draftRef.current.setDraft(nextDraft);
    },
    [delimiter, showRows],
  );

  const updateCell = useCallback(
    (rowIndex: number, cellIndex: number, value: string) => {
      editedAfterDeleteRef.current.add(rowIndex);
      const nextRows = [...rowsRef.current];
      while (nextRows.length <= rowIndex) nextRows.push([]);
      const nextRow = [...nextRows[rowIndex]!];
      // A sliced UTF-16 draft stays wide even after its last wide cell narrows.
      const narrowed =
        /[^\u0000-\u00ff]/.test(nextRow[cellIndex] ?? "") && !/[^\u0000-\u00ff]/.test(value);
      while (nextRow.length <= cellIndex) nextRow.push("");
      nextRow[cellIndex] = value;
      nextRows[rowIndex] = nextRow;
      setRows(nextRows, narrowed ? undefined : rowIndex, cellIndex);
    },
    [setRows],
  );

  const addRow = useCallback(() => {
    retirePendingUndos();
    const nextRows = rowsRef.current;
    if (nextRows.length === 0) {
      setRows([["column"], [""]]);
      return;
    }
    const width = Math.max(1, columnCountFor(nextRows));
    setRows([...nextRows, Array.from({ length: width }, () => "")]);
  }, [retirePendingUndos, setRows]);

  const addColumn = useCallback(() => {
    retirePendingUndos();
    const nextRows = rowsRef.current;
    if (nextRows.length === 0) {
      setRows([["column"]]);
      return;
    }
    const width = columnCountFor(nextRows);
    const newHeader = `column_${width + 1}`;
    const next = nextRows.map((row, index) => {
      const cells = [...row];
      while (cells.length < width) cells.push("");
      cells.splice(width, 0, index === 0 ? newHeader : "");
      return cells;
    });
    setRows(next);
  }, [retirePendingUndos, setRows]);

  const deleteRow = useCallback(
    (rowIndex: number) => {
      const previous = rowsRef.current;
      const removed = previous[rowIndex];
      if (!removed) return;
      let run = deleteRunRef.current;
      if (run) {
        run.dismiss?.();
        clearDismiss(run.dismiss);
      } else {
        retirePendingUndos();
        run = deleteRunRef.current = { rows: [] };
      }
      const session = tableSessionRef.current;
      const deleted = run.rows;
      deleted.push({ index: rowIndex, row: removed });
      setRows(previous.filter((_, index) => index !== rowIndex));
      let dismissNotice: (() => void) | undefined;
      const dismiss = onNotice?.(deletedWords(deleted), () => {
        if (
          deleteRunRef.current !== run ||
          rawRef.current ||
          undoScopeRef.current.locked ||
          undoScopeRef.current.reopenKey !== reopenKey ||
          undoScopeRef.current.localBuffer !== localBuffer ||
          tableSessionRef.current !== session ||
          target.current?.workspaceId !== workspaceId ||
          target.current?.path !== path
        )
          return;
        deleteRunRef.current = null;
        clearDismiss(dismissNotice);
        const updated = [...rowsRef.current];
        for (const { index, row } of deleted.toReversed()) updated.splice(index, 0, row);
        setRows(updated);
      });
      if (dismiss) {
        run.dismiss = dismissNotice = dismiss;
        pendingUndoDismissRef.current.push(dismiss);
      }
    },
    [
      clearDismiss,
      localBuffer,
      onNotice,
      path,
      reopenKey,
      retirePendingUndos,
      setRows,
      workspaceId,
    ],
  );

  const deleteColumn = useCallback(
    (cellIndex: number) => {
      const previous = rowsRef.current;
      if (previous.length === 0) return;
      const headerName = previous[0]?.[cellIndex]?.trim();
      retirePendingUndos();
      const session = tableSessionRef.current;
      const removedCells = previous.map((row) =>
        cellIndex < row.length ? row[cellIndex] : undefined,
      );
      const emptiedRows = new Set<number>();
      const filtered = previous.map((row) => row.filter((_, index) => index !== cellIndex));
      const emptiedTable = filtered.every((row) => row.length === 0);
      const next = emptiedTable
        ? []
        : filtered.map((row, rowIndex) => {
            if (row.length === 0) {
              emptiedRows.add(rowIndex);
              return [""];
            }
            return row;
          });
      setRows(next);
      let undone = false;
      let dismissNotice: (() => void) | undefined;
      const dismiss = onNotice?.(
        headerName ? `Deleted column "${headerName}".` : `Deleted column ${cellIndex + 1}.`,
        () => {
          if (
            undone ||
            rawRef.current ||
            undoScopeRef.current.locked ||
            undoScopeRef.current.reopenKey !== reopenKey ||
            undoScopeRef.current.localBuffer !== localBuffer ||
            tableSessionRef.current !== session ||
            target.current?.workspaceId !== workspaceId ||
            target.current?.path !== path
          )
            return;
          undone = true;
          clearDismiss(dismissNotice);
          if (emptiedTable) {
            setRows(previous);
            return;
          }
          const edited = editedAfterDeleteRef.current;
          const restored = rowsRef.current.map((row, rowIndex) => {
            const removed = removedCells[rowIndex];
            if (removed === undefined) {
              if (row.length <= cellIndex) return row;
              const cells = [...row];
              cells.splice(cellIndex, 0, "");
              return cells;
            }
            if (emptiedRows.has(rowIndex) && !edited.has(rowIndex)) {
              return [removed];
            }
            const cells = [...row];
            while (cells.length < cellIndex) cells.push("");
            cells.splice(cellIndex, 0, removed);
            return cells;
          });
          setRows(restored);
        },
      );
      if (dismiss) {
        dismissNotice = dismiss;
        pendingUndoDismissRef.current.push(dismiss);
      }
    },
    [
      clearDismiss,
      localBuffer,
      onNotice,
      path,
      reopenKey,
      retirePendingUndos,
      setRows,
      workspaceId,
    ],
  );

  const chooseMode = useCallback(
    (mode: CsvMode) => {
      if (mode === (raw ? "raw" : "table")) return;
      if (mode === "raw") {
        retirePendingUndos();
        setRaw(true);
        return;
      }
      const text = draftRef.current.getDraft();
      loadTable(text);
      setRaw(false);
    },
    [raw, retirePendingUndos, loadTable],
  );

  // The tab row's Import and the preview bound's run this one import.
  async function importToSqlite() {
    if (locked) return;
    const current = () =>
      target.current?.workspaceId === workspaceId && target.current.path === path;
    const hooks = { onOpenPath, onNotice, onError };
    try {
      const result = await importCsv(workspaceId, path);
      if (result && current()) imported(workspaceId, result, hooks);
    } catch (cause) {
      if (current()) onError?.(importFailed(path), cause, retryImport(workspaceId, path, hooks));
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="view-csv">
      <CsvViewActions
        onShare={onShare}
        saveState={draft.saveState}
        truncated={truncated}
        notUtf8={notUtf8}
        readOnly={readOnly}
        mode={raw ? "raw" : "table"}
        onModeChange={chooseMode}
        importing={importing}
        onImport={onOpenPath ? () => void importToSqlite() : undefined}
      />
      {raw ? (
        <textarea
          data-testid="csv-raw-editor"
          value={draft.draft}
          onChange={(event) => draft.setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (hasPrimaryModifier(event, window.dohcDesktop?.platform) && event.key === "s") {
              event.preventDefault();
              void draft.saveNow();
            }
          }}
          readOnly={locked}
          spellCheck={false}
          className="dohc-csv-raw-editor min-h-0 flex-1 resize-none bg-bg p-4 font-mono text-[13px] leading-relaxed text-ink outline-none read-only:text-muted"
        />
      ) : (
        <CsvTable
          rows={rows}
          columns={grid.columns}
          locked={locked}
          onUpdateCell={updateCell}
          onEndEdit={endEdit}
          onDeleteRow={deleteRow}
          onDeleteColumn={deleteColumn}
          onAddRow={addRow}
          onAddColumn={addColumn}
          importing={importing}
          onImport={offer ? () => void importToSqlite() : undefined}
        />
      )}
    </div>
  );
}

// A CSV as a table: its header, its first rows, Add row, and the preview's
// bound; or, with no header, the empty state.
export function CsvTable(props: {
  rows: string[][];
  columns: readonly DataGridColumn[];
  locked: boolean;
  onUpdateCell: (rowIndex: number, cellIndex: number, value: string) => void;
  onEndEdit: (cellIndex: number) => void;
  onDeleteRow: (rowIndex: number) => void;
  onDeleteColumn: (cellIndex: number) => void;
  onAddRow: () => void;
  onAddColumn: () => void;
  importing?: boolean;
  onImport?: () => void;
}) {
  const { rows, columns, locked } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [restAt, setRestAt] = useState<PointerPlace | null>(null);
  const deleteRow = useCallback(
    (rowIndex: number, at?: PointerPlace) => {
      setRestAt(at ?? null);
      props.onDeleteRow(rowIndex);
    },
    [props.onDeleteRow],
  );
  const pendingFocus = useRef<{ row: number; col: number } | null>(null);
  const previewRows = rows.slice(1, MAX_CSV_PREVIEW_ROWS + 1);
  const dataRowCount = Math.max(0, rows.length - 1);
  const columnCount = columnCountFor(rows);
  const focusCell = useCallback((row: number, col: number) => {
    const input = containerRef.current?.querySelector<HTMLInputElement>(
      `input[data-csv-row="${row}"][data-csv-col="${col}"]`,
    );
    if (input) {
      input.focus();
      return true;
    }
    return false;
  }, []);
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    if (focusCell(target.row, target.col)) pendingFocus.current = null;
  }, [rows, focusCell]);
  const addRowAndFocus = useCallback(
    (col = 0) => {
      pendingFocus.current = { row: Math.max(1, rows.length), col };
      props.onAddRow();
    },
    [props.onAddRow, rows.length],
  );
  const addColumnAndFocus = useCallback(() => {
    pendingFocus.current = { row: 0, col: columnCount };
    props.onAddColumn();
  }, [columnCount, props.onAddColumn]);
  const stepRow = useCallback(
    (rowIndex: number, cellIndex: number, delta: -1 | 1, addIfLast: boolean) => {
      const nextRow = rowIndex + delta;
      if (nextRow < 0) return;
      if (nextRow <= previewRows.length) {
        focusCell(nextRow, cellIndex);
        return;
      }
      const currentRow = rows[rowIndex];
      const hasContent = currentRow?.some((cell) => cell.trim() !== "") ?? false;
      if (addIfLast && hasContent && !locked && dataRowCount < MAX_CSV_PREVIEW_ROWS) {
        addRowAndFocus(cellIndex);
      }
    },
    [addRowAndFocus, dataRowCount, focusCell, locked, previewRows.length, rows],
  );
  const header = rows[0];
  if (!header) {
    return (
      <EmptyState
        data-testid="csv-empty-table"
        picture={EMPTY_ART.table}
        title="This table is empty."
      >
        {!locked ? (
          <>
            <SecondaryButton
              size="compact"
              onClick={() => addRowAndFocus(0)}
              className="inline-flex items-center gap-1.5"
              data-testid="csv-empty-add-row"
            >
              <Plus size={12} aria-hidden />
              Row
            </SecondaryButton>
            <SecondaryButton
              size="compact"
              onClick={addColumnAndFocus}
              className="inline-flex items-center gap-1.5"
              data-testid="csv-empty-add-column"
            >
              <Plus size={12} aria-hidden />
              Column
            </SecondaryButton>
          </>
        ) : null}
      </EmptyState>
    );
  }
  return (
    <div ref={containerRef} className="min-h-0 flex-1 overflow-auto p-4">
      {/* Room for Delete column: its 20px button and a 4px gap. */}
      <DataGrid
        columns={columns}
        headerRoom={locked ? 0 : 24}
        trailing={!locked}
        data-pointer-rest={restAt ? "" : undefined}
        onPointerMove={(event) => {
          if (restAt && Math.hypot(event.clientX - restAt.x, event.clientY - restAt.y) > 4)
            setRestAt(null);
        }}
        onPointerLeave={() => setRestAt(null)}
        onFocus={() => setRestAt(null)}
      >
        <CsvTableHeader
          header={header}
          columnCount={columnCount}
          columns={columns}
          truncated={locked}
          onUpdateCell={props.onUpdateCell}
          onEndEdit={props.onEndEdit}
          onStepRow={stepRow}
          onDeleteColumn={props.onDeleteColumn}
          onAddColumn={addColumnAndFocus}
        />
        <tbody>
          {previewRows.map((row, r) => (
            <CsvTableRow
              key={r}
              row={row}
              rowIndex={r + 1}
              columnCount={columnCount}
              truncated={locked}
              onUpdateCell={props.onUpdateCell}
              onEndEdit={props.onEndEdit}
              onStepRow={stepRow}
              onDeleteRow={deleteRow}
            />
          ))}
          {!locked ? (
            <CsvAddRow columnCount={columnCount} onAddRow={() => addRowAndFocus(0)} />
          ) : null}
        </tbody>
      </DataGrid>
      {dataRowCount > previewRows.length ? (
        <CsvPreviewBound
          rowCount={dataRowCount}
          importing={props.importing}
          onImport={props.onImport}
        />
      ) : null}
    </div>
  );
}

function CsvPreviewBound(props: { rowCount: number; importing?: boolean; onImport?: () => void }) {
  return (
    <p
      data-testid="csv-preview-bound"
      className="mb-0 mt-2 flex items-center gap-2 text-[12px] text-subtle"
    >
      Showing the first {MAX_CSV_PREVIEW_ROWS} of {props.rowCount} rows.
      {props.onImport && (
        <SecondaryButton
          size="row"
          data-testid="csv-bound-import"
          aria-busy={props.importing || undefined}
          onClick={props.onImport}
        >
          {props.importing ? (
            <LoaderCircle size={12} aria-hidden className="animate-spin" />
          ) : (
            <Database size={12} aria-hidden />
          )}
          Import to SQLite
        </SecondaryButton>
      )}
    </p>
  );
}

function columnCountFor(rows: string[][]): number {
  let count = rows[0]?.length ?? 0;
  const end = Math.min(rows.length, MAX_CSV_PREVIEW_ROWS + 1);
  for (let index = 1; index < end; index++) count = Math.max(count, rows[index]!.length);
  return count;
}

// Every column of the preview, found once per load and after any change
// other than a cell edit.
export function csvColumns(rows: string[][]): DataGridColumn[] {
  return Array.from({ length: columnCountFor(rows) }, (_, column) => csvColumn(rows, column));
}

// A column holds numbers when every non-empty cell of the preview is a
// finite number, and at least one is. Its widest cell is the one that draws
// widest in the column's font.
function csvColumn(rows: string[][], column: number): DataGridColumn {
  const numeric = holdsNumbers(rows, column);
  const measure = cellMeasure(numeric);
  let cell = "";
  let widest = 0;
  const end = Math.min(rows.length, MAX_CSV_PREVIEW_ROWS + 1);
  for (let index = 1; index < end; index++) {
    const text = rows[index]![column];
    if (!text) continue;
    const width = measure(text);
    if (width > widest) {
      cell = text;
      widest = width;
    }
  }
  return { numeric, header: rows[0]?.[column] ?? "", cell };
}

function holdsNumbers(rows: string[][], column: number): boolean {
  let found = false;
  const end = Math.min(rows.length, MAX_CSV_PREVIEW_ROWS + 1);
  for (let index = 1; index < end; index++) {
    const cell = rows[index]![column]?.trim();
    if (!cell) continue;
    if (!Number.isFinite(Number(cell))) return false;
    found = true;
  }
  return found;
}

function delimiterForPath(path: string): "," | "\t" {
  const ext = extensionOf(path);
  return ext === "tsv" || ext === "tab" ? "\t" : ",";
}

function parseDelimitedRows(text: string, delimiter: "," | "\t") {
  let newline: string | undefined;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let cellStarted = false;

  // Keep ordinary text in the source until a quote, bare CR or field boundary
  // splits the span. Long cells otherwise build a string node per character.
  let spanStart = text.startsWith("\uFEFF") ? 1 : 0;
  for (let index = spanStart; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') continue;
      if (spanStart < index) cell += text.slice(spanStart, index);
      if (text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = false;
      }
    } else if (char === '"' && !cellStarted) {
      quoted = true;
      cellStarted = true;
    } else if (char === delimiter || char === "\n") {
      row.push(cell + text.slice(spanStart, index));
      cell = "";
      cellStarted = false;
      if (char === "\n") {
        newline ??= text[index - 1] === "\r" ? "\r\n" : "\n";
        rows.push(row);
        row = [];
      }
    } else if (char === "\r") {
      cell += text.slice(spanStart, index);
    } else {
      cellStarted = true;
      continue;
    }
    spanStart = index + 1;
  }

  if (cellStarted || row.length > 0) {
    row.push(cell + text.slice(spanStart));
    rows.push(row);
  }
  return { rows, newline: newline ?? "\n" };
}

function stringifyDelimitedRow(row: string[], delimiter: "," | "\t"): string {
  return row
    .map((cell) =>
      (cell === "" && row.length === 1) || cell.includes(delimiter) || /["\r\n]/.test(cell)
        ? `"${cell.replace(/"/g, '""')}"`
        : cell,
    )
    .join(delimiter);
}

function stringifyDelimitedRows(
  rows: string[][],
  delimiter: "," | "\t",
  newline: string,
  rowOffsets: number[],
  bom: string,
): string {
  let position = bom.length;
  return (
    bom +
    rows
      .map((row, index) => {
        const serialized = stringifyDelimitedRow(row, delimiter);
        if (index <= MAX_CSV_PREVIEW_ROWS) {
          rowOffsets[index] = position;
          position += serialized.length + (index < rows.length - 1 ? newline.length : 0);
          rowOffsets[index + 1] = position;
        }
        return serialized;
      })
      .join(newline)
  );
}
