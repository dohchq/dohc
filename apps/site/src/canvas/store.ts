// The lists on the page. Every widget that shows a list draws from here, so a
// change made in one place appears in all of them.

import type { Cell, Lists } from "./content.ts";

export const lists: Lists = {};
let seed: Lists = {};
const watchers = new Set<(name: string) => void>();

export function loadLists(from: Lists) {
  seed = from;
  Object.assign(lists, structuredClone(from));
}
export function onListChange(watch: (name: string) => void) {
  watchers.add(watch);
}
const changed = (name: string) => {
  for (const watch of watchers) watch(name);
};
export function resetLists() {
  loadLists(seed);
  for (const name of Object.keys(lists)) changed(name);
}

/** A control's `data-cell` names the list, row and field it changes. */
export function cellAt(path: string) {
  const [name, row, field] = path.split("/") as [string, string, string];
  const list = lists[name]!;
  return {
    field: list.fields[Number(field)]!,
    value: list.rows[Number(row)]![Number(field)]!,
    set(value: Cell) {
      list.rows[Number(row)]![Number(field)] = value;
      changed(name);
    },
  };
}
/** Adds to a count. It never goes below zero. */
export function step(path: string, by: number) {
  const cell = cellAt(path);
  const next = Number(cell.value) + by;
  if (next >= 0) cell.set(next);
}

/** Redraws an element and puts keyboard focus back on the same control. */
export function repaint(element: Element, html: string) {
  const active = document.activeElement;
  const key = element.contains(active) ? (active as HTMLElement).dataset.key : undefined;
  element.innerHTML = html;
  if (!key) return;
  const again = [...element.querySelectorAll<HTMLElement>("[data-key]")].find(
    (control) => control.dataset.key === key,
  );
  // A change can turn off or remove its own button, so focus moves to the nearest one still on.
  const next =
    again && !again.matches(":disabled")
      ? again
      : (again?.parentElement!.querySelector<HTMLElement>("button:enabled") ??
        element.querySelector<HTMLElement>("button:enabled") ??
        element.closest(".cx-card")?.querySelector<HTMLElement>(".cx-grip"));
  next?.focus({ preventScroll: true });
}
