import type { List } from "./content.ts";
import { esc } from "./view.ts";

/** The stock list with a Sell button on each print. */
export function standHtml({ rows, art }: List, place: string): string {
  return rows
    .slice(0, 2)
    .map(
      ([name, price, left], i) =>
        `<li><img src="/${art![i]}.png" width="56" height="42" alt="" loading="lazy" decoding="async"><p><strong>${esc(String(name))}</strong><span>$${price}</span></p><output><b>${left}</b> left</output><button type="button" data-sell="${i}" data-key="${place}-${i}" aria-label="Sell ${esc(String(name))}"${left ? "" : " disabled"}>Sell</button></li>`,
    )
    .join("");
}
