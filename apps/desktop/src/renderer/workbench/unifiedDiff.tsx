import type { UnifiedDiffLine } from "@dohc/workspace-contracts/text-diff";
import type { ReactNode } from "react";

export * from "@dohc/workspace-contracts/text-diff";

// A changed line's text, with its changed words inside <ins> or <del>, which
// screen readers announce as an insertion or a deletion. A deleted word keeps
// its line-through, so the two differ without color.
function LineText({ line }: { line: UnifiedDiffLine }) {
  if (line.text.length === 0) return " ";
  if (!line.words || line.words.length === 0) return line.text;
  const Mark = line.kind === "added" ? "ins" : "del";
  const fill = line.kind === "added" ? "bg-success/30 no-underline" : "bg-danger/30";
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const [start, end] of line.words) {
    if (start > offset) parts.push(line.text.slice(offset, start));
    parts.push(
      <Mark key={start} className={`rounded-xs ${fill}`}>
        {line.text.slice(start, end)}
      </Mark>,
    );
    offset = end;
  }
  if (offset < line.text.length) parts.push(line.text.slice(offset));
  return parts;
}

// The shared diff-lines block (history diff page, versions compare page,
// proposal review): old/new gutters, a quiet +/− mark, then the text. A
// changed line is tinted with a bar at its edge; the mark says which way it
// changed without color. Screen readers hear the line's prefix instead.
export function UnifiedDiffLines(props: { lines: UnifiedDiffLine[]; testId?: string }) {
  return (
    <div
      data-testid={props.testId}
      className="overflow-x-hidden py-2 font-mono text-[12px] leading-5"
    >
      {props.lines.map((line, index) =>
        // Keyed by position alone. The list is rebuilt whole whenever the diff
        // changes, and a key that interpolates the line text copies every
        // rendered body into a string for React to hash — up to the whole
        // file, for one 10 MiB line.
        line.kind === "note" ? (
          <div
            key={index}
            data-kind={line.kind}
            className="mx-4 my-0.5 flex min-h-6 items-center rounded-md px-2 font-sans text-[11px] text-subtle"
          >
            {line.text}
          </div>
        ) : (
          <div
            key={index}
            data-kind={line.kind}
            className={`grid min-w-0 grid-cols-[40px_40px_10px_minmax(0,1fr)] pl-3.5 ${
              line.kind === "added"
                ? "bg-success/8 text-ink"
                : line.kind === "removed"
                  ? "bg-danger/8 text-ink"
                  : "text-muted"
            }`}
          >
            <span aria-hidden className="select-none pr-3 text-right text-[11px] text-subtle">
              {line.oldLineNumber ?? ""}
            </span>
            <span aria-hidden className="select-none pr-3 text-right text-[11px] text-subtle">
              {line.newLineNumber ?? ""}
            </span>
            <span aria-hidden className="select-none text-[11px] text-muted">
              {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : ""}
            </span>
            <code className="min-w-0 whitespace-pre-wrap break-words pr-3 font-inherit text-inherit">
              {line.kind === "context" ? null : (
                <span className="sr-only select-none">
                  {line.kind === "added" ? "Added: " : "Removed: "}
                </span>
              )}
              <LineText line={line} />
            </code>
          </div>
        ),
      )}
    </div>
  );
}

/// The five cells of the bar beside a diff's counts: one per line while the
/// change is five lines or fewer, else shared in proportion, with at least
/// one cell for each side that has lines.
export function diffStatCells(added: number, removed: number): ("added" | "removed" | "none")[] {
  const total = added + removed;
  let addedCells = added;
  let removedCells = removed;
  if (total > 5) {
    addedCells = Math.round((added / total) * 5);
    if (added > 0) addedCells = Math.max(1, addedCells);
    if (removed > 0) addedCells = Math.min(4, addedCells);
    removedCells = 5 - addedCells;
  }
  return Array.from({ length: 5 }, (_, cell) =>
    cell < addedCells ? "added" : cell < addedCells + removedCells ? "removed" : "none",
  );
}

/// A diff's size in lines: `+2 −2` and the bar. Screen readers hear the
/// counts in words instead.
export function DiffCounts(props: { counts: { added: number; removed: number }; testId?: string }) {
  const { added, removed } = props.counts;
  return (
    <span
      data-testid={props.testId}
      className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px]"
    >
      <span className="sr-only">
        {added} {added === 1 ? "line" : "lines"} added, {removed} {removed === 1 ? "line" : "lines"}{" "}
        removed
      </span>
      <span aria-hidden className="text-success">
        +{added}
      </span>
      <span aria-hidden className="text-danger">
        −{removed}
      </span>
      <span aria-hidden className="flex gap-0.5">
        {diffStatCells(added, removed).map((cell, index) => (
          <span
            key={index}
            className={`size-[7px] rounded-xs ${
              cell === "added" ? "bg-success" : cell === "removed" ? "bg-danger" : "bg-line"
            }`}
          />
        ))}
      </span>
    </span>
  );
}
