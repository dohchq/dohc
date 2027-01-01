import { useSyncExternalStore } from "react";

// Specialist tools most people never need: Paper slips, Lend a paragraph, Copy for…, Line up files
// and Find a path. Off until someone turns them on, and for this device, not for one home.
const KEY = "dohc:extra-tools";
const listeners = new Set<() => void>();

function extraToolsOn(): boolean {
  try {
    return localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

export function setExtraToolsOn(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, "on");
    else localStorage.removeItem(KEY);
  } catch {
    // Without storage, they stay off.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window's choice.
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export const useExtraTools = () => useSyncExternalStore(subscribe, extraToolsOn);
