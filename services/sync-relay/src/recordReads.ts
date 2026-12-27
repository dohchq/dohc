import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetDescription } from "@dohc/security-contract/dataset";

/** A record must open through the same first, non-bulk read the phone and desktop use. */
export function firstTableRead(description: DatasetDescription, tableId: string) {
  return description.operations.find(
    (operation) =>
      operation.tableId === tableId &&
      operation.kind === "read" &&
      operation.readOnly &&
      operation.profile !== "bulk",
  );
}

/** Require one unambiguous row. Neither an echoed filter nor a converted SQLite key suffices. */
export function exactRecord(result: AppBackendJson, key: string, id: string | number): boolean {
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !Array.isArray(result.rows) ||
    result.rows.length !== 1 ||
    result.nextCursor !== null
  )
    return false;
  const row = result.rows[0];
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const { values, version } = row;
  return (
    row.id === id &&
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version > 0 &&
    !!values &&
    typeof values === "object" &&
    !Array.isArray(values) &&
    values[key] === id
  );
}
