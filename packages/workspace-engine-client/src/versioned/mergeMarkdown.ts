interface LineHunk {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

export type MarkdownMergeResult = { status: "merged"; text: string } | { status: "conflict" };

const MAX_MERGE_LINES = 2_000;
const MATCH_SCORE = 1 << 16;
const CHECK_WORK = 4;

function align(base: string[], side: string[], prefer: boolean[]): [number, number][] {
  const width = side.length + 1;
  const score = new Uint32Array((base.length + 1) * width);
  const matched = (row: number, column: number): number =>
    score[(row + 1) * width + column + 1]! + MATCH_SCORE + (prefer[row] ? 1 : 0);
  for (let row = base.length - 1; row >= 0; row -= 1) {
    for (let column = side.length - 1; column >= 0; column -= 1) {
      const skipped = Math.max(
        score[(row + 1) * width + column]!,
        score[row * width + column + 1]!,
      );
      score[row * width + column] =
        base[row] === side[column] ? Math.max(skipped, matched(row, column)) : skipped;
    }
  }

  const pairs: [number, number][] = [];
  let row = 0;
  let column = 0;
  while (row < base.length && column < side.length) {
    if (base[row] === side[column] && score[row * width + column] === matched(row, column)) {
      pairs.push([row, column]);
      row += 1;
      column += 1;
    } else if (score[(row + 1) * width + column]! >= score[row * width + column + 1]!) {
      row += 1;
    } else {
      column += 1;
    }
  }
  return pairs;
}

function lineHunks(base: string[], side: string[], pairs: [number, number][]): LineHunk[] {
  const hunks: LineHunk[] = [];
  let baseStart = 0;
  let sideStart = 0;
  for (const [baseEnd, sideEnd] of [...pairs, [base.length, side.length]]) {
    if (baseEnd! > baseStart || sideEnd! > sideStart) {
      hunks.push({ baseStart, baseEnd: baseEnd!, replacement: side.slice(sideStart, sideEnd) });
    }
    baseStart = baseEnd! + 1;
    sideStart = sideEnd! + 1;
  }
  return hunks;
}

function hunksTouch(left: LineHunk, right: LineHunk): boolean {
  const leftInserts = left.baseStart === left.baseEnd;
  const rightInserts = right.baseStart === right.baseEnd;
  return (
    (left.baseStart === right.baseStart && (leftInserts || rightInserts)) ||
    (left.baseStart < right.baseEnd && right.baseStart < left.baseEnd)
  );
}

function combineHunks(base: string[], local: LineHunk[], remote: LineHunk[]): string[] | undefined {
  const all = [
    ...local.map((hunk) => ({ remote: false, hunk })),
    ...remote.map((hunk) => ({ remote: true, hunk })),
  ].sort(
    (left, right) =>
      left.hunk.baseStart - right.hunk.baseStart || left.hunk.baseEnd - right.hunk.baseEnd,
  );
  const output: string[] = [];
  let cursor = 0;
  let next = 0;
  while (next < all.length) {
    const group = [all[next]!];
    next += 1;
    while (
      next < all.length &&
      group.some(
        ({ remote, hunk }) => remote !== all[next]!.remote && hunksTouch(hunk, all[next]!.hunk),
      )
    ) {
      group.push(all[next]!);
      next += 1;
    }
    const start = Math.min(...group.map(({ hunk }) => hunk.baseStart));
    const end = Math.max(...group.map(({ hunk }) => hunk.baseEnd));
    const version = (remote: boolean): string[] => {
      const lines: string[] = [];
      let at = start;
      for (const { hunk } of group.filter((entry) => entry.remote === remote)) {
        lines.push(...base.slice(at, hunk.baseStart), ...hunk.replacement);
        at = hunk.baseEnd;
      }
      lines.push(...base.slice(at, end));
      return lines;
    };
    const localChanged = group.some((entry) => !entry.remote);
    const remoteChanged = group.some((entry) => entry.remote);
    const lines = version(!localChanged);
    const remoteLines = version(true);
    if (
      localChanged &&
      remoteChanged &&
      (lines.length !== remoteLines.length ||
        lines.some((line, index) => line !== remoteLines[index]))
    ) {
      return undefined;
    }
    output.push(...base.slice(cursor, start), ...lines);
    cursor = end;
  }
  output.push(...base.slice(cursor));
  return output;
}

function textLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

function keepsCopies(lines: string[][]): boolean {
  const counts = new Map<string, number[]>();
  lines.forEach((text, index) => {
    for (const line of text) {
      const count = counts.get(line) ?? [0, 0, 0, 0];
      count[index] += 1;
      counts.set(line, count);
    }
  });
  const onceInThree = (count: number[]): boolean =>
    count[0] === 1 && count[1] === 1 && count[2] === 1;
  const followsChange = (line: string, [base, local, remote, merged]: number[]): boolean =>
    Math.max(base!, local!, remote!) > 1 ||
    (base === 0 && local === 1 && remote === 1) ||
    (/^[ \t]*$/.test(line) && !(base === 1 && local === 1 && remote === 1)) ||
    merged === (base === local ? remote : local);
  if (![...counts].every(([line, count]) => followsChange(line, count))) return false;
  const positions = new Map<string, number[]>();
  lines.forEach((text, index) => {
    text.forEach((line, position) => {
      if (!onceInThree(counts.get(line)!)) return;
      const at = positions.get(line) ?? [0, 0, 0, 0];
      at[index] = position;
      positions.set(line, at);
    });
  });
  const stretchKeepsCopies = (starts: number[], ends: number[]): boolean => {
    const stretch = new Map<string, number[]>();
    for (let side = 1; side < 4; side += 1) {
      for (const line of lines[side]!.slice(starts[side], ends[side])) {
        const count = stretch.get(line) ?? [0, 0, 0];
        count[side - 1] += 1;
        stretch.set(line, count);
      }
    }
    return [...stretch.values()].every(
      ([local, remote, merged]) =>
        Math.min(local!, remote!) <= merged! && merged! <= Math.max(local!, remote!),
    );
  };
  const anchors = lines[0]!.flatMap((line) => {
    const at = positions.get(line);
    return at ? [at] : [];
  });
  const before = (earlier: number, later: number): boolean =>
    [0, 1, 2, 3].every((index) => anchors[earlier]![index]! < anchors[later]![index]!);
  const ending = anchors.map(() => 1);
  for (let later = 0; later < anchors.length; later += 1) {
    for (let earlier = 0; earlier < later; earlier += 1) {
      if (before(earlier, later)) ending[later] = Math.max(ending[later]!, ending[earlier]! + 1);
    }
  }
  const starting = anchors.map(() => 1);
  for (let earlier = anchors.length - 1; earlier >= 0; earlier -= 1) {
    for (let later = earlier + 1; later < anchors.length; later += 1) {
      if (before(earlier, later)) {
        starting[earlier] = Math.max(starting[earlier]!, starting[later]! + 1);
      }
    }
  }
  const longest = Math.max(0, ...ending);
  const onChain = anchors.flatMap((_, index) =>
    ending[index]! + starting[index]! === longest + 1 ? [index] : [],
  );
  const first = [0, 0, 0, 0];
  const last = lines.map((text) => text.length);
  const after = (index: number): number[] => anchors[index]!.map((position) => position + 1);
  let budget = CHECK_WORK * (last[1]! + last[2]! + last[3]!);
  const keeps = (starts: number[], ends: number[]): boolean => {
    const work = [1, 2, 3].reduce((sum, side) => sum + ends[side]! - starts[side]!, 0);
    if (work > budget) return false;
    budget -= work;
    return stretchKeepsCopies(starts, ends);
  };
  if (onChain.length === 0) return keeps(first, last);
  for (const earlier of onChain) {
    if (ending[earlier] === 1 && !keeps(first, anchors[earlier]!)) return false;
    if (starting[earlier] === 1 && !keeps(after(earlier), last)) return false;
    for (const later of onChain) {
      if (
        ending[later] === ending[earlier]! + 1 &&
        before(earlier, later) &&
        !keeps(after(earlier), anchors[later]!)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Combines two edits of one text line by line, or says they clash. It answers
 * as the engine's own merge_markdown does (crates/dohc-engine-domain/src/merge.rs),
 * and both run the same cases.
 */
export function mergeMarkdown(base: string, local: string, remote: string): MarkdownMergeResult {
  if (local === remote) return { status: "merged", text: local };
  if (local === base) return { status: "merged", text: remote };
  if (remote === base) return { status: "merged", text: local };

  const baseLines = textLines(base);
  const localLines = textLines(local);
  const remoteLines = textLines(remote);
  if (
    [baseLines.length, localLines.length, remoteLines.length].some(
      (count) => count > MAX_MERGE_LINES,
    )
  ) {
    return { status: "conflict" };
  }

  const localPairs = align(baseLines, localLines, []);
  const keptByLocal: boolean[] = [];
  for (const [baseIndex] of localPairs) keptByLocal[baseIndex] = true;
  const merged = combineHunks(
    baseLines,
    lineHunks(baseLines, localLines, localPairs),
    lineHunks(baseLines, remoteLines, align(baseLines, remoteLines, keptByLocal)),
  );
  if (!merged) return { status: "conflict" };
  return keepsCopies([baseLines, localLines, remoteLines, merged])
    ? { status: "merged", text: merged.join("\n") }
    : { status: "conflict" };
}
