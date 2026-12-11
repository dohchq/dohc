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
 * Text a field change converts to a number: a decimal that round-trips, whose whole part may be grouped in threes, as
 * "1,234.5" or "1 234,5". Null as for `losslessDatasetNumber`.
 */
export function migratedDatasetNumber(value: string): number | null {
  const grouped =
    /^\s*(-?[1-9]\d{0,2})((?:,\d{3})+)(\.\d+)?\s*$/.exec(value) ??
    /^\s*(-?[1-9]\d{0,2})((?:[ \u00a0\u202f]\d{3})+)([.,]\d+)?\s*$/.exec(value);
  if (!grouped) return losslessDatasetNumber(value);
  const [, lead, groups, fraction = ""] = grouped;
  return losslessDatasetNumber(`${lead}${groups!.replace(/\D/g, "")}${fraction.replace(",", ".")}`);
}

/** JavaScript's shortest decimal form round-trips the stored finite double. */
export function datasetNumberText(value: number): string {
  if (!Number.isFinite(value)) throw new Error("This value is not a finite number.");
  return String(value);
}
