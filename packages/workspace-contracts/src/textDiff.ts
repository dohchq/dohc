/**
 * A line-by-line comparison of two texts, with the changed words of each line that was edited, bounded in work and in
 * what it builds. The desktop's History and the phone's change view draw it.
 */

type DiffLine = {
  kind: "context" | "added" | "removed";
  text: string;
};

/// A changed span of a line's text: [start, end) in UTF-16 units.
type WordRange = readonly [start: number, end: number];

export type UnifiedDiffLine = {
  kind: DiffLine["kind"] | "note";
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  /// The changed words of an added or removed line that pairs with a similar
  /// line on the other side. Absent when the whole line is the change.
  words?: readonly WordRange[];
};

/// One pair of bodies, diffed. Everything expensive happened when this was
/// built.
type TextDiff = {
  /// When set, the whole body is this one note and `lines` is empty.
  note: string | null;
  /// The diff lines that were built — never more than the display can show.
  lines: DiffLine[];
  /// Diff lines the display bound stopped us from building. Their count still
  /// reaches the reader, as the "more diff lines hidden" note.
  hiddenLines: number;
  /// Added and removed line totals for the whole diff, never cut by the
  /// display bound. A DEGRADED diff describes the span between the common
  /// prefix and the common suffix as one block, so its totals are that span,
  /// not the exact edit: two edits far apart read as one large block, the same
  /// way its lines do. null means neither side of the change holds text.
  counts: { added: number; removed: number } | null;
  /// The 1-based file line numbers the first entry of `lines` carries. The
  /// contiguous fallback starts partway down the file, so it does not start
  /// at line 1.
  firstLine: number;
  /// The bodies were too big to compare line by line, so `lines` is the
  /// contiguous approximation: one removed block, then one added block.
  degraded: boolean;
  displayLimit: number;
};

// The LCS table holds one Uint32Array cell per (before line, after line) pair,
// so the cell count bounds memory: 250,000 cells is 1 MB.
const HISTORY_LCS_DIFF_CELL_LIMIT = 250_000;

const HISTORY_DIFF_WORK_LIMIT = 1_000_000_000;

/// An upper bound on the characters the LCS inner loop must compare: one whole
/// line per cell. Cheap to compute, and the reason the cell limit alone never
/// saw the cost.
function fitsLcsBudget(before: LineIndex, after: LineIndex): boolean {
  const cells = (before.count + 1) * (after.count + 1);
  const work = (cells * (before.chars + after.chars)) / (before.count + after.count);
  return cells <= HISTORY_LCS_DIFF_CELL_LIMIT && work <= HISTORY_DIFF_WORK_LIMIT;
}

export function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  // Match terminators directly to avoid copying long lines during normalization.
  const lines = text.includes("\r") ? text.split(/\r\n?|\n/) : text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type LineDiff = {
  lines: DiffLine[];
  hiddenLines: number;
  added: number;
  removed: number;
  firstLine: number;
  degraded: boolean;
};

// A smaller batch reduces the work around a single edit. At 256 lines,
// a 600,000-line comparison still needs only about 2,350 offsets per side.
const LINE_BATCH = 256;

type LineIndex = ReturnType<typeof indexLines>;

function indexLines(text: string) {
  const offsets = [0];
  let count = 0;
  let chars = text.length;
  if (!text.includes("\r")) {
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
      count++;
      if (count % LINE_BATCH === 0) offsets.push(i + 1);
    }
    chars -= count;
  } else {
    const breaks = /\r\n?|\n/g;
    while (breaks.test(text)) {
      const end = breaks.lastIndex;
      count++;
      if (count % LINE_BATCH === 0) offsets.push(end);
      chars -= text[end - 1] === "\n" && text[end - 2] === "\r" ? 2 : 1;
    }
  }
  if (text.length && !text.endsWith("\n") && !text.endsWith("\r")) count++;

  function offset(line: number) {
    if (line >= count) return text.length;
    const start = offsets[Math.floor(line / LINE_BATCH)];
    if (line % LINE_BATCH === 0) return start;
    const breaks = /\r\n?|\n/g;
    breaks.lastIndex = start;
    for (let i = line % LINE_BATCH; i > 0; i--) breaks.test(text);
    return breaks.lastIndex;
  }
  return {
    text,
    count,
    chars,
    slice: (start: number, end: number) => text.slice(offset(start), offset(end)),
  };
}

// Compare whole batches at each edge. Only split a differing batch to find
// the boundary within it or to recognize equivalent line endings.
function matchingLines(before: LineIndex, after: LineIndex, edge: "start" | "end", limit: number) {
  const fromEnd = edge === "end";
  let matched = 0;
  while (matched < limit) {
    // Start at the partial last batch to keep subsequent reads aligned.
    const partial = fromEnd ? (before.count - matched) % LINE_BATCH : 0;
    const size = Math.min(partial || LINE_BATCH, limit - matched);
    const leftStart = fromEnd ? before.count - matched - size : matched;
    const rightStart = fromEnd ? after.count - matched - size : matched;
    const left = before.slice(leftStart, leftStart + size);
    const right = after.slice(rightStart, rightStart + size);
    if (left !== right) {
      const a = splitDiffLines(left);
      const b = splitDiffLines(right);
      for (let i = 0; i < size; i++) {
        const index = fromEnd ? size - 1 - i : i;
        if (a[index] !== b[index]) return matched + i;
      }
    }
    matched += size;
  }
  return matched;
}

function buildContiguousDiff(
  before: LineIndex,
  after: LineIndex,
  maxLines: number,
): LineDiff | null {
  const shorter = Math.min(before.count, after.count);
  const prefix = matchingLines(before, after, "start", shorter);
  if (prefix > 0 && prefix === before.count && prefix === after.count) return null;
  const suffix = matchingLines(before, after, "end", shorter - prefix);
  const contextBefore = Math.min(prefix, 2);
  const contextAfter = Math.min(suffix, 2);
  const removed = before.count - prefix - suffix;
  const added = after.count - prefix - suffix;
  const lines: DiffLine[] = [];
  let hiddenLines = 0;
  function take(source: LineIndex, start: number, count: number, kind: DiffLine["kind"]) {
    const taken = Math.min(count, Math.max(0, maxLines - lines.length));
    hiddenLines += count - taken;
    if (!taken) return;
    for (const text of splitDiffLines(source.slice(start, start + Math.ceil(taken))))
      lines.push({ kind, text });
  }
  take(before, prefix - contextBefore, contextBefore, "context");
  take(before, prefix, removed, "removed");
  take(after, prefix, added, "added");
  take(after, prefix + added, contextAfter, "context");

  return {
    lines,
    hiddenLines,
    added,
    removed,
    firstLine: prefix - contextBefore + 1,
    degraded: before.count > 0 && after.count > 0,
  };
}

function countKinds(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    if (line.kind === "removed") removed += 1;
  }
  return { added, removed };
}

function buildLineDiff(before: string[], after: string[]): LineDiff | null {
  if (before.length === after.length && before.every((line, i) => line === after[i])) return null;

  const cellCount = (before.length + 1) * (after.length + 1);
  const columnCount = after.length + 1;
  const table = new Uint32Array(cellCount);
  const at = (beforeIndex: number, afterIndex: number) => beforeIndex * columnCount + afterIndex;

  for (let beforeIndex = before.length - 1; beforeIndex >= 0; beforeIndex -= 1) {
    for (let afterIndex = after.length - 1; afterIndex >= 0; afterIndex -= 1) {
      if (before[beforeIndex] === after[afterIndex]) {
        table[at(beforeIndex, afterIndex)] = table[at(beforeIndex + 1, afterIndex + 1)] + 1;
      } else {
        table[at(beforeIndex, afterIndex)] = Math.max(
          table[at(beforeIndex + 1, afterIndex)],
          table[at(beforeIndex, afterIndex + 1)],
        );
      }
    }
  }

  const lines: DiffLine[] = [];
  let beforeIndex = 0;
  let afterIndex = 0;
  while (beforeIndex < before.length && afterIndex < after.length) {
    if (before[beforeIndex] === after[afterIndex]) {
      lines.push({ kind: "context", text: before[beforeIndex] });
      beforeIndex += 1;
      afterIndex += 1;
    } else if (table[at(beforeIndex + 1, afterIndex)] >= table[at(beforeIndex, afterIndex + 1)]) {
      lines.push({ kind: "removed", text: before[beforeIndex] });
      beforeIndex += 1;
    } else {
      lines.push({ kind: "added", text: after[afterIndex] });
      afterIndex += 1;
    }
  }

  while (beforeIndex < before.length) {
    lines.push({ kind: "removed", text: before[beforeIndex] });
    beforeIndex += 1;
  }
  while (afterIndex < after.length) {
    lines.push({ kind: "added", text: after[afterIndex] });
    afterIndex += 1;
  }
  // This list is not bounded by the display: the LCS threads changes through
  // the whole body, so compaction still has context lines to drop between
  // them. Cutting the list here would change what the reader sees, not only
  // what we throw away. The cell limit already holds it under 250,000 lines.
  return {
    lines,
    hiddenLines: 0,
    ...countKinds(lines),
    firstLine: 1,
    degraded: false,
  };
}

function noteDiff(text: string, displayLimit: number): TextDiff {
  return {
    note: text,
    lines: [],
    hiddenLines: 0,
    counts: { added: 0, removed: 0 },
    firstLine: 1,
    degraded: false,
    displayLimit,
  };
}

/// Diff two bodies. This is the expensive call: make it once per pair of
/// bodies, then read the result as often as the render needs.
export function computeTextDiff(
  beforeText: string | undefined,
  afterText: string | undefined,
  displayLimit = 600,
): TextDiff {
  if (beforeText === undefined && afterText === undefined) {
    return { ...noteDiff("No text changes", displayLimit), counts: null };
  }
  if (beforeText === afterText) return noteDiff("No text changes", displayLimit);

  const before = indexLines(beforeText ?? "");
  const after = indexLines(afterText ?? "");
  // A create or delete is one exact block. The fallback adds at most
  // two context lines at each end, so leave four lines of headroom.
  const diff =
    before.count && after.count && fitsLcsBudget(before, after)
      ? buildLineDiff(splitDiffLines(before.text), splitDiffLines(after.text))
      : buildContiguousDiff(before, after, displayLimit + 4);

  // Different texts with identical lines still have an exact-text change.
  // Creating or deleting an empty file yields a real (empty) diff instead.
  if (diff === null) {
    return noteDiff("Only line endings or the final newline changed", displayLimit);
  }

  return {
    note: null,
    lines: diff.lines,
    hiddenLines: diff.hiddenLines,
    counts: { added: diff.added, removed: diff.removed },
    firstLine: diff.firstLine,
    degraded: diff.degraded,
    displayLimit,
  };
}

function note(text: string): UnifiedDiffLine {
  return { kind: "note", text, oldLineNumber: null, newLineNumber: null };
}

function compactUnifiedDiffLines(
  lines: UnifiedDiffLine[],
  contextRadius: number,
  limit: number,
  neverBuilt: number,
): UnifiedDiffLine[] {
  const changedIndexes = lines.flatMap((line, index) =>
    line.kind === "added" || line.kind === "removed" ? [index] : [],
  );
  if (changedIndexes.length === 0 && neverBuilt === 0) {
    return [note("No text changes")];
  }

  const keep = new Set<number>();
  for (const changedIndex of changedIndexes) {
    for (
      let index = Math.max(0, changedIndex - contextRadius);
      index <= Math.min(lines.length - 1, changedIndex + contextRadius);
      index += 1
    ) {
      keep.add(index);
    }
  }

  const out: UnifiedDiffLine[] = [];
  let hiddenCount = 0;
  const flushHidden = () => {
    if (hiddenCount === 0) return;
    out.push(note(`${hiddenCount} unchanged line${hiddenCount === 1 ? "" : "s"} hidden`));
    hiddenCount = 0;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.kind === "context" && !keep.has(index)) {
      hiddenCount += 1;
      continue;
    }
    flushHidden();
    out.push(line);
  }
  flushHidden();

  const hidden = Math.max(0, out.length - limit) + neverBuilt;
  if (hidden === 0) return out;
  return [
    ...out.slice(0, limit),
    note(`${hidden} more diff line${hidden === 1 ? "" : "s"} hidden`),
  ];
}

const WORD_DIFF_CHAR_LIMIT = 200_000;

// Each pair compares only the words between its common start and end. Past
// this many cells (about 125 words and spaces a side), or once the page has
// spent its cells, that middle is marked as one change instead of word by
// word.
const WORD_DIFF_CELL_LIMIT = 16_000;
const WORD_DIFF_PAGE_CELLS = 1_000_000;

// A pair whose lines share less than half of the longer line is a rewrite:
// marking nearly every word would hide the few that stayed.
const WORD_DIFF_MIN_SHARED = 0.5;

// One token: a CJK character (those scripts put no spaces between words), a
// word, a run of whitespace, or any other single character.
const WORD_TOKEN =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]|(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])[\p{L}\p{M}\p{N}_])+|\s+|[^]/gu;

function changedRanges(text: string, tokens: string[], changed: Uint8Array): WordRange[] {
  const ranges: [number, number][] = [];
  let offset = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const end = offset + tokens[index].length;
    if (changed[index] === 1) {
      const last = ranges[ranges.length - 1];
      if (last && (last[1] === offset || /^\s+$/.test(text.slice(last[1], offset)))) last[1] = end;
      else ranges.push([offset, end]);
    }
    offset = end;
  }
  return ranges;
}

function rangeLength(ranges: readonly WordRange[]): number {
  let length = 0;
  for (const [start, end] of ranges) length += end - start;
  return length;
}

/// The changed words of one removed line and the added line it pairs with, or
/// null when they share too little for word marks to help. A word-by-word
/// comparison spends its cells from `budget`.
function changedWords(
  before: string,
  after: string,
  budget: { cells: number } = { cells: WORD_DIFF_CELL_LIMIT },
): { before: WordRange[]; after: WordRange[] } | null {
  const a = before.match(WORD_TOKEN) ?? [];
  const b = after.match(WORD_TOKEN) ?? [];
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix + prefix < a.length &&
    suffix + prefix < b.length &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const aChanged = new Uint8Array(a.length);
  const bChanged = new Uint8Array(b.length);
  const aEnd = a.length - suffix;
  const bEnd = b.length - suffix;
  const columns = bEnd - prefix + 1;
  const cells = (aEnd - prefix + 1) * columns;
  if (cells > Math.min(WORD_DIFF_CELL_LIMIT, budget.cells)) {
    aChanged.fill(1, prefix, aEnd);
    bChanged.fill(1, prefix, bEnd);
  } else {
    budget.cells -= cells;
    // The same longest-common-subsequence walk as the line diff, over words.
    // Each word becomes a number first, so a cell compares two integers.
    const ids = new Map<string, number>();
    const idOf = (token: string) => {
      let id = ids.get(token);
      if (id === undefined) ids.set(token, (id = ids.size));
      return id;
    };
    const rows = aEnd - prefix;
    const cols = bEnd - prefix;
    const aIds = Int32Array.from({ length: rows }, (_, i) => idOf(a[prefix + i]));
    const bIds = Int32Array.from({ length: cols }, (_, j) => idOf(b[prefix + j]));
    const table = new Uint16Array((rows + 1) * columns);
    for (let i = rows - 1; i >= 0; i -= 1) {
      const row = i * columns;
      const below = row + columns;
      const id = aIds[i];
      for (let j = cols - 1; j >= 0; j -= 1) {
        if (id === bIds[j]) {
          table[row + j] = table[below + j + 1] + 1;
        } else {
          const down = table[below + j];
          const right = table[row + j + 1];
          table[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (aIds[i] === bIds[j]) {
        i += 1;
        j += 1;
      } else if (table[(i + 1) * columns + j] >= table[i * columns + j + 1]) {
        aChanged[prefix + i] = 1;
        i += 1;
      } else {
        bChanged[prefix + j] = 1;
        j += 1;
      }
    }
    aChanged.fill(1, prefix + i, aEnd);
    bChanged.fill(1, prefix + j, bEnd);
  }
  const beforeRanges = changedRanges(before, a, aChanged);
  const afterRanges = changedRanges(after, b, bChanged);
  const shared = Math.min(
    before.length - rangeLength(beforeRanges),
    after.length - rangeLength(afterRanges),
  );
  if (shared < WORD_DIFF_MIN_SHARED * Math.max(before.length, after.length)) return null;
  return { before: beforeRanges, after: afterRanges };
}

function markChangedWords(lines: UnifiedDiffLine[]): UnifiedDiffLine[] {
  const pairs: [number, number][] = [];
  let chars = 0;
  let index = 0;
  while (index < lines.length) {
    const removed: number[] = [];
    const added: number[] = [];
    while (
      index < lines.length &&
      (lines[index].kind === "removed" || lines[index].kind === "added")
    ) {
      (lines[index].kind === "removed" ? removed : added).push(index);
      index += 1;
    }
    for (let pair = 0; pair < Math.min(removed.length, added.length); pair += 1) {
      chars += lines[removed[pair]].text.length + lines[added[pair]].text.length;
      if (chars > WORD_DIFF_CHAR_LIMIT) return lines;
      pairs.push([removed[pair], added[pair]]);
    }
    if (removed.length === 0 && added.length === 0) index += 1;
  }
  if (pairs.length === 0) return lines;
  const marked = lines.slice();
  const budget = { cells: WORD_DIFF_PAGE_CELLS };
  for (const [removedIndex, addedIndex] of pairs) {
    const words = changedWords(lines[removedIndex].text, lines[addedIndex].text, budget);
    if (!words) continue;
    marked[removedIndex] = { ...lines[removedIndex], words: words.before };
    marked[addedIndex] = { ...lines[addedIndex], words: words.after };
  }
  return marked;
}

export function buildUnifiedDiffLines(diff: TextDiff): UnifiedDiffLine[] {
  if (diff.note !== null) return [note(diff.note)];

  let oldLineNumber = diff.firstLine;
  let newLineNumber = diff.firstLine;
  const numbered = diff.lines.map<UnifiedDiffLine>((line) => {
    if (line.kind === "added") {
      const out = { ...line, oldLineNumber: null, newLineNumber };
      newLineNumber += 1;
      return out;
    }
    if (line.kind === "removed") {
      const out = { ...line, oldLineNumber, newLineNumber: null };
      oldLineNumber += 1;
      return out;
    }
    const out = { ...line, oldLineNumber, newLineNumber };
    oldLineNumber += 1;
    newLineNumber += 1;
    return out;
  });
  return markChangedWords(
    compactUnifiedDiffLines(numbered, 3, diff.displayLimit, diff.hiddenLines),
  );
}
