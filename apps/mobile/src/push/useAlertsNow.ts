import { useEffect, useState } from "react";
import { nextAlertsBoundaryMs, type AlertsState } from "./alerts";

const MAX_TIMER_MS = 86_400_000;

export function useAlertsNow(state: AlertsState): number {
  const offset = state.status === "ready" ? state.clockOffsetMs : 0;
  const [sample, setSample] = useState(() => ({ now: Date.now(), offset }));
  const now = sample.offset === offset ? sample.now : Date.now();
  const next = nextAlertsBoundaryMs(state, now);
  useEffect(() => {
    if (sample.offset !== offset) setSample({ now, offset });
  }, [sample.offset, offset, now]);
  useEffect(() => {
    if (next === null) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(250, next - Date.now() + 250));
    const timer = setTimeout(() => setSample({ now: Date.now(), offset }), delay);
    return () => clearTimeout(timer);
  }, [next, now, offset]);
  return now;
}
