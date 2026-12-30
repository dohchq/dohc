import { parseAppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import { isDeepStrictEqual } from "node:util";
import { fieldValue, type ChangesetRow } from "./dataset-change-facts.js";
import type { HistoryTable } from "./dataset-sources.js";

/** Only an explicitly reversible edit in the unchanged approved contract can be replayed in reverse. */
export function datasetHistoryUndo(
  approved: DatasetRevision,
  operationName: string,
  revisionHash: string,
  receipt: unknown,
) {
  if (revisionHash !== approved.revisionSha256 || typeof receipt !== "string") return undefined;
  const operation = approved.definition.operations.find((item) => item.name === operationName);
  if (!operation?.reversible || operation.kind !== "edit" || operation.readOnly) return undefined;
  try {
    // History limits the receipts it lists in SQL. A single grid edit can restore a longer value.
    const result = parseAppBackendJson(JSON.parse(receipt));
    if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
    const { id, version, priorValues } = result;
    if (
      !(
        (typeof id === "string" && id.length > 0 && id.length <= 512) ||
        (typeof id === "number" && Number.isSafeInteger(id))
      ) ||
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      !priorValues ||
      typeof priorValues !== "object" ||
      Array.isArray(priorValues)
    )
      return undefined;
    const table = approved.definition.tables.find((item) => item.tableId === operation.tableId);
    const ids = Object.keys(priorValues);
    if (
      !ids.length ||
      ids.some(
        (fieldId) =>
          !operation.fieldIds.includes(fieldId) ||
          !table?.fields.some((field) => field.fieldId === fieldId),
      )
    )
      return undefined;
    return {
      operationId: operation.operationId,
      revision: approved.revision,
      revisionSha256: approved.revisionSha256,
      recordId: id,
      expectedVersion: version,
      fields: ids.map((fieldId) => ({
        fieldId,
        name: table!.fields.find((field) => field.fieldId === fieldId)!.name,
        value: priorValues[fieldId]!,
      })),
    };
  } catch {
    return undefined;
  }
}

/** Validate the receipt against the direct update, independently of what we can prove about earlier edits. */
export function matchesHistoryEdit(
  undo: NonNullable<ReturnType<typeof datasetHistoryUndo>>,
  row: ChangesetRow,
  table: HistoryTable,
  generated: boolean,
  later: ReadonlySet<number> | null | undefined,
): boolean {
  if (row.operation !== "update" || row.indirect || later === null) return false;
  if (table.version !== null) {
    const version = row.new[table.version];
    if (version !== undo.expectedVersion && version !== BigInt(undo.expectedVersion)) return false;
  }
  return undo.fields.every(({ fieldId, value }) => {
    const saved = table.fields.get(fieldId);
    if (!saved || later?.has(saved.column)) return false;
    const previous = row.old[saved.column];
    // Generated edits also return unchanged fields, which SQLite omits.
    return previous === undefined
      ? generated
      : isDeepStrictEqual(fieldValue(saved.field, previous), value);
  });
}
