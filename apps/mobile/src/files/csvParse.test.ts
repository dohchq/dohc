import { describe, expect, it } from "vitest";
import { MAX_CSV_COLS, MAX_CSV_ROWS, parseCsv } from "./csvParse";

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

  it("reads TSV, keeping commas in cells", () => {
    expect(parseCsv("a\tb\n1,5\t2", "\t")?.rows).toEqual([["1,5", "2"]]);
  });

  it("drops a leading byte order mark", () => {
    expect(parseCsv("﻿id,v\n1,2")?.headers).toEqual(["id", "v"]);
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

  it("skips blank lines and keeps empty cells", () => {
    expect(parseCsv("a,b\n\n1,\n\n,2\n")?.rows).toEqual([
      ["1", ""],
      ["", "2"],
    ]);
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

  it("is null for text that is not a table", () => {
    for (const text of ["", "\n\n", "a,b", "a,b\n\n", "one\ntwo\nthree"])
      expect(parseCsv(text), JSON.stringify(text)).toBeNull();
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

  it("keeps the first rows and marks the rest", () => {
    const body = (count: number) => Array.from({ length: count }, (_, i) => `${i},x`).join("\n");
    const exact = parseCsv(`a,b\n${body(MAX_CSV_ROWS)}\n\n`);
    expect(exact?.rows).toHaveLength(MAX_CSV_ROWS);
    expect(exact?.truncated).toBe(false);
    // The tail past the limit is never read, so its unclosed quote does not matter.
    const over = parseCsv(`a,b\n${body(MAX_CSV_ROWS + 5)}\n"open`);
    expect(over?.rows).toHaveLength(MAX_CSV_ROWS);
    expect(over?.rows.at(-1)).toEqual([String(MAX_CSV_ROWS - 1), "x"]);
    expect(over?.truncated).toBe(true);
  });
});
