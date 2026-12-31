import type { Bounds, Camera, Placement, Point } from "./types";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const coordinate = (n: number) => clamp(n, -1_000_000, 1_000_000);
export const edges = ["n", "s", "e", "w", "nw", "ne", "se", "sw"] as const;
export type Edge = (typeof edges)[number];
// The space Tidy, new widgets and snapping leave between two widgets.
const gap = 20;

export function world(camera: Camera, point: Point): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}

export function zoomAt(camera: Camera, pivot: Point, factor: number): Camera {
  const zoom = clamp(camera.zoom * factor, 0.1, 3);
  if (zoom === camera.zoom) return camera;
  const anchor = world(camera, pivot);
  return { x: pivot.x - anchor.x * zoom, y: pivot.y - anchor.y * zoom, zoom };
}

// The canvas tabs take a second footer row at this width (shell.css).
// A received canvas has no tabs.
export function footerRoom(width: number, tabs = true) {
  return tabs && width <= 660 ? 134 : 74;
}

export function viewport(rect: Pick<DOMRect, "width" | "height">, tabs = true) {
  const footer = footerRoom(rect.width, tabs);
  return {
    center: { x: rect.width / 2, y: (rect.height + 56 - footer) / 2 },
    width: rect.width - 48,
    height: rect.height - 56 - footer - 32,
  };
}

// The first widget starts in the middle. Let a second share the view
// without moving either the original widget or a manually chosen camera.
export function beside(
  first: Bounds,
  next: Bounds,
  area: Pick<Bounds, "width" | "height">,
): Bounds | null {
  if (
    first.width + gap + next.width > area.width ||
    Math.max(first.height, next.height) > area.height
  )
    return null;
  const x = first.x + first.width + gap;
  const y = Math.round(first.y + (first.height - next.height) / 2);
  if (x > 1_000_000 || Math.abs(y) > 1_000_000) return null;
  return { ...next, x, y };
}

// For each possible column, try the nearest gap above and below the requested
// position. Prefer places that need less panning. Existing cards never move.
export function freeSpace(
  cards: readonly Pick<Placement, "bounds">[],
  next: Bounds,
  center: Point,
  area: Pick<Bounds, "width" | "height">,
  at?: Point,
): Bounds {
  const { width, height } = next;
  const desired = at ?? { x: center.x - width / 2, y: center.y - height / 2 };
  const left = center.x - area.width / 2;
  const top = center.y - area.height / 2;
  const columns = new Set([desired.x, left, left + area.width - width]);
  const sorted = cards.map((c) => c.bounds).sort((a, b) => a.y - b.y);
  for (const b of sorted) {
    columns.add(b.x + b.width + gap);
    columns.add(b.x - width - gap);
  }
  let best = next;
  let cost = Infinity;
  for (const x of columns) {
    if (Math.abs(x) > 1_000_000 || Math.abs(x - desired.x) >= cost) continue;
    let floor = -1_000_000;
    const consider = (ceiling: number) => {
      if (ceiling < floor) return;
      const y = clamp(desired.y, floor, ceiling);
      const panX = Math.max(0, left - x, x + width - left - area.width);
      const panY = Math.max(0, top - y, y + height - top - area.height);
      const score =
        Math.hypot(x - desired.x, y - desired.y) + (at ? 0 : 2 * Math.hypot(panX, panY));
      if (score < cost) {
        cost = score;
        best = { ...next, x, y };
      }
    };
    for (const b of sorted) {
      if (x >= b.x + b.width + gap || x + width + gap <= b.x) continue;
      consider(b.y - gap - height);
      floor = Math.max(floor, b.y + b.height + gap);
    }
    consider(1_000_000);
  }
  return best;
}

// Pack rows in layout order so a second tidy leaves the widgets in place.
export function tidyCards<T extends { bounds: Bounds }>(
  cards: readonly T[],
  area: Pick<Bounds, "width" | "height">,
  center?: Point,
): T[] {
  const total = cards.reduce((sum, { bounds: b }) => sum + (b.width + gap) * (b.height + gap), 0);
  const width = Math.max(area.width, Math.sqrt((total * area.width) / area.height));
  let x = 0,
    y = 0,
    rowHeight = 0;
  const rows = cards.map((card) => {
    const b = card.bounds;
    if (x && x + b.width > width) {
      y += rowHeight + gap;
      x = rowHeight = 0;
    }
    const bounds = { ...b, x, y };
    x += b.width + gap;
    rowHeight = Math.max(rowHeight, b.height);
    return { ...card, bounds };
  });
  if (center && rows.length) {
    const box = enclosingBounds(rows.map(({ bounds }) => bounds));
    for (const { bounds } of rows) {
      bounds.x += Math.round(center.x - box.width / 2);
      bounds.y += Math.round(center.y - box.height / 2);
    }
  }
  return rows;
}

export function enclosingBounds(places: readonly Bounds[]): Bounds {
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const b of places) {
    x = Math.min(x, b.x);
    y = Math.min(y, b.y);
    right = Math.max(right, b.x + b.width);
    bottom = Math.max(bottom, b.y + b.height);
  }
  return { x, y, width: right - x, height: bottom - y };
}

export function fitCamera(
  rect: DOMRect,
  placements: readonly Pick<Placement, "bounds">[],
  maxZoom = 1,
  tabs = true,
): Camera {
  if (!placements.length) return { x: 0, y: 0, zoom: 1 };
  const { width, height, center } = viewport(rect, tabs);
  const box = enclosingBounds(placements.map((p) => p.bounds));
  const zoom = clamp(Math.min(width / box.width, height / box.height), 0.1, maxZoom);
  return {
    x: center.x - (box.x + box.width / 2) * zoom,
    y: center.y - (box.y + box.height / 2) * zoom,
    zoom,
  };
}

export function adjust(b: Bounds, edge: Edge | undefined, dx: number, dy: number): Bounds {
  if (!edge) return { ...b, x: coordinate(b.x + dx), y: coordinate(b.y + dy) };
  const west = edge.includes("w");
  const north = edge.includes("n");
  const width = clamp(b.width + (west ? -dx : edge.includes("e") ? dx : 0), 240, 8000);
  const height = clamp(b.height + (north ? -dy : edge.includes("s") ? dy : 0), 160, 8000);
  const x = west ? coordinate(b.x + b.width - width) : b.x;
  const y = north ? coordinate(b.y + b.height - height) : b.y;
  return {
    x,
    y,
    width: west ? b.width + b.x - x : width,
    height: north ? b.height + b.y - y : height,
  };
}

// Keeps a thrown widget in `view`, or no farther out than where it was let go. Null when it is larger than the view.
export function landIn(view: Bounds, from: Bounds, to: Bounds): Bounds | null {
  if (to.width > view.width || to.height > view.height) return null;
  const right = view.x + view.width - to.width;
  const bottom = view.y + view.height - to.height;
  return {
    ...to,
    x: clamp(to.x, Math.min(view.x, from.x), Math.max(right, from.x)),
    y: clamp(to.y, Math.min(view.y, from.y), Math.max(bottom, from.y)),
  };
}

// Where a snapped widget lines up: the line `at` on the axis, `from` one end
// of the two widgets `to` the other.
export type Guide = { axis: "x" | "y"; at: number; from: number; to: number };

const sides = {
  x: { size: "width", across: "y", breadth: "height", low: "w", high: "e" },
  y: { size: "height", across: "x", breadth: "width", low: "n", high: "s" },
} as const;

// Tidies only the picked widgets, as one block from their top left corner, or as near to it as is clear.
export function tidySome<T extends { id: string; bounds: Bounds }>(
  cards: readonly T[],
  picked: ReadonlySet<string>,
  area: Pick<Bounds, "width" | "height">,
): T[] {
  const some = cards.filter((c) => picked.has(c.id));
  if (!some.length) return [];
  const tidied = tidyCards(some, area);
  const { x, y } = enclosingBounds(some.map((c) => c.bounds));
  const { width, height } = enclosingBounds(tidied.map((c) => c.bounds));
  const at = freeSpace(
    cards.filter((c) => !picked.has(c.id)),
    { x, y, width, height },
    { x, y },
    area,
    { x, y },
  );
  return tidied.map((c) => ({
    ...c,
    bounds: { ...c.bounds, x: c.bounds.x + at.x, y: c.bounds.y + at.y },
  }));
}

// Move or resize like `adjust`, pulling each axis to the nearest neighbor within
// `radius`: the same edge of any card, or one gap away from a card beside it.
// A tie goes to the closer card, then to the lower coordinate, so the order of
// `cards` never changes where it lands. Size limits apply last and drop a guide they break.
export function snapTo(
  b: Bounds,
  edge: Edge | undefined,
  dx: number,
  dy: number,
  cards: readonly Bounds[],
  radius: number,
): { bounds: Bounds; guides: Guide[] } {
  const free = adjust(b, edge, dx, dy);
  const pull = (axis: "x" | "y") => {
    const { size, across, breadth, ...ends } = sides[axis];
    const low = !edge || edge.includes(ends.low);
    const high = !edge || edge.includes(ends.high);
    const start = b[axis] + (axis === "x" ? dx : dy);
    const end = start + b[size];
    let best: { by: number; away: number; at: number; far: boolean; card: Bounds } | undefined;
    for (const card of cards) {
      const away = Math.max(
        0,
        card[across] - free[across] - free[breadth],
        free[across] - card[across] - card[breadth],
      );
      const consider = (at: number, far: boolean) => {
        const by = at - (far ? end : start);
        const closer = best
          ? Math.abs(by) - Math.abs(best.by) || away - best.away || by - best.by
          : -1;
        if (Math.abs(by) <= radius && closer < 0) best = { by, away, at, far, card };
      };
      const near = card[axis];
      const other = near + card[size];
      const beside = away <= gap;
      if (low) {
        consider(near, false);
        if (beside) consider(other + gap, false);
      }
      if (high) {
        consider(other, true);
        if (beside) consider(near - gap, true);
      }
    }
    return best;
  };
  const x = pull("x");
  const y = pull("y");
  const bounds = adjust(b, edge, dx + (x?.by ?? 0), dy + (y?.by ?? 0));
  const guides: Guide[] = [];
  for (const [axis, hit] of [
    ["x", x],
    ["y", y],
  ] as const) {
    if (!hit) continue;
    const { size, across, breadth } = sides[axis];
    if (Math.abs(bounds[axis] + (hit.far ? bounds[size] : 0) - hit.at) > 0.01) continue;
    guides.push({
      axis,
      at: hit.at,
      from: Math.min(bounds[across], hit.card[across]),
      to: Math.max(bounds[across] + bounds[breadth], hit.card[across] + hit.card[breadth]),
    });
  }
  return { bounds, guides };
}
