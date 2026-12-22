// The two lists the page shares. Every widget that shows a list draws from
// here, so a change made in one place appears in all of them.

import { guests, stock, type Guest, type Print } from "./content.ts";

type ListName = "guests" | "stock";
const copy = () => ({
  guests: guests.map((g) => ({ ...g })),
  stock: stock.map((p) => ({ ...p })),
});

export const lists: { guests: Guest[]; stock: Print[] } = copy();
const watchers = new Set<(name: ListName) => void>();

export function onListChange(watch: (name: ListName) => void) {
  watchers.add(watch);
}
export function changed(name: ListName) {
  for (const watch of watchers) watch(name);
}
export function sell(index: number, by = -1) {
  const item = lists.stock[index];
  if (!item || item.left + by < 0) return;
  item.left += by;
  changed("stock");
}
export function resetLists() {
  Object.assign(lists, copy());
  changed("guests");
  changed("stock");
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
  // Selling the last print turns its button off, so focus moves to the nearest one still on.
  const next = again?.matches(":disabled")
    ? (again.parentElement!.querySelector<HTMLElement>("button:enabled") ??
      element.querySelector<HTMLElement>("button:enabled"))
    : again;
  next?.focus({ preventScroll: true });
}
