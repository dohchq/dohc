const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
/** The marks `locale` groups thousands and separates decimals with, as a Number cell reads them. */
export function numberMarks(locale?: string): { group: string; decimal: string } {
  // Read from `format`, since Hermes on iOS has no `formatToParts`. A locale with other digits keeps "," and ".".
  const [, group = ",", decimal = "."] =
    /^1(\D?)234\D?567(\D)5$/.exec(new Intl.NumberFormat(locale).format(1234567.5)) ?? [];
  return { group, decimal };
}
const LOCALE_MARKS = numberMarks();

// A stored number keeps this many significant digits exactly, whatever their value.
const TYPED_NUMBER_EXACT_DIGITS = 15;

// The significant digits and the power of ten of their last one, as "1234e-1" for "123.40".
function decimalIdentity(plain: string): { digits: string; exponent: number } {
  const [, whole = "", fraction = "", power = "0"] =
    /^[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(plain) ?? [];
  const all = (whole + fraction).replace(/^0+/, "");
  const digits = all.replace(/0+$/, "");
  return {
    digits,
    exponent: digits ? Number(power) - fraction.length + all.length - digits.length : 0,
  };
}

function readTyped(text: string, marks: typeof LOCALE_MARKS) {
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
  if (!NUMBER.test(plain) || !Number.isFinite(value)) return null;
  const typedIdentity = decimalIdentity(plain),
    stored = decimalIdentity(String(value));
  return {
    value,
    digits: typedIdentity.digits.length,
    exact:
      typedIdentity.digits === stored.digits &&
      (!stored.digits || typedIdentity.exponent === stored.exponent),
  };
}

/**
 * The number a person typed, or null when the text is not one or a stored number would not keep it exactly, as
 * 12345678901234567890. Digits grouped in threes by the locale's group mark or a space read as one number ("1,234.5"
 * in English, "1.234,5" in German). Otherwise one "," or "." is the decimal mark, as a decimal-comma keyboard types it.
 */
export function parseTypedNumber(text: string, marks = LOCALE_MARKS): number | null {
  const read = readTyped(text, marks);
  return read?.exact ? read.value : null;
}

/** Why `parseTypedNumber` refuses `text`. */
export function typedNumberRefusal(text: string, marks = LOCALE_MARKS): string {
  const read = readTyped(text, marks);
  if (!read || read.exact) return "Enter a number.";
  // Fewer digits round only below about 1e-307.
  if (read.digits <= TYPED_NUMBER_EXACT_DIGITS)
    return "This number is too close to zero for dohc to store exactly.";
  return `This number has ${read.digits} significant digits. dohc stores numbers exactly up to ${TYPED_NUMBER_EXACT_DIGITS} significant digits, so round it or use a text field.`;
}

/** A stored number as an editor starts from it: in the locale's decimal mark, so it reads back as the same number. */
export function typedNumberText(value: number, marks = LOCALE_MARKS): string {
  return String(value).replace(".", marks.decimal);
}
