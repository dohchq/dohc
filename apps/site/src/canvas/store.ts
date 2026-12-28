// The lists on the page. Every widget that shows a list draws from here, so a
// change made in one place appears in all of them.

import type { Cell, Lists } from "./content.ts";

export const lists: Lists = {};
let seed: Lists = {};
const watchers = new Set<(names: readonly string[]) => void>();

export function loadLists(from: Lists) {
  seed = from;
  Object.assign(lists, structuredClone(from));
}
export function onListChange(watch: (names: readonly string[]) => void) {
  watchers.add(watch);
}
const changed = (...names: string[]) => {
  for (const watch of watchers) watch(names);
};
export function resetLists() {
  loadLists(seed);
  changed(...Object.keys(lists));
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

/** Stock and the sales book change together, even if one isn't on screen. */
export function sellPrint(index: number) {
  const stock = lists.Stock!.rows[index]!;
  if (!Number(stock[2])) return;
  stock[2] = Number(stock[2]) - 1;
  const sale = [stock[0]!, stock[1]!, "Sold"];
  lists.Sales!.rows.unshift(sale);
  changed("Stock", "Sales");
  return sale;
}
export function undoSale() {
  const sale = lists.Sales!.rows.find((row) => row[2] === "Sold");
  if (!sale) return;
  const stock = lists.Stock!.rows.find((row) => row[0] === sale[0])!;
  stock[2] = Number(stock[2]) + 1;
  sale[2] = "Cancelled";
  changed("Stock", "Sales");
  return sale;
}
export function chooseCover(index: number) {
  lists.Stock!.cover = index;
  changed("Stock");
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
        element.querySelector<HTMLElement>("[data-undo-sale]") ??
        element.querySelector<HTMLElement>("button:enabled") ??
        element.closest(".cx-card")?.querySelector<HTMLElement>(".cx-grip"));
  next?.focus({ preventScroll: true });
}
