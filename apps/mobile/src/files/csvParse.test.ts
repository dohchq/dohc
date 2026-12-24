import { describe, expect, it } from "vitest";
import { parseCsv } from "./csvParse";

describe("parseCsv", () => {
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
});
