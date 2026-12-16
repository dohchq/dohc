import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { Layout, Bounds, Point, Source } from "./canvasLayout";

const sizes = {
  room: [434, 610],
  app: [540, 560],
  table: [748, 470],
  file: [530, 490],
} as const;
export function widgetSize(source: Source) {
  const [width, height] =
    source.kind === "file" && fileKindForPath(source.path).displayKind === "markdown"
      ? ([336, 244] as const)
      : sizes[source.kind];
  return { width, height };
}

type Size = Pick<Bounds, "width" | "height">;
type Item = { source: Source; reference: string };

export const nextZ = (cards: Layout["cards"]) =>
  cards.reduce((top, c) => Math.max(top, c.z), 0) + 1;

// Fill a row before starting the next. On a crowded canvas leave the earlier headings exposed.
function position(
  cards: Layout["cards"],
  source: Source,
  center: Point,
  size: Size,
  batch: number,
  at?: Point,
) {
  const { width: w, height: h } = widgetSize(source);
  const width = Math.min(w, Math.max(280, size.width));
  const height = Math.min(h, Math.max(200, size.height));
  if (at) {
    let { x, y } = at;
    while (cards.some(({ bounds: b }) => Math.abs(b.x - x) < 24 && Math.abs(b.y - y) < 42)) {
      x += 26;
      y += 50;
    }
    return { x, y, width, height };
  }
  const columns = Math.max(1, Math.floor((size.width + 20) / (width + 20)));
  const span = Math.min(columns, batch);
  const cx = Math.round(center.x - width / 2);
  const cy = Math.round(center.y - height / 2);
  const left = cx - ((span - 1) * (width + 20)) / 2;
  const top =
    cy - Math.min(Math.max(0, (size.height - height) / 2), Math.floor((batch - 1) / span) * 24);
  const offsets = Array.from({ length: span }, (_, i) => left + i * (width + 20));
  if (span === 1) {
    const space = Math.max(0, (size.width - width) / 2);
    offsets.push(cx + space, cx - space);
  }
  const ordered = cards.map((c) => c.bounds).sort((a, b) => a.y - b.y);
  const candidates = offsets.map((x) => {
    let y = top;
    for (const b of ordered) {
      if (b.y >= y + height + 16) break;
      if (x < b.x + b.width + 16 && x + width + 16 > b.x) y = Math.max(y, b.y + 50);
    }
    // Keep the composer in view without shifting earlier headings off screen.
    const remaining = Math.floor(center.y + size.height / 2 - y);
    return {
      x,
      y,
      width,
      height: source.kind === "room" && remaining >= 360 ? Math.min(height, remaining) : height,
    };
  });
  return candidates.reduce((best, b) => (b.y < best.y ? b : best));
}

export function placeCards(
  layout: Layout,
  items: Item[],
  center: Point,
  size: Size,
  at?: Point,
  match: "view" | "reference" = "view",
) {
  const cards = [...layout.cards];
  let focus: Layout["cards"][number] | undefined;
  let z = nextZ(cards);
  for (const [i, { reference, source }] of items.entries()) {
    const view = source.kind === "table" ? source.view : undefined;
    const present = cards.find(
      (c) =>
        c.reference === reference &&
        (match === "reference" ||
          ((c.view?.kind ?? "table") === (view?.kind ?? "table") && c.view?.field === view?.field)),
    );
    if (present) {
      focus = present;
      continue;
    }
    const origin = at && { x: Math.round(at.x + i * 26), y: Math.round(at.y + i * 50) };
    const bounds = position(cards, source, center, size, items.length, origin);
    focus = {
      id: crypto.randomUUID(),
      reference,
      bounds,
      view,
      z: z++,
    };
    cards.push(focus);
  }
  return { layout: cards.length === layout.cards.length ? layout : { ...layout, cards }, focus };
}
