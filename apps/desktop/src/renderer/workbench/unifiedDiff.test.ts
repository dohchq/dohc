import { describe, expect, it } from "vitest";
import { WORD_DIFF_CHAR_LIMIT, buildUnifiedDiffLines, computeTextDiff } from "./unifiedDiff";

function unified(before: string | undefined, after: string | undefined, limit = 600) {
  return buildUnifiedDiffLines(computeTextDiff(before, after, limit));
}

describe("buildUnifiedDiffLines", () => {
  it("renders added and removed lines with gutters", () => {
    const lines = unified("one\ntwo\n", "one\nthree\n");
    expect(lines.map((line) => [line.kind, line.text])).toEqual([
      ["context", "one"],
      ["removed", "two"],
      ["added", "three"],
    ]);
  });

  it("says No text changes for identical texts", () => {
    expect(unified("same\n", "same\n")).toEqual([
      {
        kind: "note",
        text: "No text changes",
        oldLineNumber: null,
        newLineNumber: null,
      },
    ]);
  });

  // "a" vs "a\n" split into identical line arrays, so without the note these
  // exact-text changes would render as "No text changes".
  it("names final-newline-only changes instead of claiming no changes", () => {
    expect(unified("a", "a\n")).toEqual([
      {
        kind: "note",
        text: "Only line endings or the final newline changed",
        oldLineNumber: null,
        newLineNumber: null,
      },
    ]);
  });

  it("names line-ending-only (CRLF vs LF) changes honestly", () => {
    expect(unified("one\r\ntwo\r\n", "one\ntwo\n")).toEqual([
      {
        kind: "note",
        text: "Only line endings or the final newline changed",
        oldLineNumber: null,
        newLineNumber: null,
      },
    ]);
  });

  it("treats undefined-vs-empty as a create/delete of an empty file, not a line-ending change", () => {
    expect(unified(undefined, "")).toEqual([
      {
        kind: "note",
        text: "No text changes",
        oldLineNumber: null,
        newLineNumber: null,
      },
    ]);
  });
});

function markedWords(before: string, after: string): [string, string[]][] {
  return unified(before, after)
    .filter((line) => line.kind === "added" || line.kind === "removed")
    .map((line) => [
      line.kind,
      (line.words ?? []).map(([start, end]) => line.text.slice(start, end)),
    ]);
}

describe("changed words", () => {
  it("marks the word a prose edit replaced, on both lines", () => {
    expect(
      markedWords(
        "- Get a new person to their first document in under 30 seconds\n",
        "- Get a new person to their first document in under 20 seconds\n",
      ),
    ).toEqual([
      ["removed", ["30"]],
      ["added", ["20"]],
    ]);
  });

  it("pairs a block's removed and added lines in order", () => {
    expect(
      markedWords("keep\nalpha one\nbeta two\nkeep\n", "keep\nalpha uno\nbeta dos\nkeep\n"),
    ).toEqual([
      ["removed", ["one"]],
      ["removed", ["two"]],
      ["added", ["uno"]],
      ["added", ["dos"]],
    ]);
  });
});

describe("word marks' size limit", () => {
  function pairsOf(chars: number): [string, string] {
    const lineChars = 1_000;
    const count = Math.round(chars / (2 * lineChars));
    const body = (word: string) =>
      Array.from(
        { length: count },
        (_, index) => `${String(index).padStart(6, "0")} ${word} ${"x".repeat(lineChars - 14)}`,
      ).join("\n") + "\n";
    return [body("aaaaaa"), body("bbbbbb")];
  }

  it("keeps the whole diff at line level past the limit, never half marked", () => {
    const [before, after] = pairsOf(WORD_DIFF_CHAR_LIMIT + 2_000);
    const lines = unified(before, after, 800);
    expect(lines.filter((line) => line.kind === "removed")).toHaveLength(101);
    expect(lines.some((line) => line.words !== undefined)).toBe(false);
  });

  it("stops comparing word by word once the page has spent its comparisons", () => {
    // Each pair changes its first and last word, so it compares its whole
    // line: 99 tokens a side, 10,000 cells. The page has 1,000,000.
    const body = (start: string, end: string) =>
      Array.from(
        { length: 150 },
        (_, index) => `${start}${index} ${"word ".repeat(48)}${end}${index}`,
      ).join("\n") + "\n";
    const lines = unified(body("a", "z"), body("b", "y"), 800).filter(
      (line) => line.kind === "removed",
    );
    expect(lines).toHaveLength(150);
    expect(lines[0].words).toHaveLength(2);
    // Past the budget, the marks would cover the whole line, so there are none.
    expect(lines[149].words).toBeUndefined();
    expect(lines.filter((line) => line.words?.length === 2)).toHaveLength(100);
  });
});

describe("changed line counts", () => {
  it("counts added and removed lines", () => {
    expect(computeTextDiff("one\ntwo\n", "one\nthree\nfour\n").counts).toEqual({
      added: 2,
      removed: 1,
    });
  });
});

describe("diff work bound", () => {
  // 499 lines a side parks the cell count exactly on the cell ceiling
  // (500 * 500 = 250,000), so only the byte bound can decide those cases.
  function longLines(count: number, lineChars: number): string {
    const filler = "x".repeat(Math.max(0, lineChars - 12));
    const out: string[] = [];
    for (let index = 0; index < count; index += 1) {
      out.push(filler + String(index).padStart(12, "0"));
    }
    return out.join("\n") + "\n";
  }

  const OVER_BOUND_CHARS = 4_100;

  it("degrades a body just over the bound to the contiguous diff instead of freezing", () => {
    const before = longLines(499, OVER_BOUND_CHARS);
    const after = before.replace("000000000100", "000000000999");
    const diff = computeTextDiff(before, after, 800);
    expect(diff.degraded).toBe(true);
    expect(diff.counts).toEqual({ added: 1, removed: 1 });
    const lines = buildUnifiedDiffLines(diff);
    expect(lines.filter((line) => line.kind === "removed")).toHaveLength(1);
    expect(lines.filter((line) => line.kind === "added")).toHaveLength(1);
  });

  it("builds no more diff lines than the display shows, and still counts them all", () => {
    // A newline-heavy 10 MiB body: 250,000 lines a side is far past the cell
    // ceiling, so it degrades. The degraded diff must not build one object
    // per line of the whole body before the 800-line display bound applies.
    const before = longLines(250_000, 40);
    const after = before.replace(/x/g, "y");
    expect(before.length).toBeGreaterThan(10_000_000);
    const diff = computeTextDiff(before, after, 800);
    expect(diff.degraded).toBe(true);
    expect(diff.lines.length).toBeLessThanOrEqual(804);
    expect(diff.hiddenLines).toBeGreaterThan(400_000);
    expect(diff.counts).toEqual({ added: 250_000, removed: 250_000 });
    const lines = buildUnifiedDiffLines(diff);
    expect(lines).toHaveLength(801);
    expect(lines[800].text).toBe("499200 more diff lines hidden");
  });
});
