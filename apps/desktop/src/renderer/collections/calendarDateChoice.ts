import { useSyncExternalStore } from "react";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import { isWorkCard, type Layout } from "../../canvasLayout";
// While Undo is available all placements can display the unique date without
// writing a new dependency into any of their layouts, including hidden ones.
// After Undo, keep the old hash suppressed for placements still refreshing.
// The restored revision has no such field. The next add replaces this entry.
type DateChoice = { fieldId: string; hash: string; tableId: string; revision: number };
type Entry = { adding: true } | DateChoice;
const choices = new WeakMap<WorkspaceSession, Map<string, Entry>>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function calendarDate(session: WorkspaceSession, datasetId: string) {
  return choices.get(session)?.get(datasetId);
}
export function useCalendarDate(session: WorkspaceSession, datasetId: string) {
  return useSyncExternalStore(subscribe, () => calendarDate(session, datasetId));
}
export function finishDate(session: WorkspaceSession, datasetId: string, choice: Entry) {
  if (calendarDate(session, datasetId) !== choice) return;
  choices.get(session)?.delete(datasetId);
  for (const notify of listeners) notify();
}

export function setCalendarDate(session: WorkspaceSession, datasetId: string, entry: Entry) {
  const dates = choices.get(session) ?? new Map<string, Entry>();
  choices.set(session, dates);
  dates.set(datasetId, entry);
  for (const notify of listeners) notify();
}
// A removed widget can come back with all its settings. Once a view has
// explicitly used this field, an older notice must not remove it.
export function keepChosenDates(session: WorkspaceSession, layout: Layout) {
  const dates = choices.get(session);
  if (!dates?.size) return;
  for (const [datasetId, choice] of dates) {
    if ("adding" in choice) continue;
    const id = choice.fieldId;
    if (
      layout.cards.some(
        (c) =>
          isWorkCard(c) &&
          c.view &&
          (c.view.field === id ||
            c.view.sort?.fieldId === id ||
            c.view.filters?.some((f) => f.fieldId === id)),
      )
    )
      finishDate(session, datasetId, choice);
  }
}
