const DIGITS = String.raw`\d{1,3}([,.   ])\d{3}(?:\1\d{3})*(?:(?!\1)[.,]\d+)?|\d+(?:[.,]\d+)?|[.,]\d+`;
const NUMBER = new RegExp(
  String.raw`^(?=\(.*\)$|[^()]*$)\(?(?:[-+−]?[$€£¥₩₹]?|[$€£¥₩₹][-+−])\s?(?:${DIGITS})(?:%|[kKmMbB])?\)?$`,
  "u",
);

/** Stands in for an image, formula or other object in a cell, so the cell
 * is neither empty nor a number. */
export const OBJECT = "￼";

/** Whether `text` reads as one number: grouped or not, with an optional sign,
 * currency, percent or brackets, such as `¥42,000`, `-3.5%` or `(1,200)`. */
export function isNumberText(text: string): boolean {
  return NUMBER.test(text.trim());
}

/** The header's columns that hold numbers and set no alignment of their own.
 * A column counts when its body, the rows after the header, has a value and
 * every value reads as a number. Empty cells don't count either way. */
export function numberColumns(
  rows: readonly (readonly string[])[],
  aligned: (column: number) => boolean,
): Set<number> {
  const numeric = new Set<number>();
  for (let column = 0; column < (rows[0]?.length ?? 0); column += 1) {
    if (aligned(column)) continue;
    const values = rows
      .slice(1)
      .map((row) => (row[column] ?? "").trim())
      .filter((value) => value !== "");
    if (values.length > 0 && values.every(isNumberText)) numeric.add(column);
  }
  return numeric;
}
