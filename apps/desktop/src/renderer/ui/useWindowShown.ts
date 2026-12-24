import { useSyncExternalStore } from "react";

const windowShown = () => document.visibilityState !== "hidden";
const onWindowShown = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};

/** Whether anyone can see this window. */
export const useWindowShown = (): boolean => useSyncExternalStore(onWindowShown, windowShown);
