import { useEffect, useSyncExternalStore } from "react";

let sheets = 0;
const listeners = new Set<() => void>();
const count = (change: number) => {
  sheets += change;
  for (const listener of listeners) listener();
};

/** Marks a sheet as open. Call the answer once it closes. */
export function holdLinks(): () => void {
  count(1);
  return () => count(-1);
}

/** For every sheet drawn in React Native's Modal, and the sign-in screen: the capture shortcut leaves it as it is. */
export const useHoldsLinks = (open: boolean) =>
  useEffect(() => (open ? holdLinks() : undefined), [open]);

const subscribe = (listener: () => void) => (
  listeners.add(listener),
  () => void listeners.delete(listener)
);
/** Whether a sheet is open, so a new screen should wait. */
export const useSheetOpen = () => useSyncExternalStore(subscribe, () => sheets > 0);

/**
 * The link to open, or "" for none. A new screen would close an open sheet on iOS and open behind it on Android, losing
 * what is typed there, so the app icon's capture shortcut brings the app forward to that sheet instead.
 */
export const routedLink = (link: string): string =>
  sheets > 0 && /^dohc:\/\/\/?capture(?:[/?#]|$)/i.test(link) ? "" : link;
