import { useSyncExternalStore } from "react";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import { isWorkCard, type Layout, type KnownCard } from "../../canvasLayout";
import { appKey, changeView } from "../../canvasPlacement";
// While Undo is available all placements can display the unique date without
// writing a new dependency into any of their layouts, including hidden ones.
export type DateChoice = {
  fieldId: string;
  hash: string;
  tableId: string;
  revision: number;
  kept?: true;
  placements: Map<string, { reference: string; save(): void }>;
};

// A calendar can unmount before the next rules change. Remember only the
// placements that displayed this date and apply it to their latest settings.
export function deferCalendarDate(
  choice: DateChoice,
  layout: Layout,
  id: string,
  edit: (canvas: string, change: (layout: Layout) => Layout) => void,
) {
  const card = layout.cards.find((c) => c.id === id);
  if (!card || !isWorkCard(card) || card.view?.kind !== "calendar" || card.view.field) return;
  const { reference } = card;
  const canvas = layout.id;
  choice.placements.set(appKey(canvas, id), {
    reference,
    save: () =>
      edit(canvas, (latest) => {
        const current = latest.cards.find((c) => c.id === id);
        if (
          !current ||
          !isWorkCard(current) ||
          current.reference !== reference ||
          current.view?.kind !== "calendar" ||
          current.view.field
        )
          return latest;
        return changeView(latest, id, { ...current.view, field: choice.fieldId });
      }),
  });
}

// A removed widget may outlive Date's notice. Compare it with a replacement
// using the choice it would have saved if it had stayed on the canvas.
export function removedCalendar(session: WorkspaceSession, canvas: string, card: KnownCard) {
  if (isWorkCard(card) && card.view?.kind === "calendar" && !card.view.field) {
    const key = appKey(canvas, card.id);
    for (const choice of choices.get(session)?.values() ?? []) {
      if ("adding" in choice || choice.placements.get(key)?.reference !== card.reference) continue;
      const view = card.view;
      return () => (choice.kept ? { ...card, view: { ...view, field: choice.fieldId } } : card);
    }
  }
  return () => card;
}
type Entry = { adding: true } | DateChoice;
const choices = new WeakMap<WorkspaceSession, Map<string, Entry>>();
// A sibling may still be rendering an undone revision when another placement
// starts a second add. Never pin a field from that old snapshot.
const retired = new WeakMap<WorkspaceSession, Set<string>>();
export function retiredDate(session: WorkspaceSession, hash: string) {
  return retired.get(session)?.has(hash) === true;
}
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
export function finishDate(
  session: WorkspaceSession,
  datasetId: string,
  choice: Entry,
  keep = true,
) {
  if (calendarDate(session, datasetId) !== choice) return;
  choices.get(session)?.delete(datasetId);
  if ("placements" in choice) {
    if (keep) {
      choice.kept = true;
      // A filter or explicit choice can release Undo inside a layout publish.
      // Finish that write before reading the latest card in each placement.
      for (const pin of choice.placements.values()) queueMicrotask(pin.save);
    } else {
      const hashes = retired.get(session) ?? new Set<string>();
      retired.set(session, hashes.add(choice.hash));
    }
    choice.placements.clear();
  }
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
    for (const card of layout.cards) {
      const key = appKey(layout.id, card.id);
      const pin = choice.placements.get(key);
      if (
        pin &&
        (!isWorkCard(card) ||
          card.reference !== pin.reference ||
          card.view?.kind !== "calendar" ||
          card.view.field)
      )
        choice.placements.delete(key);
    }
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
