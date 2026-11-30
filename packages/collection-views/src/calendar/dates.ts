import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { endOfMonth } from "date-fns/endOfMonth";
import { endOfWeek } from "date-fns/endOfWeek";
import { isValid } from "date-fns/isValid";
import { parse } from "date-fns/parse";
import { startOfMonth } from "date-fns/startOfMonth";
import { startOfWeek } from "date-fns/startOfWeek";

/** The engine's date field value format (workspace-contracts validation). */
export const DATE_VALUE_FORMAT = "yyyy-MM-dd";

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
