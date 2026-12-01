import { addDays } from "date-fns/addDays";
import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { endOfMonth } from "date-fns/endOfMonth";
import { endOfWeek } from "date-fns/endOfWeek";
import { format } from "date-fns/format";
import { isValid } from "date-fns/isValid";
import { parse } from "date-fns/parse";
import { startOfMonth } from "date-fns/startOfMonth";
import { startOfWeek } from "date-fns/startOfWeek";

/** The engine's date field value format (workspace-contracts validation). */
export const DATE_VALUE_FORMAT = "yyyy-MM-dd";

const MAX_OFFSET_DAYS = 36_500;
const MAX_OFFSET_WEEKS = 5_200;

const WEEKDAY_GROUPS: ReadonlyArray<readonly string[]> = [
  ["sun", "sunday"],
  ["mon", "monday"],
  ["tue", "tues", "tuesday"],
  ["wed", "wednesday"],
  ["thu", "thur", "thurs", "thursday"],
  ["fri", "friday"],
  ["sat", "saturday"],
];

const MONTH_GROUPS: ReadonlyArray<readonly string[]> = [
  ["jan", "january"],
  ["feb", "february"],
  ["mar", "march"],
  ["apr", "april"],
  ["may"],
  ["jun", "june"],
  ["jul", "july"],
  ["aug", "august"],
  ["sep", "sept", "september"],
  ["oct", "october"],
  ["nov", "november"],
  ["dec", "december"],
];

const weekdayOf = (token: string) => WEEKDAY_GROUPS.findIndex((group) => group.includes(token));
const monthOf = (token: string) => MONTH_GROUPS.findIndex((group) => group.includes(token)) + 1;

function calendarMidnight(reference: Date): Date {
  return new Date(reference.getFullYear(), reference.getMonth(), reference.getDate());
}

function makeCalendarDate(year: number, month: number, dayOfMonth: number): Date | null {
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > 31) {
    return null;
  }
  const candidate = new Date(year, month - 1, dayOfMonth);
  if (
    candidate.getFullYear() !== year ||
    candidate.getMonth() !== month - 1 ||
    candidate.getDate() !== dayOfMonth
  ) {
    return null;
  }
  return candidate;
}

function resolveMonthDay(
  month: number,
  dayOfMonth: number,
  yearText: string | undefined,
  base: Date,
): Date | null {
  if (yearText !== undefined) return makeCalendarDate(Number(yearText), month, dayOfMonth);
  const startYear = base.getFullYear();
  for (let offset = 0; offset <= 8; offset += 1) {
    const candidate = makeCalendarDate(startYear + offset, month, dayOfMonth);
    if (candidate !== null && candidate >= base) return candidate;
  }
  return null;
}

function boundedAddDays(base: Date, delta: number): Date | null {
  const result = addDays(base, delta);
  const year = result.getFullYear();
  return year >= 1000 && year <= 9999 ? result : null;
}

/** Parses strict YYYY-MM-DD dates, rejecting calendar-invalid days. */
export function parseIsoDate(raw: string, reference: Date = new Date()): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parsed = parse(raw, DATE_VALUE_FORMAT, calendarMidnight(reference));
  if (!isValid(parsed) || format(parsed, DATE_VALUE_FORMAT) !== raw) return null;
  return parsed;
}

/**
 * Parses typed date input: strict ISO dates, month-day and M/D calendar dates,
 * and (unless `allowRelative` is false) relative keywords, weekdays, and offsets.
 */
export function parseDateInput(
  raw: string,
  reference: Date = new Date(),
  options: { allowRelative?: boolean } = {},
): Date | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const base = calendarMidnight(reference);

  const iso = parseIsoDate(trimmed, base);
  if (iso !== null) return iso;

  const text = trimmed.toLowerCase().replaceAll(",", " ").replace(/\s+/g, " ");
  const allowRelative = options.allowRelative !== false;

  if (allowRelative) {
    if (text === "today") return base;
    if (text === "tomorrow") return boundedAddDays(base, 1);
    if (text === "yesterday") return boundedAddDays(base, -1);
    if (text === "next week") return boundedAddDays(base, 7);

    const weekday = weekdayOf(text);
    if (weekday >= 0) {
      const delta = (weekday - base.getDay() + 7) % 7 || 7;
      return boundedAddDays(base, delta);
    }

    const nextWeekdayMatch = /^next ([a-z]+)$/.exec(text);
    if (nextWeekdayMatch) {
      const target = weekdayOf(nextWeekdayMatch[1]!);
      if (target >= 0) return boundedAddDays(startOfWeek(base), 7 + target);
    }

    const signedOffset = /^([+-])(\d+)\s*([dw])$/.exec(text);
    if (signedOffset) {
      const sign = signedOffset[1] === "-" ? -1 : 1;
      const amount = Number(signedOffset[2]);
      const unit = signedOffset[3];
      const max = unit === "w" ? MAX_OFFSET_WEEKS : MAX_OFFSET_DAYS;
      if (amount > max) return null;
      return boundedAddDays(base, sign * amount * (unit === "w" ? 7 : 1));
    }

    const inOffset = /^in (\d+) (day|days|week|weeks)$/.exec(text);
    if (inOffset) {
      const amount = Number(inOffset[1]);
      const isWeek = inOffset[2]!.startsWith("week");
      if (amount > (isWeek ? MAX_OFFSET_WEEKS : MAX_OFFSET_DAYS)) return null;
      return boundedAddDays(base, amount * (isWeek ? 7 : 1));
    }
  }

  const slash = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/.exec(text);
  if (slash) {
    return resolveMonthDay(Number(slash[1]), Number(slash[2]), slash[3], base);
  }

  const monthFirst = /^([a-z]+) (\d{1,2})(?: (\d{4}))?$/.exec(text);
  if (monthFirst) {
    const month = monthOf(monthFirst[1]!);
    if (month > 0) {
      return resolveMonthDay(month, Number(monthFirst[2]), monthFirst[3], base);
    }
  }

  const dayFirst = /^(\d{1,2}) ([a-z]+)(?: (\d{4}))?$/.exec(text);
  if (dayFirst) {
    const month = monthOf(dayFirst[2]!);
    if (month > 0) {
      return resolveMonthDay(month, Number(dayFirst[1]), dayFirst[3], base);
    }
  }

  return null;
}

/** Formats a calendar Date in local time as YYYY-MM-DD. */
export function formatIsoDate(date: Date): string {
  return format(date, DATE_VALUE_FORMAT);
}

/** Formats a resolved date preview such as "Fri, Dec 4", including year when it differs from `reference`. */
export function formatDatePreview(
  date: Date,
  reference: Date = new Date(),
  options: { includeYear?: boolean } = {},
): string {
  const showYear = options.includeYear === true || date.getFullYear() !== reference.getFullYear();
  return format(date, showYear ? "EEE, MMM d, yyyy" : "EEE, MMM d");
}

/** Formats a fixed calendar date concisely for summaries, such as "Dec 5, 2026". */
export function formatCalendarDate(date: Date): string {
  return format(date, "MMM d, yyyy");
}

/** The day a record's date value names, or null when it names none. */
export function day(value: string): Date | null {
  const parsed = parse(value, DATE_VALUE_FORMAT, new Date());
  return isValid(parsed) ? parsed : null;
}

/** The record day closest to the month grid around `month`, the later one on a tie, or null when the grid shows one. */
export function nearestDay(month: Date, days: readonly Date[]): Date | null {
  const first = startOfWeek(startOfMonth(month)),
    last = endOfWeek(endOfMonth(month));
  let nearest: Date | null = null,
    distance = Infinity;
  for (const candidate of days) {
    if (candidate >= first && candidate <= last) return null;
    const away =
      candidate < first
        ? differenceInCalendarDays(first, candidate)
        : differenceInCalendarDays(candidate, last);
    if (away < distance || (away === distance && nearest !== null && candidate > nearest)) {
      nearest = candidate;
      distance = away;
    }
  }
  return nearest;
}

/** The stored date closest to the month grid around `month`, or null when the grid shows one. */
export function nearestRecordDay(month: Date, dates: readonly string[]): Date | null {
  return nearestDay(
    month,
    dates.flatMap((value) => day(value) ?? []),
  );
}
