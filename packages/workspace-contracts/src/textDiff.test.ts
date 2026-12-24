import { expect, it } from "vitest";
import { buildUnifiedDiffLines, computeTextDiff } from "./textDiff";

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
