/** A decimal identity without allocating exponent-sized strings. */
function decimal(value: string): string | null {
  if (value.length > 64 * 1024) return null;
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d{1,6}))?$/.exec(value.trim());
  if (!match) return null;
  const fraction = match[3] ?? "";
  let digits = (match[2]! + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const trimmed = digits.replace(/0+$/, "");
  const exponent = Number(match[4] ?? 0) - fraction.length + digits.length - trimmed.length;
  digits = trimmed;
  return `${match[1]}${digits}e${exponent}`;
}

/** Null means the text would be invalid, rounded, overflowed, or lost to underflow. */
export function losslessDatasetNumber(value: string): number | null {
  const identity = decimal(value);
  if (identity === null) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || decimal(String(parsed)) !== identity) return null;
  return parsed;
}

/**
 * Text a field change converts to a number: a decimal that round-trips, whose whole part may be grouped in threes by
 * the locale's group mark or a space, as "1,234.5" in English or "1.234,5" in German. Null as for
 * `losslessDatasetNumber`, so "1,234" in German is refused rather than read as 1234.
 */
export function migratedDatasetNumber(
  value: string,
  marks: { group: string; decimal: string } = { group: ",", decimal: "." },
): number | null {
  const mark = (text: string) => text.replace(/[\\\]^-]/g, "\\$&");
  const grouped = new RegExp(
    `^\\s*(-?[1-9]\\d{0,2})((?:[${mark(marks.group)} \\u00a0\\u202f]\\d{3})+)([${mark(marks.decimal)}]\\d+)?\\s*$`,
  ).exec(value);
  if (!grouped) return losslessDatasetNumber(value);
  const [, lead, groups, fraction = ""] = grouped;
  return losslessDatasetNumber(
    `${lead}${groups!.replace(/\D/g, "")}${fraction.replace(/^\D/, ".")}`,
  );
}

/** JavaScript's shortest decimal form round-trips the stored finite double. */
export function datasetNumberText(value: number): string {
  if (!Number.isFinite(value)) throw new Error("This value is not a finite number.");
  return String(value);
}
