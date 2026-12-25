import type { FileChange } from "@dohc/workspace-contracts/phone-reads";
import { views, type WorkspaceData } from "../../server/workspaceData";

/** What a widget says about its latest change. `landed` turns true once, when the widget first shows it on screen. */
export type WidgetChange = Pick<FileChange, "by"> & {
  readonly landed: boolean;
  /** The change this person last saw, which what changed is told from. */
  readonly since: string;
};
type Shown = FileChange & {
  readonly landed: boolean;
  readonly since: string;
  /** It has been on screen, so it counts as looked at. */
  readonly seen: boolean;
};

/** How many widgets a workspace remembers, dropping the oldest. Losing one only starts it again from its next look. */
const MAX_SEEN = 2000;

/**
 * Which placed files changed since this person last looked, by work reference. What they last saw is kept in the cache;
 * what shows now is kept here, so it outlasts a visit to another screen and goes when the app does.
 */
export function widgetChanges(data: Pick<WorkspaceData, "state" | "save">, notify = () => {}) {
  const shown = new Map<string, Shown>();
  const browsers = new Set<symbol>();
  const marks = () => data.state(views.widgetsSeen).value ?? {};

  function remember(ids: ReadonlyMap<string, string>) {
    const saved = marks();
    const news = [...ids].filter(([reference, id]) => saved[reference] !== id);
    if (news.length === 0) return;
    const next = { ...saved };
    for (const [reference, id] of news) {
      delete next[reference];
      next[reference] = id;
    }
    data.save(views.widgetsSeen, Object.fromEntries(Object.entries(next).slice(-MAX_SEEN)));
  }

  return {
    /** Takes the server's answer: the latest change of each reference, or undefined for one that has none to show. */
    take(answer: ReadonlyMap<string, FileChange | undefined>) {
      const saved = marks();
      const quiet = new Map<string, string>();
      for (const [reference, change] of answer) {
        const now = shown.get(reference);
        if (change === undefined) shown.delete(reference);
        else if (saved[reference] === undefined || change.by?.kind === "you") {
          // Nothing to compare it with yet, or this person's own work.
          quiet.set(reference, change.id);
          shown.delete(reference);
        } else if (change.id === now?.id) continue;
        else if (change.id === saved[reference]) shown.delete(reference);
        else
          shown.set(reference, {
            ...change,
            landed: now?.landed ?? false,
            // A newer change under a mark that still shows adds to what the mark is about.
            since: now?.since ?? saved[reference],
            seen: false,
          });
      }
      remember(quiet);
    },
    change: (reference: string): WidgetChange | null => shown.get(reference) ?? null,
    /** Whether it has a change that hasn't been on screen yet. */
    unseen: (reference: string) => shown.get(reference)?.seen === false,
    /** These widgets show their changes on screen, so those count as looked at. Says whether any lands now. */
    saw(references: Iterable<string>): boolean {
      if (browsers.size > 0) return false;
      const ids = new Map<string, string>();
      let landing = false;
      for (const reference of references) {
        const now = shown.get(reference);
        if (!now || now.seen) continue;
        ids.set(reference, now.id);
        shown.set(reference, { ...now, landed: true, seen: true });
        landing ||= !now.landed;
      }
      remember(ids);
      return landing;
    },
    /** The person opened this widget's work. A change it hadn't shown yet stays to be shown. */
    opened(reference: string) {
      if (shown.get(reference)?.seen) shown.delete(reference);
    },
    /**
     * Opens a web page over the canvas, which counts nothing as seen until the person closes it. The canvas can start
     * again meanwhile, for another app or a new layout, with the page still over it.
     */
    async browse(open: () => Promise<unknown>) {
      const page = Symbol();
      browsers.add(page);
      notify();
      try {
        await open();
      } finally {
        if (browsers.delete(page)) notify();
      }
    },
    browsing: () => browsers.size > 0,
    /** The sheet a web page was opened from closed, which takes the page with it. iOS never says that the page closed. */
    sheetClosed() {
      if (browsers.size === 0) return;
      browsers.clear();
      notify();
    },
    /** The canvas stops drawing. What it marks stays marked, and a newer change lands again. */
    rest() {
      for (const [reference, now] of shown) shown.set(reference, { ...now, landed: false });
    },
    /** The app went to the background: the next look starts afresh, but for what was never on screen. */
    left() {
      for (const [reference, { seen }] of shown) if (seen) shown.delete(reference);
    },
  };
}
export type WidgetChanges = ReturnType<typeof widgetChanges>;

export type Extent = { readonly y: number; readonly height: number };

/** Whether enough of a row shows to have been looked at: half of it, or half the screen for a taller one. */
export const onScreen = (row: Extent, screen: Extent) =>
  screen.height > 0 &&
  row.height > 0 &&
  Math.min(row.y + row.height, screen.y + screen.height) - Math.max(row.y, screen.y) >=
    Math.min(row.height, screen.height) / 2;
