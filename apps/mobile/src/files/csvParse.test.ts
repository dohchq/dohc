import { describe, expect, it } from "vitest";
import { MAX_CSV_COLS, parseCsv } from "./csvParse";

describe("parseCsv", () => {
  it("reads a header and rows", () => {
    expect(parseCsv("name,age\nAda,36\nAlan,41")).toEqual({
      headers: ["name", "age"],
      rows: [
        ["Ada", "36"],
        ["Alan", "41"],
      ],
      columnCount: 2,
      truncated: false,
    });
  });

  it("reads quoted delimiters, line breaks, and doubled quotes", () => {
    const parsed = parseCsv('a,b\n"x, y","line 1\nline 2"\n"say ""hi""",""\n');
    expect(parsed?.rows).toEqual([
      ["x, y", "line 1\nline 2"],
      ['say "hi"', ""],
    ]);
  });

  it("treats CRLF, LF and CR alike and adds no row for a final line break", () => {
    for (const text of ["a,b\r\n1,2\r\n", "a,b\n1,2\n", "a,b\r1,2\r"])
      expect(parseCsv(text)?.rows, JSON.stringify(text)).toEqual([["1", "2"]]);
  });

  it("pads uneven rows to the widest", () => {
    const parsed = parseCsv("a,b\n1\n1,2,3");
    expect(parsed?.columnCount).toBe(3);
    expect(parsed?.headers).toEqual(["a", "b", ""]);
    expect(parsed?.rows).toEqual([
      ["1", "", ""],
      ["1", "2", "3"],
    ]);
  });

  it("is null for an unclosed quote", () => {
    expect(parseCsv('a,b\n"open,1\n2,3')).toBeNull();
  });

  it("is null past the column limit", () => {
    const wide = Array.from({ length: MAX_CSV_COLS + 1 }, (_, i) => `c${i}`).join(",");
    expect(parseCsv(`${wide}\n1,2`)).toBeNull();
    const widest = Array.from({ length: MAX_CSV_COLS }, (_, i) => `c${i}`).join(",");
    expect(parseCsv(`${widest}\n1,2`)?.columnCount).toBe(MAX_CSV_COLS);
  });
});
