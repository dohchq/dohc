const TIME_ZONE_SHAPE = /^[A-Za-z][A-Za-z0-9/_+-]{0,63}$/u;
const MAX_CACHED_FORMATTERS = 256;
const minuteFormatters = new Map<string, Intl.DateTimeFormat>();

export function isTimeZoneShape(value: unknown): value is string {
  return typeof value === "string" && TIME_ZONE_SHAPE.test(value);
}

/**
 * Returns the canonical IANA time zone name Intl resolves for `value`, or null
 * for unknown zones and fixed offsets such as "+08:00".
 */
export function canonicalTimeZoneName(value: string): string | null {
  if (!isTimeZoneShape(value)) return null;
  try {
    const { timeZone } = new Intl.DateTimeFormat(undefined, { timeZone: value }).resolvedOptions();
    return isTimeZoneShape(timeZone) ? timeZone : null;
  } catch {
    return null;
  }
}

export function isTimeZoneName(value: string): boolean {
  return canonicalTimeZoneName(value) !== null;
}

/**
 * Minutes since midnight (0..1439) for `nowMs` in `timeZone`, or null if this
 * runtime does not recognize `timeZone`.
 */
export function localMinuteInTimeZone(timeZone: string, nowMs: number): number | null {
  if (!Number.isFinite(nowMs) || Math.abs(nowMs) > 8.64e15 || !isTimeZoneShape(timeZone))
    return null;
  let formatter = minuteFormatters.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        hour: "numeric",
        minute: "numeric",
      });
    } catch {
      return null;
    }
    if (minuteFormatters.size >= MAX_CACHED_FORMATTERS) minuteFormatters.clear();
    minuteFormatters.set(timeZone, formatter);
  }
  let hour = 0;
  let minute = 0;
  for (const part of formatter.formatToParts(nowMs)) {
    if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
  }
  return hour * 60 + minute;
}
