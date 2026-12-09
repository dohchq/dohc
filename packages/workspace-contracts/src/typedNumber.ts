const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
// Read from `format`, since Hermes on iOS has no `formatToParts`. A locale with other digits keeps "," and ".".
const [, localeGroup = ",", localeDecimal = "."] =
  /^1(\D?)234\D?567(\D)5$/.exec(new Intl.NumberFormat().format(1234567.5)) ?? [];
const LOCALE_MARKS = { group: localeGroup, decimal: localeDecimal };

/**
 * The number a person typed, or null when the text is not one. Digits grouped in threes by the locale's group mark or
 * a space read as one number ("1,234.5" in English, "1.234,5" in German). Otherwise one "," or "." is the decimal
 * mark, as a decimal-comma keyboard types it.
 */
export function parseTypedNumber(text: string, marks = LOCALE_MARKS): number | null {
  const typed = text.trim();
  const group = `[${marks.group} \u00a0\u202f]`;
  const grouped = new RegExp(
    `^[+-]?[1-9]\\d{0,2}(?:${group}\\d{3})+(?:[${marks.decimal}]\\d*)?(?:e[+-]?\\d+)?$`,
    "i",
  );
  const plain = grouped.test(typed)
    ? typed.replace(new RegExp(group, "g"), "").replace(marks.decimal, ".")
    : typed.replace(/^([^,.]*)[,.]([^,.]*)$/, "$1.$2");
  const value = Number(plain);
  return NUMBER.test(plain) && Number.isFinite(value) ? value : null;
}

/** A stored number as an editor starts from it: in the locale's decimal mark, so it reads back as the same number. */
export function typedNumberText(value: number, marks = LOCALE_MARKS): string {
  return String(value).replace(".", marks.decimal);
}
