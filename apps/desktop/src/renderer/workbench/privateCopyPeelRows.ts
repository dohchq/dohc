import type { UnifiedDiffLine } from "@dohc/workspace-contracts/text-diff";

type Line = {
  text: string;
  ending: string;
  change?: UnifiedDiffLine;
};

export type PeelRow = {
  current?: Line;
  proposed?: Line;
  showEnding: boolean;
  changed: boolean;
};

// The shared diff drops line endings and compacts long runs of context. Keep
// the original lines on the page, even when only the final newline changed.
function pageLines(text: string | null): Line[] {
  if (!text) return [];
  const lines: Line[] = [];
  let start = 0;
  for (const match of text.matchAll(/\r\n?|\n/gu)) {
    lines.push({ text: text.slice(start, match.index), ending: match[0] });
    start = match.index + match[0].length;
  }
  if (start < text.length) lines.push({ text: text.slice(start), ending: "" });
  return lines;
}

// The caller budgets enough diff lines for both complete pages. Pair edits
// within a run, leaving a gap on the shorter side until the next shared line.
export function alignPeel(
  before: string | null,
  after: string | null,
  diff: readonly UnifiedDiffLine[],
) {
  const current = pageLines(before);
  const proposed = pageLines(after);
  for (const line of diff) {
    if (line.kind === "removed" && line.oldLineNumber !== null)
      current[line.oldLineNumber - 1].change = line;
    if (line.kind === "added" && line.newLineNumber !== null)
      proposed[line.newLineNumber - 1].change = line;
  }
  const rows: PeelRow[] = [];
  const stops: number[] = [];
  let a = 0;
  let b = 0;
  while (a < current.length || b < proposed.length) {
    const left = current[a];
    const right = proposed[b];
    const oldLine = left && (left.change || !right?.change) ? current[a++] : undefined;
    const newLine = right && (right.change || !left?.change) ? proposed[b++] : undefined;
    const showEnding = !!oldLine && !!newLine && oldLine.ending !== newLine.ending;
    const changed = !oldLine || !newLine || oldLine.text !== newLine.text || showEnding;
    if (changed && !rows.at(-1)?.changed) stops.push(rows.length);
    rows.push({ current: oldLine, proposed: newLine, changed, showEnding });
  }
  return { rows, stops };
}
