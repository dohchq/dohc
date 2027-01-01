import { useLayoutEffect, useMemo, useState } from "react";
import { AccountGate } from "../AccountGate";
import type { CsvTable } from "../datasetCsv";
import { useListAccount } from "../listAccount";
import { dialogPanel, Overlay } from "../Overlay";
import {
  cellTypes,
  columnProblem,
  hasHeadings,
  readCells,
  suggestedColumns,
  type Column,
  type CellType,
} from "./canvasCells";
import { ImportList } from "./ImportList";
import type { CanvasContext, Point } from "./types";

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

function Review({ table, ...props }: Props & { table: CsvTable }) {
  const [header, setHeader] = useState(() => hasHeadings(table));
  const [edits, setEdits] = useState<Record<number, Partial<Column>>>({});
  const rows = useMemo(() => (header ? table.rows.slice(1) : table.rows), [table, header]);
  const suggestions = useMemo(() => suggestedColumns(table, header), [table, header]);
  const columns = suggestions.map((column, i) => ({ ...column, ...edits[i] }));
  const problem = columnProblem(columns, rows, header, suggestions);
  const shown = rows.slice(0, 50);
  return (
    <ImportList {...props} columns={columns} rows={rows} header={header} problem={problem}>
      {(nameInput, reset) => {
        const update = (i: number, change: Partial<Column>) => {
          setEdits({ ...edits, [i]: { ...edits[i], ...change } });
          reset();
        };
        return (
          <>
            <div className="cv-table-options">
              {nameInput}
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
                {rows.length.toLocaleString()} {rows.length === 1 ? "row" : "rows"} ×{" "}
                {columns.length} {columns.length === 1 ? "column" : "columns"}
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
          </>
        );
      }}
    </ImportList>
  );
}
