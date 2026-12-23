import type { Print } from "./content.ts";
import { esc } from "./view.ts";

/** The stock list with a Sell button on each print. */
export function standHtml(stock: readonly Print[], place: string): string {
  return stock
    .slice(0, 2)
    .map(
      (item, i) =>
        `<li><img src="/${item.art}.png" width="56" height="42" alt="" loading="lazy" decoding="async"><p><strong>${esc(item.name)}</strong><span>$${item.price}</span></p><output><b>${item.left}</b> left</output><button type="button" data-sell="${i}" data-key="${place}-${i}" aria-label="Sell ${esc(item.name)}"${item.left ? "" : " disabled"}>Sell</button></li>`,
    )
    .join("");
}
