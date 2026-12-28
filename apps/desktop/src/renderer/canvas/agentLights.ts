import {
  COLLECTION_SCHEMA_FILENAME,
  documentCollectionFolder,
} from "@dohc/workspace-contracts/collection";

/** How long a widget stays lit after an agent's post, or its edit that is not saved yet, in ms. */
export const HOLD_MS = 4000;
/** How far a change's own time may be from now and still count as just made. */
export const FRESH_MS = 60_000;

export type Light = { lit: boolean; succeeded: boolean };
const DARK: Light = { lit: false, succeeded: false };
type SaveListener = (key: string, deleted: boolean) => void;

type Entry = {
  /** What is at work there now, such as `run` or `forward`. */
  live: Set<string>;
  hold: ReturnType<typeof setTimeout> | undefined;
  light: Light;
};

/**
 * The one place that decides which widgets are lit. A key names a widget's
 * source, so the same Room on two canvases has one light. Two reasons make
 * something lit: work that is live now, and a hold after a change. A light
 * goes out only when both are over, so several agents give one light.
 */
export function createAgentLights() {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const savers = new Set<SaveListener>();

  function entry(key: string): Entry {
    const known = entries.get(key);
    if (known) return known;
    const made: Entry = { live: new Set(), hold: undefined, light: DARK };
    entries.set(key, made);
    return made;
  }

  function settle(key: string, it: Entry, succeeded: boolean): void {
    const lit = it.live.size > 0 || it.hold !== undefined;
    if (it.light.lit === lit && (lit || it.light.succeeded === succeeded)) return;
    it.light = { lit, succeeded: !lit && succeeded };
    if (!lit && !succeeded) entries.delete(key);
    for (const listener of [...listeners]) listener();
  }

  return {
    /** Says whether `what` is at work there. `succeeded` counts only for work that was live here. */
    live(key: string, what: string, on: boolean, succeeded = false): void {
      const known = entries.get(key);
      if (!on && !known?.live.has(what)) return;
      const it = known ?? entry(key);
      if (on) it.live.add(what);
      else it.live.delete(what);
      // Finished work ends its light now, so the pulse lands with the end and not after a hold.
      if (!on && succeeded && it.live.size === 0) {
        clearTimeout(it.hold);
        it.hold = undefined;
      }
      settle(key, it, succeeded);
    },
    /** An agent changed it, as this window learned just now. A further change starts the time again. */
    hold(key: string): void {
      const it = entry(key);
      clearTimeout(it.hold);
      it.hold = setTimeout(() => {
        it.hold = undefined;
        settle(key, it, false);
      }, HOLD_MS);
      settle(key, it, false);
    },
    /**
     * History has an agent's change to it, so what it showed of that work ends. Nothing is kept of a
     * save: a widget that is not there to hear it has only its seen record to tell it later.
     */
    saved(key: string, deleted = false): void {
      const known = entries.get(key);
      if (known) {
        clearTimeout(known.hold);
        known.hold = undefined;
        settle(key, known, false);
      }
      for (const saver of [...savers]) saver(key, deleted);
    },
    onSaved(listener: SaveListener): () => void {
      savers.add(listener);
      return () => savers.delete(listener);
    },
    get: (key: string): Light => entries.get(key)?.light ?? DARK,
    /** The light of any key that matches and is lit. */
    find(matches: (key: string) => boolean): Light {
      for (const [key, { light }] of entries) if (light.lit && matches(key)) return light;
      return DARK;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose(): void {
      for (const it of entries.values()) clearTimeout(it.hold);
      entries.clear();
      listeners.clear();
      savers.clear();
    },
  };
}
export type AgentLights = ReturnType<typeof createAgentLights>;

/** Whether a change made at `atMs`, by a clock that may be another device's, was just made. */
export const isFresh = (atMs: number, nowMs: number) => Math.abs(nowMs - atMs) <= FRESH_MS;

const inFolder = (folder: string, path: string) =>
  folder === "" || folder === "." || path.startsWith(folder + "/");

/** Whether a widget on `widgetPath` shows the file at `changed`, or was built from it. */
export function showsFile(kind: "file" | "app", widgetPath: string, changed: string): boolean {
  if (widgetPath === changed) return true;
  if (kind === "app") return inFolder(widgetPath, changed);
  // A Document Collection is placed as its collection.yaml and shows the records beside it.
  if (widgetPath === COLLECTION_SCHEMA_FILENAME || widgetPath === "/" + COLLECTION_SCHEMA_FILENAME)
    return true;
  const folder = documentCollectionFolder(widgetPath);
  return folder !== null && inFolder(folder, changed);
}
