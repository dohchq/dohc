// Older desktop surfaces import the long form alongside cornerTime.
export { relativeTime } from "@dohc/interface-words/notices";

// Compact timestamps beside row titles use “now”, “5m”, “6h”, then the date.
export function cornerTime(thenMs: number, nowMs = Date.now()): string {
  const deltaMinutes = Math.floor(Math.max(0, nowMs - thenMs) / 60_000);
  if (deltaMinutes < 1) return "now";
  if (deltaMinutes < 60) return `${deltaMinutes}m`;
  const deltaHours = Math.floor(deltaMinutes / 60);
  return deltaHours < 24 ? `${deltaHours}h` : shortDate(thenMs);
}

function shortDate(thenMs: number): string {
  return new Date(thenMs).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
