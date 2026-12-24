import { NOT_UTF8_IMPORT, utf8Text } from "@dohc/workspace-contracts/file-text";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Overlay } from "./Overlay";
import { PrimaryButton, SecondaryButton } from "./ui/controls";
import { inputClass, selectClass } from "./collections/FieldForm";
import type { TransactionalDatasetDescription } from "./transactionalCollectionModel";
import {
  createCsvImportPlan,
  CsvExportChangedError,
  exportDatasetCsv,
  parseCsvImportReport,
  parseDatasetCsv,
  previewDatasetCsv,
  RETRYABLE,
  runCsvImport,
  suggestCsvMapping,
  type CsvImportPlan,
  type CsvImportRow,
  type CsvInvoke,
  type CsvInvokeMany,
  type CsvOutcome,
  type CsvPreview,
  type CsvPreviewRow,
  type CsvTable,
} from "./datasetCsv";

const OUTCOMES: Record<CsvOutcome, [row: string, count: string]> = {
  accepted: ["Saved", "saved"],
  refused: ["Refused", "refused"],
  failed: ["Not saved", "not saved"],
  uncertain: ["Unconfirmed", "unconfirmed"],
  pending: ["Not sent", "not sent"],
  invalid: ["Not sent", "with input errors"],
};
export interface DatasetCsvTransferDialogProps {
  /** On a canvas, where a Collection is a list. */
  canvas?: boolean;
  workspaceId: string;
  dataset: TransactionalDatasetDescription;
  tableId: string;
  initialSource?: { name: string; table: CsvTable; notice: string; clipboard?: true };
  invoke: CsvInvoke;
  invokeMany: CsvInvokeMany;
  /** Must finish saving before resolving. The retry report is saved before any import writes. */
  onSave(
    file: { name: string; content: string; contentType: string },
    signal: AbortSignal,
  ): Promise<void | { path: string }>;
  onDiscard(path: string, signal: AbortSignal): Promise<void>;
  onClose(): void;
  onImported?(): void;
  onError(fallback: string, error: unknown, retry: (() => void) | null): void;
}
export function DatasetCsvTransferDialog(props: DatasetCsvTransferDialogProps) {
  return (
    <ScopedTransfer
      key={JSON.stringify([props.workspaceId, props.dataset, props.tableId])}
      {...props}
    />
  );
}
function ScopedTransfer(props: DatasetCsvTransferDialogProps) {
  const table = props.dataset.tables.find((table) => table.tableId === props.tableId);
  const creates = props.dataset.operations.filter(
    (operation) =>
      operation.tableId === props.tableId && operation.kind === "create" && !operation.readOnly,
  );
  const reads = props.dataset.operations.filter(
    (operation) =>
      operation.tableId === props.tableId && operation.kind === "read" && operation.readOnly,
  );
  const [mode, setMode] = useState<"import" | "export">("import"),
    [createId, setCreateId] = useState(creates[0]?.operationId ?? ""),
    [readId, setReadId] = useState(reads[0]?.operationId ?? "");
  const suggest = (source: CsvTable | null | undefined, operationId: string) =>
    source
      ? suggestCsvMapping(
          source,
          table?.fields ?? [],
          creates.find((operation) => operation.operationId === operationId),
        )
      : [];
  const pasted = props.initialSource?.clipboard ? props.initialSource.table : null;
  const [csv, setCsv] = useState<CsvTable | null>(props.initialSource?.table ?? null),
    [mapping, setMapping] = useState<Array<string | null>>(() =>
      suggest(props.initialSource?.table, createId),
    ),
    [draft, setDraft] = useState("");
  const [plan, setPlan] = useState<CsvImportPlan | null>(null),
    [busy, setBusy] = useState(false),
    [invalid, setInvalid] = useState<string | null>(null),
    [raw, setRaw] = useState(false);
  const [exported, setExported] = useState<number | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [stop, setStop] = useState<{ controller: AbortController; asked: boolean } | null>(null);
  const importPlan = useRef<CsvImportPlan | null>(null);
  const report = useRef<string | null>(null);
  const alive = useRef(true),
    locked = useRef(false),
    active = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      active.current?.abort();
    };
  }, []);
  const create = creates.find((operation) => operation.operationId === createId),
    read = reads.find((operation) => operation.operationId === readId);
  const scope = (operationId: string) => ({
    workspaceId: props.workspaceId,
    datasetId: props.dataset.datasetId,
    revision: props.dataset.revision,
    revisionSha256: props.dataset.revisionSha256,
    operationId,
  });
  const preview = useMemo<{ value: CsvPreview | null; problem: string | null }>(() => {
    if (!csv || !create || !table) return { value: null, problem: null };
    try {
      return { value: previewDatasetCsv(csv, table.fields, create, mapping), problem: null };
    } catch (error) {
      return {
        value: null,
        problem: error instanceof Error ? error.message : "Check the field mapping.",
      };
    }
  }, [csv, create, table, mapping]);
  const rows = plan?.rows ?? preview.value?.rows ?? [];
  const problem = (row: CsvPreviewRow | CsvImportRow) =>
    row.errors.length > 0 ||
    ("outcome" in row && ["refused", "failed", "uncertain"].includes(row.outcome));
  const shown: Array<CsvPreviewRow | CsvImportRow> = [...rows]
    .sort((a, b) => Number(problem(b)) - Number(problem(a)))
    .slice(0, 100);
  const inputErrors = rows.filter((row) => row.errors.length).length;
  const ready = rows.length - inputErrors;
  const complete = !!plan && plan.rows.every((row) => row.outcome === "accepted");
  const previewFields =
    table?.fields.filter(
      (field) =>
        mapping.includes(field.fieldId) ||
        shown.some((row) => Object.hasOwn(row.values, field.fieldId)),
    ) ?? [];
  const counts = plan
    ? Object.entries(OUTCOMES)
        .flatMap(([state, [, words]]) => {
          const count = plan.rows.filter((row) => row.outcome === state).length;
          return count ? [`${count} ${words}`] : [];
        })
        .join(", ")
    : null;
  const baseName =
    (table?.name ?? "Collection").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 100) ||
    "Collection";
  function parse(text: string) {
    try {
      const parsed = parseDatasetCsv(text);
      setCsv(parsed);
      setInvalid(null);
      setPlan(null);
      importPlan.current = null;
      setMapping(suggest(parsed, createId));
    } catch (error) {
      setInvalid(error instanceof Error ? error.message : "Check the CSV file.");
      setCsv(null);
    }
  }
  async function task(action: (signal: AbortSignal) => Promise<void>, fallback: string) {
    if (locked.current || !alive.current) return;
    locked.current = true;
    setBusy(true);
    setInvalid(null);
    const controller = new AbortController();
    active.current = controller;
    try {
      await action(controller.signal);
    } catch (error) {
      if (alive.current && !controller.signal.aborted) {
        if (error instanceof CsvExportChangedError) setInvalid(error.message);
        else
          props.onError(fallback, error, () => {
            void task(action, fallback);
          });
      }
    } finally {
      if (alive.current) {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  const saveFile = async (
    file: { name: string; content: string; contentType: string },
    signal: AbortSignal,
  ) => {
    const result = await props.onSave(file, signal);
    signal.throwIfAborted();
    if (alive.current && result) setSavedPath(result.path);
    return result?.path ?? null;
  };
  const saveReport = (captured: CsvImportPlan, signal: AbortSignal) =>
    saveFile(
      {
        name: `${baseName}-import.json`,
        content: JSON.stringify(captured, null, 2),
        contentType: "application/json",
      },
      signal,
    );
  async function importRows(signal: AbortSignal) {
    if (!create || (!preview.value && !plan)) return;
    const captured =
      importPlan.current ?? plan ?? createCsvImportPlan(scope(create.operationId), preview.value!);
    if (!importPlan.current && !plan) {
      report.current = await saveReport(captured, signal);
      signal.throwIfAborted();
      if (!alive.current) return;
      setPlan(captured);
    }
    importPlan.current = captured;
    const halt = new AbortController();
    setStop({ controller: halt, asked: false });
    let frame: number | undefined;
    const result = await runCsvImport(
      captured,
      (request) => props.invokeMany(request, signal),
      AbortSignal.any([signal, halt.signal]),
      (checkpoint) => {
        if (!alive.current || signal.aborted) return;
        importPlan.current = checkpoint;
        if (frame !== undefined) return;
        frame = requestAnimationFrame(() => {
          frame = undefined;
          if (alive.current && !signal.aborted) setPlan(importPlan.current);
        });
      },
    ).finally(() => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (alive.current) setStop(null);
    });
    if (!alive.current || signal.aborted) return;
    importPlan.current = result;
    setPlan(result);
    props.onImported?.();
    const path = report.current;
    if (!path || result.rows.some((row) => row.outcome !== "accepted")) return;
    report.current = null;
    await discardReport(path, signal).catch((error: unknown) => {
      if (alive.current && !signal.aborted)
        props.onError("dohc could not remove the retry report.", error, () => {
          void task(
            (signal) => discardReport(path, signal),
            "dohc could not remove the retry report.",
          );
        });
    });
  }
  async function discardReport(path: string, signal: AbortSignal) {
    await props.onDiscard(path, signal);
    signal.throwIfAborted();
    if (alive.current) setSavedPath((current) => (current === path ? null : current));
  }
  const pending = plan?.rows.some((row) => RETRYABLE.has(row.outcome));
  return (
    <Overlay
      onClose={busy ? undefined : props.onClose}
      panelProps={{
        role: "dialog",
        "aria-modal": true,
        "aria-label": pasted
          ? "Paste as new records"
          : `Import or export ${props.canvas ? "list" : "Collection"}`,
        className:
          "dohc-elevated dohc-pop-in flex max-h-[90vh] w-[min(760px,92vw)] flex-col gap-4 overflow-auto rounded-xl border border-line bg-panel p-5 text-ink",
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-base font-semibold">
          {pasted ? "Paste new records into" : "Import or export"} {table?.name ?? "Collection"}
        </h2>
        <SecondaryButton
          disabled={stop ? stop.asked : busy}
          onClick={() => {
            if (!stop) return props.onClose();
            stop.controller.abort();
            setStop({ ...stop, asked: true });
          }}
        >
          {stop ? (stop.asked ? "Stopping…" : "Stop") : "Close"}
        </SecondaryButton>
      </div>
      {!props.initialSource && (
        <div className="flex gap-2">
          <SecondaryButton
            disabled={busy || !!plan}
            aria-pressed={mode === "import"}
            onClick={() => {
              setInvalid(null);
              setMode("import");
            }}
          >
            Import CSV
          </SecondaryButton>
          <SecondaryButton
            disabled={busy || !!plan}
            aria-pressed={mode === "export"}
            onClick={() => {
              setInvalid(null);
              setMode("export");
            }}
          >
            Export CSV
          </SecondaryButton>
        </div>
      )}
      {props.initialSource && (
        <>
          {!pasted && (
            <p className="m-0 text-[12px] text-ink">Source: {props.initialSource.name}</p>
          )}
          <p className="m-0 text-[13px] text-muted">{props.initialSource.notice}</p>
          {pasted && pasted.rows.length > 1 && !plan && (
            <label className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                disabled={busy}
                checked={csv !== pasted}
                onChange={(event) => {
                  const source = event.target.checked
                    ? {
                        headers: pasted.headers.map((_, i) => pasted.rows[0]?.[i] ?? ""),
                        rows: pasted.rows.slice(1),
                      }
                    : pasted;
                  setCsv(source);
                  setMapping(suggest(source, createId));
                }}
              />
              The first row contains field names
            </label>
          )}
        </>
      )}
      {mode === "import" ? (
        <>
          {!creates.length ? (
            <p className="m-0 text-[13px] text-muted">
              This Collection has no permitted create action.
            </p>
          ) : (
            <>
              {(!pasted || creates.length > 1) && (
                <label className="grid gap-1 text-[12px] text-muted">
                  Create action
                  <select
                    className={selectClass}
                    value={createId}
                    disabled={busy || !!plan}
                    onChange={(event) => {
                      setCreateId(event.target.value);
                      setMapping(suggest(csv, event.target.value));
                    }}
                  >
                    {creates.map((operation) => (
                      <option key={operation.operationId} value={operation.operationId}>
                        {operation.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!plan && !props.initialSource && (
                <>
                  <label className="grid gap-1 text-[12px] text-muted">
                    CSV file or saved import report
                    <input
                      type="file"
                      accept=".csv,.json,text/csv,application/json"
                      disabled={busy}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (!file) return;
                        void task(async (signal) => {
                          if (file.size > 16 * 1024 * 1024)
                            throw Error("Choose a file smaller than 16 MB.");
                          const decoded = utf8Text(new Uint8Array(await file.arrayBuffer()));
                          signal.throwIfAborted();
                          if (!alive.current) return;
                          if (decoded === null) throw Error(NOT_UTF8_IMPORT);
                          const text = decoded.replace(/^\uFEFF/, "");
                          if (file.name.toLowerCase().endsWith(".json")) {
                            if (!create || !table) return;
                            setPlan(
                              parseCsvImportReport(
                                text,
                                scope(create.operationId),
                                table.fields,
                                create,
                              ),
                            );
                          } else parse(text);
                        }, "dohc could not read this import file.");
                      }}
                    />
                  </label>
                  <details>
                    <summary className="cursor-pointer text-[12px] text-muted">Paste CSV</summary>
                    <textarea
                      aria-label="CSV text"
                      className={`${inputClass} mt-2 min-h-28 font-mono`}
                      value={draft}
                      disabled={busy}
                      onChange={(event) => setDraft(event.target.value)}
                    />
                    <SecondaryButton disabled={busy} onClick={() => parse(draft)}>
                      Preview CSV
                    </SecondaryButton>
                  </details>
                </>
              )}
              {csv && !plan && (
                <div className="grid gap-2">
                  {csv.headers.map((header, index) => (
                    <label
                      key={index}
                      className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 text-[13px] text-ink"
                    >
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span className="truncate font-medium">
                          {csv !== pasted && header ? header : `Column ${index + 1}`}
                        </span>
                        {pasted && (
                          <span
                            className="min-w-0 flex-1 truncate text-muted"
                            title={csv.rows[0]?.[index]}
                          >
                            {csv.rows[0]?.[index]}
                          </span>
                        )}
                      </span>
                      <ArrowRight size={14} className="text-subtle" aria-hidden />
                      <select
                        aria-label={`Field for column ${index + 1}`}
                        className={selectClass}
                        disabled={busy}
                        value={mapping[index] ?? ""}
                        onChange={(event) =>
                          setMapping((current) =>
                            current.map((field, position) =>
                              position === index ? event.target.value || null : field,
                            ),
                          )
                        }
                      >
                        <option value="">Skip column</option>
                        {table?.fields
                          .filter((field) => create?.fieldIds.includes(field.fieldId))
                          .map((field) => (
                            <option key={field.fieldId} value={field.fieldId}>
                              {field.name} ({field.type})
                            </option>
                          ))}
                      </select>
                    </label>
                  ))}
                </div>
              )}
              {pasted && !plan && mapping.includes(null) && (
                <p className="m-0 text-[12px] text-warning" role="status">
                  {mapping.filter((field) => field === null).length} of {mapping.length} columns
                  will be skipped.
                </p>
              )}
              {preview.problem && !plan ? (
                <p role="alert" className="m-0 text-[12px] text-danger">
                  {preview.problem}
                </p>
              ) : null}
              {rows.length > 0 && (
                <>
                  <p className="m-0 text-[12px] text-muted">
                    {rows.length} {rows.length === 1 ? "row" : "rows"}
                    {inputErrors
                      ? `, ${inputErrors} with input errors${pasted && !plan ? " will be skipped" : ""}`
                      : ""}
                  </p>
                  <div className="max-h-64 shrink-0 overflow-auto rounded-lg border border-line bg-bg">
                    <table className="w-full border-collapse text-left text-[12px]">
                      <thead className="sticky top-0 bg-panel-2 text-muted">
                        <tr>
                          <th className="p-2">Row</th>
                          {previewFields.map((field) => (
                            <th key={field.fieldId} className="max-w-64 truncate p-2" scope="col">
                              {field.name}
                            </th>
                          ))}
                          <th className="p-2">Result</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((row) => (
                          <tr key={row.row} className="border-t border-line">
                            <td className="w-12 p-2 text-muted tabular-nums">
                              {csv === pasted && pasted ? row.row - 1 : row.row}
                            </td>
                            {previewFields.map((field) => {
                              const value = row.values[field.fieldId];
                              const text =
                                value === undefined
                                  ? "—"
                                  : value === null
                                    ? "Empty"
                                    : typeof value === "object"
                                      ? JSON.stringify(value)
                                      : String(value);
                              return (
                                <td
                                  key={field.fieldId}
                                  title={text}
                                  className={`max-w-72 truncate border-l border-line/60 px-2 py-2 text-[13px] ${typeof value === "number" ? "tabular-nums" : ""}`}
                                >
                                  {text}
                                </td>
                              );
                            })}
                            <td
                              className={`min-w-28 border-l border-line/60 p-2 ${problem(row) ? "text-warning" : !("outcome" in row) || row.outcome === "accepted" ? "text-hue-teal" : "text-muted"}`}
                            >
                              {row.errors.join(" ") ||
                                ("outcome" in row
                                  ? `${OUTCOMES[row.outcome][0]}${row.message ? `: ${row.message}` : ""}`
                                  : "Ready")}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {rows.length > 100 && (
                    <p className="m-0 text-[12px] text-muted">
                      Showing 100 rows, problems first. The saved report includes every row.
                    </p>
                  )}
                </>
              )}
              <details className="grid gap-1 text-[12px] text-muted">
                <summary className="cursor-pointer">Details</summary>
                <p className="m-0">
                  Each row saves as its own record through this create action. A refused row does
                  not undo or stop the others.
                </p>
                {!plan && !props.initialSource && (
                  <p className="m-0">
                    Empty cells use the field default, or stay empty. Use JSON arrays for multiple
                    options and JSON keys for relations.
                  </p>
                )}
                {!plan && !pasted && (
                  <p className="m-0">
                    Save the retry report before importing so you can resume without duplicates.
                  </p>
                )}
              </details>
              {counts && (
                <p role="status" className="m-0 text-[12px] text-ink">
                  {counts}
                </p>
              )}
              {plan?.rows.some((row) => row.outcome === "uncertain") ? (
                <p className="m-0 text-[12px] text-warning">
                  An unconfirmed row may already be saved. Retry this import with the same report to
                  check its result.
                </p>
              ) : null}
              <div className="flex flex-wrap justify-end gap-2">
                {pasted && complete ? (
                  <PrimaryButton disabled={busy} onClick={props.onClose}>
                    Back to table
                  </PrimaryButton>
                ) : (
                  <>
                    {plan && (
                      <SecondaryButton
                        disabled={busy}
                        onClick={() =>
                          void task(async (signal) => {
                            await saveReport(plan, signal);
                          }, "dohc could not save the import report.")
                        }
                      >
                        Save updated report
                      </SecondaryButton>
                    )}
                    <PrimaryButton
                      disabled={
                        busy ||
                        (plan ? !pending : !preview.value?.rows.some((row) => !row.errors.length))
                      }
                      onClick={() => void task(importRows, "dohc could not start this import.")}
                    >
                      {busy
                        ? "Importing…"
                        : plan
                          ? "Resume import"
                          : pasted
                            ? ready
                              ? `Add ${ready} ${ready === 1 ? "record" : "records"}`
                              : "Add records"
                            : "Save retry report and import"}
                    </PrimaryButton>
                  </>
                )}
              </div>
            </>
          )}
        </>
      ) : (
        <>
          {!reads.length ? (
            <p className="m-0 text-[13px] text-muted">
              This Collection has no permitted read action.
            </p>
          ) : (
            <>
              <label className="grid gap-1 text-[12px] text-muted">
                Read action
                <select
                  className={selectClass}
                  value={readId}
                  disabled={busy}
                  onChange={(event) => setReadId(event.target.value)}
                >
                  {reads.map((operation) => (
                    <option key={operation.operationId} value={operation.operationId}>
                      {operation.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="m-0 text-[12px] text-muted">
                Export includes only fields this read action exposes.
              </p>
              <label className="flex items-center gap-2 text-[12px]">
                <input
                  type="checkbox"
                  checked={raw}
                  disabled={busy}
                  onChange={(event) => setRaw(event.target.checked)}
                />
                Export raw cell values
              </label>
              <p className="m-0 text-[12px] text-muted">
                {raw
                  ? "Raw text can run as spreadsheet formulas. Choose raw values only for tools that treat cells as plain data."
                  : "Spreadsheet-safe export adds a leading apostrophe to formula-like text, which changes those exported values."}
              </p>
              {exported !== null && (
                <p role="status" className="m-0 text-[12px] text-ink">
                  Exported {exported} {exported === 1 ? "row" : "rows"}
                </p>
              )}
              <div className="flex justify-end">
                <PrimaryButton
                  disabled={busy || !read}
                  onClick={() =>
                    void task(async (signal) => {
                      if (!read || !table) return;
                      setExported(null);
                      setSavedPath(null);
                      const result = await exportDatasetCsv({
                        scope: scope(read.operationId),
                        operation: read,
                        fields: table.fields,
                        invoke: props.invoke,
                        signal,
                        spreadsheetSafe: !raw,
                      });
                      signal.throwIfAborted();
                      await saveFile(
                        {
                          name: `${baseName}.csv`,
                          content: result.content,
                          contentType: "text/csv;charset=utf-8",
                        },
                        signal,
                      );
                      if (alive.current && !signal.aborted) setExported(result.rows);
                    }, "dohc could not export this Collection.")
                  }
                >
                  {busy ? "Exporting…" : "Export CSV"}
                </PrimaryButton>
              </div>
            </>
          )}
        </>
      )}
      {invalid && (
        <p role="alert" className="m-0 text-[12px] text-danger">
          {invalid}
        </p>
      )}
      {savedPath && (
        <p role="status" className="m-0 break-all text-[12px] text-muted">
          Saved in this workspace: {savedPath}
        </p>
      )}
    </Overlay>
  );
}
