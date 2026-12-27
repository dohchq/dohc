import { expect, it } from "vitest";
import { buildUnifiedDiffLines, computeTextDiff, splitDiffLines } from "./textDiff";

const lines = (before: string, after: string, limit?: number) =>
  buildUnifiedDiffLines(computeTextDiff(before, after, limit));

it("keeps the lines around an edit, and marks the words it changed", () => {
  const body = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
  const after = body.with(6, "Line six now");
  const diff = lines(`${body.join("\n")}\n`, `${after.join("\n")}\n`);
  expect(diff.map(({ kind, text }) => `${kind} ${text}`)).toEqual([
    "note 3 unchanged lines hidden",
    "context Line 3",
    "context Line 4",
    "context Line 5",
    "removed Line 6",
    "added Line six now",
    "context Line 7",
    "context Line 8",
    "context Line 9",
    "note 2 unchanged lines hidden",
  ]);
});

it("says so when it draws less than everything, or nothing it draws changed", () => {
  expect(lines("", "a\nb\nc\nd\n", 2).at(-1)).toMatchObject({
    kind: "note",
    text: "2 more diff lines hidden",
  });
  expect(lines("a\n", "a\n")).toMatchObject([{ kind: "note", text: "No text changes" }]);
  expect(lines("a\r\n", "a\n")).toMatchObject([
    { kind: "note", text: "Only line endings or the final newline changed" },
  ]);
});

// Reference the contiguous shape with full arrays, independently of the
// index and its batch boundaries. Compare both the stored and drawn diff.
function checkContiguous(before: string | undefined, after: string | undefined, limit: number) {
  const a = splitDiffLines(before ?? "");
  const b = splitDiffLines(after ?? "");
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start++;
  let end = 0;
  while (end < shorter - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const first = Math.max(0, start - 2);
  const removed = a.slice(start, a.length - end);
  const added = b.slice(start, b.length - end);
  const all = [
    ...a.slice(first, start).map((text) => ({ kind: "context" as const, text })),
    ...removed.map((text) => ({ kind: "removed" as const, text })),
    ...added.map((text) => ({ kind: "added" as const, text })),
    ...b
      .slice(b.length - end, b.length - end + 2)
      .map((text) => ({ kind: "context" as const, text })),
  ];
  const expected = {
    lines: all.slice(0, limit + 4),
    hiddenLines: Math.max(0, all.length - limit - 4),
    counts: { added: added.length, removed: removed.length },
    firstLine: first + 1,
    degraded: shorter > 0,
    displayLimit: limit,
    note: null,
  };
  const actual = computeTextDiff(before, after, limit);
  expect(actual).toEqual(expected);
  expect(buildUnifiedDiffLines(actual)).toEqual(buildUnifiedDiffLines(expected));
}

it("keeps a long line and empty lines intact across mixed terminators", () => {
  const long = "x".repeat(1_000_000);
  expect(splitDiffLines("first\r\n" + long + "\r\r\n\nlast\r\n\r")).toEqual([
    "first",
    long,
    "",
    "",
    "last",
    "",
  ]);
});

it("matches full line arrays for creation and deletion, including empty final lines", () => {
  for (const eol of ["\n", "\r", "\r\n"]) {
    for (const tail of ["", eol, eol + eol, "\r\r\n\n"]) {
      const body = ("row" + eol).repeat(1024) + "last" + tail;
      for (const limit of [0, 1, 508, 509, 2000]) {
        checkContiguous(undefined, body, limit);
        checkContiguous(body, "", limit);
      }
    }
  }
  checkContiguous(undefined, "", 0);
  checkContiguous("", undefined, 1);
});

it("matches both edges of a degraded edit across batches and mixed endings", () => {
  const rows = Array.from({ length: 1537 }, (_, i) => String(i).padStart(7, "0") + ",pending");
  const before = rows.join("\r\n") + "\r\n\r\n";
  const mixed = (data: string[]) =>
    data.map((row, i) => row + ["\n", "\r", "\r\n"][i % 3]).join("") + "\n";
  expect(computeTextDiff(before, mixed(rows)).note).toBe(
    "Only line endings or the final newline changed",
  );
  for (const i of [0, 255, 256, 257, 511, 512, 513, 1024, 1536]) {
    const edited = rows.with(i, rows[i].replace("pending", "shipped"));
    for (const after of [
      edited.join("\r\n") + "\r\n\r\n",
      mixed(edited),
      mixed(rows.toSpliced(i, 1)),
      mixed(rows.toSpliced(i, 0, "new")),
      mixed(edited.with(1535, "last")),
    ]) {
      for (const limit of [0, 3, 10]) checkContiguous(before, after, limit);
    }
  }
  checkContiguous("same\n".repeat(1025), "same\n".repeat(1024), 3);
  expect(lines(before, mixed(rows.with(512, "0000512,shipped"))).slice(2, 4)).toMatchObject([
    { kind: "removed", oldLineNumber: 513, words: [[8, 15]] },
    { kind: "added", newLineNumber: 513, words: [[8, 15]] },
  ]);
});

it("keeps exact LCS at the cell and character limits and degrades just above either", () => {
  // 500 x 500 cells with a mean of 4,000 characters per line, excluding terminators.
  const rows = Array.from({ length: 499 }, (_, i) => String(i).padEnd(4000, "x"));
  const before = rows.join("\r\n");
  const after = rows.with(1, "a".repeat(4000)).with(497, "b".repeat(4000)).join("\r");
  expect(computeTextDiff(before, after)).toMatchObject({
    degraded: false,
    counts: { added: 2, removed: 2 },
  });
  checkContiguous(before, after + "x", 3);
  checkContiguous("a\n".repeat(499), "b\n".repeat(500), 3);
});
