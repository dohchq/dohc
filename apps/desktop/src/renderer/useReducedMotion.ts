import { useSyncExternalStore } from "react";
import { prefersReducedMotion } from "./reducedMotion";

function onReducedMotion(changed: () => void) {
  const query = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const observer = new MutationObserver(changed);
  query?.addEventListener("change", changed);
  observer.observe(document.documentElement, { attributeFilter: ["data-system-reduced-motion"] });
  return () => {
    query?.removeEventListener("change", changed);
    observer.disconnect();
  };
}

/** Whether the person asked for less motion. Renders again when that changes. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(onReducedMotion, prefersReducedMotion);
}
