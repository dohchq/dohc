// The small apps, drawn for the demo. They use the same sums as the apps in examples/.

import {
  dollars,
  runningLow,
  salesByPrint,
} from "../../../../examples/print-shop/sales-dashboard/sales.ts";
import { euros, settleUp } from "../../../../examples/trip/trip-planner/settle.ts";
import type { Cell, List, Lists } from "./content.ts";
import { catalogue, shelf } from "./stand.ts";
import { esc } from "./view.ts";

type Row = { at: number; cell: (field: string) => Cell; path: (field: string) => string };

function read(lists: Lists, name: string): Row[] {
  const list: List = lists[name]!;
  const index = (field: string) => list.fields.findIndex((f) => f.name === field);
  return list.rows.map((row, at) => ({
    at,
    cell: (field) => row[index(field)]!,
    path: (field) => `${name}/${at}/${index(field)}`,
  }));
}

function tripPlanner(lists: Lists, place: string) {
  const going = read(lists, "Guests").filter((guest) => guest.cell("Status") === "Going");
  const paid = going.filter((guest) => guest.cell("Paid")).length;
  const share = going.length ? Math.round((paid / going.length) * 100) : 0;
  const deposits = `<p><strong>${paid} of ${going.length}</strong> deposits paid</p><div class="cx-meter" aria-hidden="true"><i style="width:${share}%"></i></div>${going
    .map((guest) => {
      const name = esc(String(guest.cell("Name")));
      return `<label><input type="checkbox" data-cell="${guest.path("Paid")}" data-key="${place}-${guest.at}" aria-label="${name} paid the deposit"${guest.cell("Paid") ? " checked" : ""}>${name}<span>${guest.cell("Paid") ? "Paid" : ""}</span></label>`;
    })
    .join("")}`;
  if (!lists.Expenses) return deposits;
  const { total, each, payments } = settleUp(
    going.map((guest) => String(guest.cell("Name"))),
    read(lists, "Expenses").map((spent) => ({
      by: String(spent.cell("Paid by") ?? ""),
      amount: Number(spent.cell("Amount")),
    })),
  );
  return `${deposits}<hr><p>${going.length ? `<strong>${euros.format(each)}</strong> each, ` : ""}${euros.format(total)} in all</p><ul>${payments
    .map(
      ({ from, to, amount }) =>
        `<li>${esc(from)} owes ${esc(to)}<b>${euros.format(amount)}</b></li>`,
    )
    .join("")}</ul>`;
}

function salesDashboard(lists: Lists, place: string) {
  const stock = read(lists, "Stock").map((print) => ({
    id: print.path("Left"),
    version: 1,
    name: String(print.cell("Print")),
    left: Number(print.cell("Left")),
    reorderAt: Number(print.cell("Reorder at")),
  }));
  const sales = salesByPrint(
    stock,
    read(lists, "Orders").map((order) => ({
      print: String(order.cell("Print") ?? ""),
      copies: Number(order.cell("Copies")),
      total: Number(order.cell("Total")),
    })),
  );
  const most = sales.prints[0]?.copies || 1;
  const low = runningLow(stock);
  return `<p><strong>${dollars.format(sales.total)}</strong> from ${sales.copies} prints</p><h3>Best sellers</h3><ul class="cx-bars">${sales.prints
    .map(
      ({ name, copies }) =>
        `<li><span>${esc(name)}</span><i class="cx-meter"><i style="width:${Math.round((copies / most) * 100)}%"></i></i><b>${copies}</b></li>`,
    )
    .join("")}</ul><hr><h3>Running low</h3>${
    low.length
      ? `<ul class="cx-low">${low
          .map(
            ({ id, name, left }) =>
              `<li><span>${esc(name)}</span>${left} left<button type="button" data-cell="${id}" data-by="5" data-key="${place}-${id}" aria-label="Add 5 ${esc(name)}">Add 5</button></li>`,
          )
          .join("")}</ul>`
      : "<p>Nothing to reprint.</p>"
  }`;
}

const APPS: Record<string, (lists: Lists, place: string) => string> = {
  "trip-planner": tripPlanner,
  "print-shelf": shelf,
  catalogue,
  "sales-dashboard": salesDashboard,
};
export const appHtml = (app: string, lists: Lists, place: string) =>
  `<div class="cx-app" data-app="${app}">${APPS[app]!(lists, place)}</div>`;
