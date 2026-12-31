import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import type { Mark } from "./canvasInk";
import type { Placement } from "./types";

export type PlayEdge = { from: string; to: string; label?: string };

export function isPlayable(p: Placement) {
  return (
    !!p.source &&
    !p.privateThread &&
    !p.decision &&
    p.source.kind !== "room" &&
    !(p.source.kind === "browser" && p.source.profile === "incognito")
  );
}

// inkScene already resolves this folder's bindings and drops deleted marks.
// The arrowheads (including a reversed or two-way arrow) live on the originals.
export function playEdges(marks: readonly Mark[], snapshots: readonly ElementSnapshot[]) {
  const originals = new Map<string, ElementSnapshot>();
  for (const e of snapshots) {
    if (e.opacity !== 0 && (e.type === "arrow" || (e.type === "text" && e.containerId)))
      originals.set(e.id, e);
  }
  if (!originals.size) return [];
  const arrows: { id: string; from: string; to: string }[] = [];
  const labels = new Map<string, string>();
  for (const m of marks) {
    const e = originals.get(m.id);
    if (!e || m.proposal || m.detached || m.canvas?.suggestion) continue;
    if (m.type === "text" && m.containerId && m.text) {
      labels.set(m.containerId, m.text.replace(/\s+/g, " ").trim());
      continue;
    }
    const bind = m.bind;
    if (
      m.type !== "arrow" ||
      !bind?.start ||
      !bind.end ||
      bind.start.id === bind.end.id ||
      m.startBinding ||
      m.endBinding ||
      m.angle ||
      e.elbowed ||
      m.points.length < 2
    )
      continue;
    const from = bind.start.id;
    const to = bind.end.id;
    if (e.endArrowhead || (e.endArrowhead === undefined && !e.startArrowhead))
      arrows.push({ id: e.id, from, to });
    if (e.startArrowhead) arrows.push({ id: e.id, from: to, to: from });
  }
  return arrows.map(({ id, from, to }) => ({ from, to, label: labels.get(id) || undefined }));
}

// A slightly higher neighbour still belongs on the same line. Close a row
// before the midpoint of its shortest overlap, so a tall page can't swallow
// the next row. Ties keep layout order, independent of which widget is on top.
export function inCanvasOrder<T extends Placement>(placements: readonly T[]): T[] {
  const sorted = placements.toSorted((a, b) => a.bounds.y - b.bounds.y);
  const order: T[] = [];
  for (let i = 0; i < sorted.length;) {
    const first = sorted[i]!;
    let bottom = first.bounds.y + first.bounds.height / 2;
    let end = i + 1;
    while (end < sorted.length && sorted[end]!.bounds.y < bottom) {
      const b = sorted[end++]!.bounds;
      bottom = Math.min(bottom, b.y + b.height / 2);
    }
    const row = sorted.slice(i, end).sort((a, b) => a.bounds.x - b.bounds.x);
    for (const item of row) order.push(item);
    i = end;
  }
  return order;
}

export function readingOrder(placements: readonly Placement[]) {
  return inCanvasOrder(placements.filter(isPlayable)).map(({ id, reference }) => ({
    id,
    reference,
  }));
}

// Keep the reading order for one play, but use live bounds, titles and arrows.
// Relinking reuses an id. Never silently take a viewer to its new source.
export function playRoute(
  order: Readonly<ReturnType<typeof readingOrder>>,
  placements: readonly Placement[],
  edges: readonly PlayEdge[],
) {
  const live = new Map(placements.map((p) => [p.id, p]));
  const stops: Placement[] = [];
  const index = new Map<string, number>();
  for (const { id, reference } of order) {
    const p = live.get(id);
    if (!p || p.reference !== reference || !isPlayable(p)) continue;
    index.set(id, stops.length);
    stops.push(p);
  }
  const incoming = new Set<string>();
  const exits = new Map<string, Map<string, PlayEdge>>();
  for (const edge of edges) {
    const { from, to } = edge;
    if (from === to || !index.has(from) || !index.has(to)) continue;
    incoming.add(to);
    let choices = exits.get(from);
    if (!choices) exits.set(from, (choices = new Map()));
    if (!choices.get(to)?.label) choices.set(to, edge);
  }
  const spatial = !exits.size;
  const start =
    stops.find((p) => exits.has(p.id) && !incoming.has(p.id)) ??
    stops.find((p) => (exits.get(p.id)?.size ?? 0) > 1) ??
    stops.find((p) => exits.has(p.id)) ??
    stops[0];
  const paths = new Map<string, PlayEdge[]>();
  for (const [i, p] of stops.entries()) {
    const next = stops[i + 1];
    if (spatial && next) paths.set(p.id, [{ from: p.id, to: next.id }]);
    const choices = exits.get(p.id);
    if (choices)
      paths.set(
        p.id,
        [...choices.values()].sort((a, b) => index.get(a.to)! - index.get(b.to)!),
      );
  }
  return { stops, start, spatial, paths, index };
}

export type PlayRoute = ReturnType<typeof playRoute>;
