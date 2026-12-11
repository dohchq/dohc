/** Data rows a table shows, after its header row. */
export const MAX_CSV_ROWS = 2_000;
export const MAX_CSV_COLS = 100;

export interface ParsedCsv {
  readonly headers: readonly string[];
  /** Each row padded to `columnCount`. */
  readonly rows: readonly (readonly string[])[];
  readonly columnCount: number;
  /** More rows follow the first `MAX_CSV_ROWS`. */
  readonly truncated: boolean;
}

const QUOTE = 0x22;
const LF = 0x0a;
const CR = 0x0d;

/**
 * An RFC 4180 table in one pass, skipping blank lines. Null when the text is not one of at least two rows and two
 * columns, has an unclosed quote, or is wider than `MAX_CSV_COLS`, so the viewer shows it as plain text instead.
 */
export function parseCsv(text: string, delimiter: "," | "\t" = ","): ParsedCsv | null {
  const delim = delimiter.charCodeAt(0);
  const n = text.length;
  const rows: string[][] = [];
  let row: string[] = [];
  let truncated = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  // Ends the row at hand. False once a row arrives past the header and `MAX_CSV_ROWS`.
  const endRow = (): boolean => {
    const blank = row.length === 1 && row[0] === "";
    if (!blank && rows.length > MAX_CSV_ROWS) {
      truncated = true;
      return false;
    }
    if (!blank) rows.push(row);
    row = [];
    return true;
  };
  for (;;) {
    let field = "";
    if (text.charCodeAt(i) === QUOTE) {
      let start = i + 1;
      for (;;) {
        const close = text.indexOf('"', start);
        if (close < 0) return null;
        field += text.slice(start, close);
        if (text.charCodeAt(close + 1) !== QUOTE) {
          i = close + 1;
          break;
        }
        field += '"';
        start = close + 2;
      }
    }
    let end = i;
    while (end < n) {
      const c = text.charCodeAt(end);
      if (c === delim || c === LF || c === CR) break;
      end += 1;
    }
    field += text.slice(i, end);
    i = end;
    row.push(field);
    if (row.length > MAX_CSV_COLS) return null;
    if (i >= n) {
      endRow();
      break;
    }
    if (text.charCodeAt(i) === delim) {
      i += 1;
      continue;
    }
    i += text.charCodeAt(i) === CR && text.charCodeAt(i + 1) === LF ? 2 : 1;
    if (!endRow() || i >= n) break;
  }
  if (rows.length < 2) return null;
  const columnCount = Math.max(...rows.map((r) => r.length));
  if (columnCount < 2) return null;
  for (const r of rows) while (r.length < columnCount) r.push("");
  return { headers: rows[0]!, rows: rows.slice(1), columnCount, truncated };
}
