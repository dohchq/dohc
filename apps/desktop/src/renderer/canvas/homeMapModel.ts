import type { Bounds, Camera } from "./types";
import { enclosingBounds, viewport, world } from "./stageGeometry.ts";

export type MapWidget = {
  canvas: string;
  card: string;
  // Jump with the placement's token. A merge can leave two different tokens
  // for the same source in Main, so traces use the resolved identity.
  reference: string;
  sourceId?: string;
  bounds: Bounds;
  z: number;
  title: string;
  detail?: string;
  kind:
    | "file"
    | "app"
    | "room"
    | "browser"
    | "record"
    | "comparison"
    | "unknown"
    | "table"
    | "board"
    | "calendar";
};

// Only resolved Library items can connect two canvases. In particular, "room"
// and "browser" are placement types, never identities.
type Trace = { sourceId: string; widget: MapWidget; canvases: Map<string, MapWidget> };

export function acrossCanvases(widgets: Iterable<MapWidget>, current?: string) {
  const bySource = new Map<string, Trace>();
  for (const widget of widgets) {
    const { sourceId, canvas } = widget;
    if (!sourceId) continue;
    let trace = bySource.get(sourceId);
    if (!trace) {
      trace = { sourceId, widget, canvases: new Map() };
      bySource.set(sourceId, trace);
    }
    // Cards arrive back to front. Prefer the visible placement as a waypoint.
    trace.canvases.set(canvas, widget);
  }
  const rank = ({ widget, canvases }: Trace) =>
    (current && canvases.has(current) ? 2 : 0) +
    Number(["table", "board", "calendar"].includes(widget.kind));
  return [...bySource.values()]
    .filter(({ canvases }) => canvases.size > 1)
    .sort((a, b) => rank(b) - rank(a) || b.canvases.size - a.canvases.size);
}

type Crossing = { from: MapWidget; to: MapWidget; distance: number };
export type Stop = { canvas: string; enter?: MapWidget; leave?: MapWidget; index: number };

// Walk the bipartite graph of canvases and sources. Expand each source once:
// a List on a thousand canvases needs a thousand visits, not a million pairs.
export function routesFrom(current: string | undefined, traces: readonly Trace[]) {
  const reached = new Map<string, Crossing>();
  if (!current) return reached;
  const incident = new Map<string, Trace[]>();
  for (const trace of traces) {
    for (const id of trace.canvases.keys()) {
      const edges = incident.get(id) ?? [];
      edges.push(trace);
      incident.set(id, edges);
    }
  }
  const queue = [current];
  const expanded = new Set<Trace>();
  for (const id of queue) {
    const distance = (reached.get(id)?.distance ?? 0) + 1;
    for (const trace of incident.get(id) ?? []) {
      if (expanded.has(trace)) continue;
      expanded.add(trace);
      const from = trace.canvases.get(id)!;
      for (const [next, to] of trace.canvases) {
        if (next === current || reached.has(next)) continue;
        reached.set(next, { from, to, distance });
        queue.push(next);
      }
    }
  }
  return reached;
}

export function routeTo(reached: ReadonlyMap<string, Crossing>, destination?: string) {
  if (!destination || !reached.has(destination)) return;
  const steps: Stop[] = [];
  let leave: MapWidget | undefined;
  let canvas = destination;
  for (;;) {
    const via = reached.get(canvas);
    steps.push({ canvas, enter: via?.to, leave, index: via?.distance ?? 0 });
    if (!via) return steps.reverse();
    leave = via.from;
    canvas = leave.canvas;
  }
}

// Keep one scale for both axes. Text is never scaled with the drawing.
// The farthest outlier still participates in the fit. Paint tiny and overflow
// marks in one path, keeping the named target reachable even on a crowded map.
export function projectWidgets(
  widgets: readonly MapWidget[],
  width: number,
  height: number,
  target?: MapWidget,
  screen?: { camera: Camera; width: number; height: number },
  onward?: MapWidget,
) {
  const buttons: { widget: MapWidget; rect: Bounds }[] = [];
  let marks = "";
  let view: Bounds | undefined;
  if (!widgets.length || width <= 0 || height <= 0) return { buttons, marks, view };
  const frame = enclosingBounds(widgets.map((widget) => widget.bounds));
  const scale = Math.min(width / frame.width, height / frame.height);
  const left = (width - frame.width * scale) / 2;
  const top = (height - frame.height * scale) / 2;
  if (screen) {
    const area = viewport(screen);
    const center = world(screen.camera, area.center);
    const w = area.width / screen.camera.zoom;
    const h = area.height / screen.camera.zoom;
    const x = center.x - w / 2 - frame.x;
    const y = center.y - h / 2 - frame.y;
    // The viewfinder matters only when some of the layout is off screen.
    if (x > 0 || y > 0 || x + w < frame.width || y + h < frame.height)
      view = { x: left + x * scale, y: top + y * scale, width: w * scale, height: h * scale };
  }
  // Input is back to front. Reserve a hit area for the target, even if buried.
  for (let i = widgets.length - 1; i >= 0; i--) {
    const widget = widgets[i]!;
    const b = widget.bounds;
    const x = left + (b.x - frame.x) * scale;
    const y = top + (b.y - frame.y) * scale;
    const w = b.width * scale;
    const h = b.height * scale;
    // Ten columns of default notes in a 320 px field are about 30 × 22 px.
    // Give each a full 24 px target instead of reducing the whole row to dots.
    if (widget === target || widget === onward || (buttons.length < 48 && w >= 20 && h >= 20)) {
      const bw = Math.min(width, Math.max(24, w));
      const bh = Math.min(height, Math.max(24, h));
      buttons.push({
        widget,
        rect: {
          x: Math.max(0, Math.min(width - bw, x + (w - bw) / 2)),
          y: Math.max(0, Math.min(height - bh, y + (h - bh) / 2)),
          width: bw,
          height: bh,
        },
      });
    } else {
      const dx = Math.max(2, Math.round(w));
      const dy = Math.max(2, Math.round(h));
      const mx = Math.round(Math.min(width - dx, x));
      const my = Math.round(Math.min(height - dy, y));
      marks += `M${mx} ${my}h${dx}v${dy}h-${dx}Z`;
    }
  }
  return { buttons: buttons.reverse(), marks, view };
}
