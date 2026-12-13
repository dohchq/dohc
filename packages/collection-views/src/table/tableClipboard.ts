import type {
  CollectionIndexedValue,
  CollectionRecord,
  FieldDefinition,
} from "@dohc/workspace-contracts";
import type { TableHostCell } from "./TableView";

export type DisplayedValue = (
  record: CollectionRecord,
  field: FieldDefinition,
) => CollectionIndexedValue | undefined;

// Keep the value of a number or date intact across locales. Opaque resource keys
// and unresolved people or relations are never a substitute for a readable label.
function clipboardValue(
  field: FieldDefinition,
  indexed: CollectionIndexedValue | undefined,
  personLabel?: (id: string) => string | null,
): string | number | bigint | boolean {
  const value = indexed?.value;
  if (value == null || field.type === "button") return "";
  if (field.type === "person") return typeof value === "string" ? (personLabel?.(value) ?? "") : "";
  if (field.type === "relation") {
    const labels = new Map(
      indexed?.resolvedRelations.map(({ recordId, label }) => [recordId, label]),
    );
    return (Array.isArray(value) ? value : [value])
      .flatMap((key) => {
        const name = typeof key === "string" ? labels.get(key) : undefined;
        return name && name !== key ? [name] : [];
      })
      .join(", ");
  }
  if (field.type === "multi-select" && Array.isArray(value))
    return value.filter((item) => typeof item === "string").join(", ");
  return typeof value === "object" ? "" : value;
}

function tsvCell(
  value: string | number | bigint | boolean,
  singleColumn: boolean,
  singleRow: boolean,
) {
  // Match spreadsheet-safe CSV export. A negative number stays numeric.
  const text =
    typeof value === "string" && /^[\s\u0000-\u001f]*[=+\-@]/u.test(value)
      ? "'" + value
      : String(value);
  if (singleColumn) {
    // A trailing line break alone also means the end of a single-cell paste.
    if (!singleRow && text === "") return '""';
    if (singleRow && !/[\t\r\n]/.test(text)) return text;
  }
  return /["\t\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function copyCells(
  records: readonly CollectionRecord[],
  fields: readonly FieldDefinition[],
  read: DisplayedValue,
  hostCells?: ReadonlyMap<string, TableHostCell>,
  personLabel?: (id: string) => string | null,
): string {
  return records
    .map((record) =>
      fields
        .map((field) => {
          const host = hostCells?.get(field.name);
          return tsvCell(
            host
              ? (host.copyText?.(record) ?? "")
              : clipboardValue(field, read(record, field), personLabel),
            fields.length === 1,
            records.length === 1,
          );
        })
        .join("\t"),
    )
    .join("\r\n");
}
