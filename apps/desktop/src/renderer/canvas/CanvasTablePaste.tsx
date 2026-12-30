import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Table2, X } from "lucide-react";
import {
  HELD_COLLECTIONS_REFUSALS,
  KEEPABLE_COLLECTIONS_REFUSALS,
  readCollectionsRefusal,
} from "../../ipc/errorWords";
import { AccountGate } from "../AccountGate";
import { bridge } from "../bridge";
import { RETRYABLE, runCsvImport, type CsvTable } from "../datasetCsv";
import { ipcErrorMessage } from "../ipcError";
import { useListAccount } from "../listAccount";
import { dialogPanel, Overlay } from "../Overlay";
import { useCollectionTask } from "../useCollectionRequest";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  cellTypes,
  columnProblem,
  hasHeadings,
  prepareTable,
  readCells,
  suggestedColumns,
  type Column,
  type CellType,
} from "./canvasCells";
import { reportInstallationFailure } from "../shell/installationNotices";
import { listNames, type TableSource } from "./canvasNewList";
import { KeepTablesHere } from "./keepTablesHere";
import type { CanvasContext, Point } from "./types";
import "./tablePaste.css";

type Props = {
  ctx: CanvasContext;
  text: string;
  at?: Point;
  synced: boolean;
  close(): void;
  pasteText(): void;
};

export function CanvasTablePaste(props: Props) {
  // An account gate normally reopens a list. Reopening this form would offer
  // the same clipboard again with a new table and fresh retry identities.
  const { phase } = useListAccount();
  useLayoutEffect(() => {
    if (phase === "closing") props.close();
  }, [phase, props.close]);
  const parsed = useMemo(() => {
    try {
      return readCells(props.text);
    } catch (error) {
      return error instanceof Error ? error.message : "Check the pasted cells.";
    }
  }, [props.text]);
  if (typeof parsed === "string")
    return (
      <Overlay
        onClose={props.close}
        panelProps={{ ...dialogPanel("Paste as table"), className: "cv-panel" }}
      >
        <header>
          <h2>Couldn’t read this range</h2>
        </header>
        <p role="alert">{parsed}</p>
        <footer>
          <button className="cv-btn" autoFocus onClick={props.close}>
            Cancel
          </button>
          <button className="cv-primary" onClick={props.pasteText}>
            Paste as text
          </button>
        </footer>
      </Overlay>
    );
  return (
    <AccountGate
      pending={
        <Overlay
          onClose={props.close}
          panelProps={{ ...dialogPanel("Paste as table"), className: "cv-panel" }}
        >
          Opening table preview…
        </Overlay>
      }
    >
      <Review {...props} table={parsed} />
    </AccountGate>
  );
}

type Attempt = ReturnType<typeof prepareTable> & { source?: TableSource; report?: string };

function interrupted(ctx: CanvasContext, job: Attempt) {
  const name = job.list.definition.name;
  const saved = job.plan.rows.filter((row) => row.outcome === "accepted").length;
  const message =
    saved === job.plan.rows.length
      ? `${name} is ready in the Library.` +
        (job.report
          ? ` You can delete ${job.report} from that home. It still contains the pasted values.`
          : "")
      : job.report
        ? `Open ${name} from the Library. ${saved} of ${job.plan.rows.length} rows confirmed. Resume with ${job.report} in Import or export CSV.`
        : `Check the Library for ${name}. No rows were sent. If the table is there, paste into it to add the rows.`;
  if (ctx.appEdits?.live.current === false)
    return reportInstallationFailure({
      message: "You left " + ctx.title + ". " + message,
      serverUrl: null,
    });
  // Leave placement to the user. The active version or account may have changed.
  ctx.refresh();
  ctx.notice(message);
}

function Review({ ctx, at, table, close, pasteText, synced }: Props & { table: CsvTable }) {
  const { workspaceId } = ctx;
  const { taken, make } = listNames(ctx, useWorkspaceSession());
  const { account, changing } = useListAccount();
  const [name, setName] = useState(() => {
    let free = "Pasted table";
    for (let n = 2; taken(free); n++) free = "Pasted table " + n;
    return free;
  });
  const [header, setHeader] = useState(() => hasHeadings(table));
  const [edits, setEdits] = useState<Record<number, Partial<Column>>>({});
  const rows = useMemo(() => (header ? table.rows.slice(1) : table.rows), [table, header]);
  const suggestions = useMemo(() => suggestedColumns(table, header), [table, header]);
  const columns = suggestions.map((column, i) => ({ ...column, ...edits[i] }));
  const problem = columnProblem(columns, rows, header, suggestions);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [stop, setStop] = useState<AbortController>();
  const [saved, setSaved] = useState(0);
  const attempt = useRef<Attempt | null>(null);
  const { run, locked } = useCollectionTask();
  // An in-flight save handles its own late reply. A stopped import can also
  // be closed from outside, without the user pressing Open table.
  const origin = useRef(ctx);
  useLayoutEffect(
    () => () => {
      const job = attempt.current;
      if (job && !locked.current) queueMicrotask(() => interrupted(origin.current, job));
    },
    [locked],
  );
  const created = attempt.current?.source;
  const refusal = readCollectionsRefusal(error);
  const held = refusal && HELD_COLLECTIONS_REFUSALS.includes(refusal.kind);
  const retryable = attempt.current?.plan.rows.some((r) => RETRYABLE.has(r.outcome));
  const update = (i: number, change: Partial<Column>) => {
    setEdits({ ...edits, [i]: { ...edits[i], ...change } });
    reset();
  };
  function reset() {
    attempt.current = null;
    setError(null);
  }
  function finish(source?: TableSource) {
    attempt.current = null;
    close();
    if (source) {
      ctx.refresh();
      ctx.open(source, at);
    }
  }

  async function save(signal: AbortSignal) {
    setError(null);
    const job: Attempt =
      attempt.current ??
      prepareTable(workspaceId, bridge().platform, name, taken, columns, rows, header);
    attempt.current = job;
    try {
      if (!job.source) {
        const { source, revision } = await make(job.list);
        job.source = source;
        job.plan.scope.revision = revision.revision;
        job.plan.scope.revisionSha256 = revision.revisionSha256;
      }
      signal.throwIfAborted();
      if (!job.report) {
        const report = await bridge().createWorkspaceFile({
          workspaceId,
          relativePath: "Table-import-" + crypto.randomUUID() + ".json",
          initialText: JSON.stringify(job.plan, null, 2),
          exclusive: true,
        });
        job.report = report.path;
      }
      signal.throwIfAborted();
      const halt = new AbortController();
      setStop(halt);
      const datasetPath = job.source.path;
      job.plan = await runCsvImport(
        job.plan,
        async ({ datasetId, ...input }) => {
          const result = await bridge().dataset({
            ...input,
            action: "invokeMany",
            datasetPath,
            expectedDatasetId: datasetId,
            account,
            ...(!synced || !account ? { onlyHere: true as const } : {}),
          });
          if (result.kind !== "invoked-many") throw Error("Couldn’t confirm these rows.");
          return result.rows;
        },
        AbortSignal.any([signal, halt.signal]),
        (progress) => {
          job.plan = progress;
          if (!signal.aborted)
            setSaved(progress.rows.filter((r) => r.outcome === "accepted").length);
        },
      );
      signal.throwIfAborted();
      setStop(undefined);
      const failed = job.plan.rows.find((r) => r.outcome !== "accepted");
      if (failed) {
        setError(failed.message || "Stopped before all rows were saved.");
        return;
      }
      try {
        await bridge().deleteWorkspacePath({ workspaceId, relativePath: job.report });
        delete job.report;
      } catch (cause) {
        if (!signal.aborted)
          ctx.report(
            `The table is ready. You can delete ${job.report} from this home. It contains the pasted values.`,
            cause,
          );
      }
      signal.throwIfAborted();
      finish(job.source);
      ctx.notice(
        name.trim() + " · " + rows.length + " " + (rows.length === 1 ? "row" : "rows") + " saved",
      );
    } finally {
      if (signal.aborted && attempt.current === job) interrupted(ctx, job);
    }
  }
  const leave = () => finish(created);
  const shown = rows.slice(0, 50);
  return (
    <Overlay
      onClose={busy ? undefined : leave}
      panelProps={{ ...dialogPanel("Paste as table"), className: "cv-panel cv-table-paste" }}
    >
      <header>
        <h2>
          <Table2 size={18} />
          Paste as table
        </h2>
        <button className="cv-icon" disabled={busy} onClick={leave} aria-label="Close">
          <X size={17} />
        </button>
      </header>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !problem && !changing && !held && (!created || retryable))
            void run(setBusy, save, (cause) => setError(cause));
        }}
      >
        <fieldset disabled={busy || !!created}>
          <div className="cv-table-options">
            <label>
              Table name
              <input
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  reset();
                }}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={header}
                disabled={table.rows.length < 2}
                onChange={(e) => {
                  setHeader(e.target.checked);
                  reset();
                }}
              />
              Use first row as headers
            </label>
          </div>
          <div className="cv-table-count">
            <strong>
              {rows.length.toLocaleString()} {rows.length === 1 ? "row" : "rows"} × {columns.length}{" "}
              {columns.length === 1 ? "column" : "columns"}
            </strong>
            {rows.length > shown.length && " · First 50 shown"}
            <span>Values only · Formulas won’t run</span>
          </div>
          <div className="cv-table-sample" tabIndex={0}>
            <table aria-label="Pasted cells">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  {columns.map((column, i) => (
                    <th key={i} scope="col">
                      <input
                        aria-label={"Column " + (i + 1) + " name"}
                        value={column.name}
                        onChange={(e) => update(i, { name: e.target.value })}
                      />
                      <select
                        aria-label={"Column " + (i + 1) + " type"}
                        value={column.type}
                        onChange={(e) => update(i, { type: e.target.value as CellType })}
                      >
                        {Object.entries(cellTypes).map(([type, label]) => (
                          <option key={type} value={type}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((row, n) => (
                  <tr key={n}>
                    <th scope="row">{n + (header ? 2 : 1)}</th>
                    {row.map((cell, i) => (
                      <td key={i} data-number={columns[i]!.type === "number" || undefined}>
                        <div>{cell}</div>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </fieldset>
        {busy || created ? (
          <div role="status">
            {stop || created ? saved + " of " + rows.length + " rows saved" : "Creating table…"}
            {created &&
              !busy &&
              (attempt.current?.report
                ? " · Resume from " + attempt.current.report + " in Import or export CSV."
                : " · No rows sent yet.")}
          </div>
        ) : (
          <div className="cv-table-help">
            Saved in your Library. Placing the table here doesn’t grant access to its rows. A retry
            report keeps the values in this home until all rows save.
            {synced && " Anyone with access to the home folder can read the report."}
          </div>
        )}
        {(problem || error !== null) && (
          <div role="alert">
            {problem ||
              refusal?.words ||
              (typeof error === "string"
                ? error
                : ipcErrorMessage(error, "Couldn’t save the table."))}
            {refusal && KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind) && (
              <KeepTablesHere ctx={ctx} onKept={() => setError(null)} />
            )}
          </div>
        )}
        <footer>
          {!created && !busy && (
            <button className="cv-btn" type="button" onClick={pasteText}>
              Paste as text
            </button>
          )}
          {busy ? (
            stop && (
              <button className="cv-btn" type="button" onClick={() => stop.abort()}>
                Stop
              </button>
            )
          ) : (
            <>
              <button className="cv-btn" type="button" onClick={leave}>
                {created ? "Open table" : "Cancel"}
              </button>
              {(!created || retryable) && (
                <button
                  className="cv-primary"
                  disabled={!!problem || !!held || changing || !name.trim()}
                >
                  {created ? "Resume" : attempt.current ? "Try again" : "Create table"}
                </button>
              )}
            </>
          )}
        </footer>
      </form>
    </Overlay>
  );
}
