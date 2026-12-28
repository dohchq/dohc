import type { Lists } from "./content.ts";
import { esc } from "./view.ts";

function printArt(name: string) {
  return `src="/${name}-print.webp" srcset="/${name}-thumb.webp 216w, /${name}-print.webp 344w" sizes="(max-width: 720px) 60px, 200px" fetchpriority="low"`;
}

// This small version of Little Shop runs entirely on the visitor's page.
// It uses the prints and starting quantities in examples/little-shop/stock.
export function shelf({ Stock, Sales }: Lists, place: string) {
  const sale = Sales!.rows.find((row) => row[2] === "Sold");
  const prints = Stock!.rows
    .map(([title, price, left], i) => {
      const name = esc(String(title));
      return `<div class="stall-print">
      <img ${printArt(Stock!.art![i]!)} width="160" height="200" decoding="async" alt="" draggable="false">
      <div><strong>${name}</strong><span>$${price} each, ${left} left</span></div>
      <button type="button" data-key="${place}-sell-${i}" data-sell="${i}" aria-label="${left ? `Sell one copy of ${name}` : `Sold out: ${name}`}"${left ? "" : " disabled"}>${left ? "Sell one" : "Sold out"}</button>
    </div>`;
    })
    .join("");
  const remaining = Stock!.rows.reduce((sum, row) => sum + Number(row[2]), 0);
  return `<div class="stall">${prints}</div>
    <div class="receipt">${
      sale
        ? `<span>${esc(String(sale[0]))} sold for <b>$${sale[1]}</b></span><button type="button" data-key="${place}-undo" data-undo-sale>Undo sale</button>`
        : `<span>${remaining} prints left</span><span>Sample shop</span>`
    }</div>`;
}

export function catalogue({ Stock }: Lists) {
  const { rows, art, cover = 0 } = Stock!;
  const prints = rows
    .map(
      ([name, price, left]) =>
        `<div${left ? "" : " data-out"}><span>${esc(String(name))}</span><b>${left ? "$" + price : "Sold out"}</b></div>`,
    )
    .join("");
  return `<div class="lookbook">
    <h3>Low Tide Prints</h3>
    <img ${printArt(art![cover]!)} alt="${esc(String(rows[cover]![0]))} cover" width="176" height="220" draggable="false" decoding="async">
    <div class="price-list">${prints}</div>
  </div>`;
}
