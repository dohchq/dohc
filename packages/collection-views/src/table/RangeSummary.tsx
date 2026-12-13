import { useSyncExternalStore } from "react";
import { Sigma, SquareDashed } from "lucide-react";
import type { CellRange } from "./selection";
import type { DisplayedValue } from "./tableClipboard";
import type { TableCellStatuses } from "./TableView";

const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 12 });

export function RangeSummary({
  range,
  read,
  statuses,
}: {
  range: CellRange;
  read: DisplayedValue;
  statuses: TableCellStatuses;
}) {
  const { records, fields } = range;
  const summary = useSyncExternalStore(statuses.subscribe, () => {
    // Summing unrelated columns (such as cost and quantity) would give a meaningless result.
    const [field, more] = fields;
    if (!field || more || field.type !== "number") return null;
    let count = 0,
      sum = 0;
    for (const record of records) {
      const value = read(record, field)?.value;
      if (value == null) continue;
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      sum += value;
      count++;
    }
    return count && Number.isFinite(sum)
      ? "Sum " + format.format(sum) + " · Average " + format.format(sum / count)
      : null;
  });
  return (
    <div
      role="status"
      className="flex h-8 items-center gap-2 overflow-hidden border-t border-line bg-panel px-3 text-[12px] text-muted tabular-nums"
    >
      <SquareDashed size={14} aria-hidden className="shrink-0 text-hue-teal" />
      <span className="shrink-0 font-medium text-ink">{records.length * fields.length} cells</span>
      <span className="truncate">
        {records.length} loaded {records.length === 1 ? "row" : "rows"}
      </span>
      {summary && (
        <span className="ml-auto inline-flex min-w-0 items-center gap-1.5 text-ink" title={summary}>
          <Sigma size={13} aria-hidden className="shrink-0 text-hue-teal" />
          <span className="truncate">{summary}</span>
        </span>
      )}
    </div>
  );
}
