import {
  type DecisionCard,
  isDecisionCard,
  decisionOn,
  sameWidget,
  nextZ,
  widgetSize,
  type CollectionTableView,
} from "@dohc/workspace-contracts/canvas";
import {
  isBrowserCard,
  isMain,
  isWorkCard,
  type Bounds,
  type CanvasView,
  type KnownCard as Card,
  type Layout,
  type Point,
  type Source,
  type WorkCard,
} from "./canvasLayout";

export { nextZ, widgetSize };

/** A Widget on the stage. `source` is null while its reference can't be opened. */
export type Placement = Pick<Card, "id" | "bounds" | "z"> & {
  reference?: Card["reference"];
  source: Source | null;
  privateThread?: boolean;
  decision?: DecisionCard["decision"];
  // What its change light is kept under, where that isn't its id.
  seenAs?: string;
};

export function placement(card: Card, source: Source | undefined): Placement & Card {
  if (!source) return { ...card, source: null };
  const view =
    source.kind === "table" && source.recordId === undefined && isWorkCard(card)
      ? card.view
      : undefined;
  return { ...card, source: source.kind === "table" ? { ...source, view } : source };
}

/** What App access reviews: a version's copy of an app, named once the open version's name is known, or Main's. */
export const appVersion = (
  versionId: string | undefined,
  open: { id: string; name?: string } | null | undefined,
) =>
  versionId === undefined || isMain(versionId)
    ? undefined
    : open?.id === versionId
      ? open
      : { id: versionId };

/** The key a running App is kept under. Card ids are unique only within one canvas. */
export const appKey = (canvas: string, cardId: string) => canvas + "/" + cardId;

// Running apps and web pages share one limit. To make room, close another canvas's least recent view, else one on
// this canvas that isn't `inUse`.
export function startView<View extends { key: string; canvas: string }>(
  before: View[],
  target: View,
  limit: number,
  inUse: string | null,
): View[] {
  if (limit <= 0 || before.some((v) => v.key === target.key)) return before;
  if (before.length < limit) return [...before, target];
  let victim = before.findIndex((v) => v.canvas !== target.canvas);
  if (victim === -1 && inUse) victim = before.findIndex((v) => v.key !== inUse);
  if (victim === -1) victim = 0;
  return [...before.slice(0, victim), ...before.slice(victim + 1), target];
}

/** The table's view of a card's saved view settings. */
export function tableView(viewId: string, view: CanvasView | undefined): CollectionTableView {
  const { kind = "table", field, search = "", filters = [], sort = null } = view ?? {};
  return {
    viewId,
    name: kind,
    kind,
    search,
    filters,
    sort,
    ...(kind === "board" && { groupBy: field }),
    ...(kind === "calendar" && { dateField: field }),
  };
}

/** The view settings a card saves for the table's view. Defaults are left out. */
export function savedView(view: CollectionTableView): CanvasView {
  const field =
    view.kind === "board" ? view.groupBy : view.kind === "calendar" ? view.dateField : undefined;
  return {
    kind: view.kind,
    ...(field && { field }),
    ...(view.search && { search: view.search }),
    ...(view.filters.length && { filters: view.filters }),
    ...(view.sort && { sort: view.sort }),
  };
}

/** Move widgets and raise them above the rest, stacked among themselves as they were. */
export function moveCards(layout: Layout, places: ReadonlyMap<string, Bounds>): Layout {
  const moved = layout.cards.filter((c) => places.has(c.id)).toSorted((a, b) => a.z - b.z);
  if (!moved.length) return layout;
  const top = nextZ(layout.cards);
  const raised = new Map(
    moved.map((c, i) => [c.id, { ...c, bounds: places.get(c.id)!, z: top + i }]),
  );
  return { ...layout, cards: layout.cards.map((c) => raised.get(c.id) ?? c) };
}

export const sameBounds = (a: Bounds, b: Bounds) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * Where a widget moved from `from` to `to` goes to be back at `to`, or null when it no longer lies
 * where the first move left it. A move alone keeps a size chosen since.
 */
export function movedBack(now: Bounds, from: Bounds, to: Bounds): Bounds | null {
  if (now.x !== from.x || now.y !== from.y) return null;
  if (from.width === to.width && from.height === to.height) return { ...now, x: to.x, y: to.y };
  return sameBounds(now, from) ? to : null;
}

export function removeCard(layout: Layout, id: string): Layout {
  const cards = layout.cards.filter((c) => c.id !== id);
  return cards.length === layout.cards.length ? layout : { ...layout, cards };
}

export const settings = (view: CanvasView | undefined) => JSON.stringify(tableView("", view));

/**
 * Put a removed card back, unless it is already there or the same Widget is there with the same
 * saved search, filters and sort. Skipping for any other match would lose what this card saved.
 * Check against the cards present before the step, so placements restored together can coexist.
 * Each browser is its own Widget, even at the same address.
 */
export function restoreCard(layout: Layout, card: Card, existing = layout.cards): Layout {
  if (isDecisionCard(card) && decisionOn(existing, card.decision)) return layout;
  const work = isWorkCard(card);
  const back = existing.some(
    (c) =>
      c.id === card.id ||
      (work &&
        c.reference === card.reference &&
        isWorkCard(c) &&
        sameWidget(c, card) &&
        settings(c.view) === settings(card.view)),
  );
  return back ? layout : { ...layout, cards: [...layout.cards, card] };
}

export function changeView(layout: Layout, id: string, view: CanvasView): Layout {
  return { ...layout, cards: layout.cards.map((c) => (c.id === id ? { ...c, view } : c)) };
}

export const overlaps = (a: Bounds, b: Bounds) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/**
 * Stacks an agent's next web page on the newest one in view, with that page's heading showing. An agent acts only on
 * a page in view, so each page taking its own space would strand the earlier ones. Null when no page is in view or
 * another Widget lies there.
 */
export function onNewestPage(
  cards: Layout["cards"],
  others: readonly { bounds: Bounds }[],
  next: Bounds,
  view: Bounds,
): Bounds | null {
  const page = cards.filter((c) => isBrowserCard(c) && overlaps(c.bounds, view)).at(-1)?.bounds;
  if (!page) return null;
  // Ending where the page below ends keeps the camera still, until that would leave too little to read.
  const left = page.height - 50;
  const height = left >= 300 ? Math.min(next.height, left) : next.height;
  const spot = { ...next, x: page.x, y: page.y + 50, height };
  return others.some((c) => overlaps(c.bounds, spot)) ? null : spot;
}

type Size = Pick<Bounds, "width" | "height">;
type Item = { source: Source; reference: string };

function dropPoint(cards: Layout["cards"], at: Point, i: number, previous?: Point) {
  const dx = 26;
  const dy = 50;
  let x = Math.round(at.x + i * dx);
  let y = Math.round(at.y + i * dy);
  // The previous drop tried every step up to its landing. Rounding can put this
  // origin on a different diagonal, so only skip steps on the same one.
  if (previous && previous.x >= x) {
    const steps = (previous.x - x) / dx;
    if (Number.isInteger(steps) && previous.y === y + steps * dy) {
      x = previous.x + dx;
      y = previous.y + dy;
    }
  }
  while (cards.some(({ bounds: b }) => Math.abs(b.x - x) < 24 && Math.abs(b.y - y) < 42)) {
    x += dx;
    y += dy;
  }
  return { x, y };
}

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
  if (at) return { ...at, width, height };
  const columns = Math.max(1, Math.floor((size.width + 20) / (width + 20)));
  const span = Math.min(columns, batch);
  const cx = Math.round(center.x - width / 2);
  const cy = Math.round(center.y - height / 2);
  const left = cx - ((span - 1) * (width + 20)) / 2;
  const top =
    cy - Math.min(Math.max(0, (size.height - height) / 2), Math.floor((batch - 1) / span) * 24);
  const room =
    source.kind === "room" ? undefined : cards.find((c) => c.reference === "room")?.bounds;
  const offsets = Array.from({ length: span }, (_, i) => left + i * (width + 20));
  if (span === 1) {
    const space = Math.max(0, (size.width - width) / 2);
    offsets.push(cx + space, cx - space);
  }
  const ordered = cards.map((c) => c.bounds).sort((a, b) => a.y - b.y);
  const candidate = (x: number) => {
    let y = top;
    for (const b of ordered) {
      if (b.y >= y + height + 16) break;
      if (x < b.x + b.width + 16 && x + width + 16 > b.x) y = Math.max(y, b.y + 50);
    }
    // Fit the view, so the camera needn't move earlier headings under the top controls.
    const remaining = Math.floor(center.y + size.height / 2 - y);
    return {
      x,
      y,
      width,
      height: remaining >= 360 ? Math.min(height, remaining) : height,
    };
  };
  const clearOfRoom = (b: Bounds) =>
    !room ||
    b.x >= room.x + room.width + 16 ||
    b.x + b.width + 16 <= room.x ||
    b.y >= room.y + room.height + 16 ||
    b.y + b.height + 16 <= room.y;
  const candidates = offsets.map(candidate);
  const clear = candidates.filter(clearOfRoom);
  if (!clear.length && room) {
    const right = room.x + room.width + 20;
    const leftSide = room.x - width - 20;
    const visible = (x: number) =>
      Math.max(
        0,
        Math.min(x + width, center.x + size.width / 2) - Math.max(x, center.x - size.width / 2),
      );
    clear.push(candidate(visible(leftSide) > visible(right) ? leftSide : right));
  }
  return (clear.length ? clear : candidates).reduce((best, b) => (b.y < best.y ? b : best));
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
  const byReference = Map.groupBy(cards, (c) => c.reference);
  let focus: Card | undefined;
  let drop: Point | undefined;
  let z = nextZ(cards);
  for (const [i, { reference, source }] of items.entries()) {
    const view = source.kind === "table" && source.recordId === undefined ? source.view : undefined;
    const matches = byReference.get(reference) ?? [];
    // Every browser placed is a new one, even at an address already on the canvas.
    const present =
      source.kind !== "browser" &&
      matches.find(
        (c): c is WorkCard =>
          isWorkCard(c) && (match === "reference" || sameWidget(c, { reference, view })),
      );
    if (present) {
      focus = present;
      continue;
    }
    if (at) drop = dropPoint(cards, at, i, drop);
    const bounds = position(cards, source, center, size, items.length, drop);
    const id = crypto.randomUUID();
    if (source.kind === "browser") {
      const { url, title, profile } = source;
      const browser = {
        url,
        ...(title ? { title } : {}),
        ...(profile === "incognito" && { profile }),
      };
      focus = { id, reference: "browser", bounds, z: z++, browser };
    } else {
      focus = { id, reference, bounds, view, z: z++ };
      matches.push(focus);
      byReference.set(reference, matches);
    }
    cards.push(focus);
  }
  return { layout: cards.length === layout.cards.length ? layout : { ...layout, cards }, focus };
}
