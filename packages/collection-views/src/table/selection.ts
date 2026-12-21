import { useMemo, useState, type SetStateAction } from "react";
import type { CollectionRecord, FieldDefinition } from "@dohc/workspace-contracts";

export interface TableCell {
  recordId: string;
  field: string;
}

interface Span {
  origin: TableCell;
  rows: Set<string>;
  columns: Set<string>;
}

export interface CellRange extends Span {
  records: CollectionRecord[];
  fields: FieldDefinition[];
}

const between = <T>(list: readonly T[], a: number, b: number) =>
  list.slice(Math.min(a, b), Math.max(a, b) + 1);

// Capture the identities inside the rectangle when the person makes it. A refresh
// may insert a row between the ends. That row was never part of the selection.
export function useTableSelection(ordered: CollectionRecord[], fields: FieldDefinition[]) {
  const [selected, setCurrent] = useState<TableCell | null>(null);
  const [span, setSpan] = useState<Span | null>(null);
  const setSelected = (cell: SetStateAction<TableCell | null>) => {
    setSpan(null);
    setCurrent(cell);
  };
  const extend = (origin: TableCell, row: number, column: number) => {
    const fromRow = ordered.findIndex((record) => record.id === origin.recordId);
    const fromColumn = fields.findIndex((field) => field.name === origin.field);
    const record = ordered[row],
      field = fields[column];
    if (!record || !field) return;
    const cell = { recordId: record.id, field: field.name };
    if (fromRow < 0 || fromColumn < 0 || (fromRow === row && fromColumn === column))
      return setSelected(cell);
    setCurrent(cell);
    // A vertical drag only changes the boundary rows.
    const columns = between(fields, fromColumn, column).map((item) => item.name);
    setSpan((previous) => ({
      origin,
      rows: new Set(between(ordered, fromRow, row).map((item) => item.id)),
      columns:
        previous &&
        previous.columns.size === columns.length &&
        columns.every((name) => previous.columns.has(name))
          ? previous.columns
          : new Set(columns),
    }));
  };
  const range = useMemo<CellRange | null>(() => {
    if (!span || !selected) return null;
    const records = ordered.filter((record) => span.rows.has(record.id));
    const columns = fields.filter((field) => span.columns.has(field.name));
    if (
      !records.some((r) => r.id === selected.recordId) ||
      !columns.some((f) => f.name === selected.field) ||
      records.length * columns.length < 2
    )
      return null;
    return { ...span, records, fields: columns };
  }, [ordered, fields, span, selected]);
  return { selected, setSelected, range, extend };
}

const edge = (position: number, length: number) => Math.max(0, Math.min(position, length - 1));

export function tableStep(
  key: string,
  jump: boolean,
  at: { row: number; column: number },
  height: number,
  width: number,
  pageRows: number,
): [number, number] | null {
  const { row, column } = at;
  switch (key) {
    case "ArrowLeft":
      return [row, jump ? 0 : edge(column - 1, width)];
    case "ArrowRight":
      return [row, jump ? width - 1 : edge(column + 1, width)];
    case "ArrowUp":
      return [jump ? 0 : edge(row - 1, height), column];
    case "ArrowDown":
      return [jump ? height - 1 : edge(row + 1, height), column];
    case "Home":
      return [jump ? 0 : row, 0];
    case "End":
      return [jump ? height - 1 : row, width - 1];
    case "PageUp":
      return jump ? null : [edge(row - pageRows, height), column];
    case "PageDown":
      return jump ? null : [edge(row + pageRows, height), column];
    default:
      return null;
  }
}
