import { useSyncExternalStore } from "react";

// Whether the window shows. A minimized or hidden window stops its polls and
// timers, then reads again as it shows.
const subscribe = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
const visible = () => document.visibilityState !== "hidden";

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, visible, () => true);
}
