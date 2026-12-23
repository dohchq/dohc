import type { DrawingElementSummary } from "@dohc/workspace-contracts/drawing";
import type { ElementSnapshot } from "./index";
import { summarizeDrawing } from "./summary";

type Point = { x: number; y: number };
type Bounds = Point & { width: number; height: number };
type Placement = { id: string; bounds: Bounds };
type Binding = NonNullable<DrawingElementSummary["canvas"]>;
type Anchor = NonNullable<Binding["start"]>;

export function penLine(points: readonly Point[]) {
  const { x, y } = points[0]!;
  return {
    type: "line" as const,
    x,
    y,
    points: points.map((p): [number, number] => [p.x - x, p.y - y]),
  };
}

export function inkBounds(boxes: Bounds[]): Bounds | undefined {
  if (!boxes.length) return;
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const b of boxes) {
    x = Math.min(x, b.x);
    y = Math.min(y, b.y);
    right = Math.max(right, b.x + b.width);
    bottom = Math.max(bottom, b.y + b.height);
  }
  return { x, y, width: right - x, height: bottom - y };
}

function arrowBend(a: Point, b: Point) {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const bow = Math.min(0.22, 62 / Math.max(1, Math.hypot(dx, dy)));
  return { x: (a.x + b.x) / 2 + dy * bow, y: (a.y + b.y) / 2 - dx * bow };
}
function arrowTips(a: Point, b: Point) {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const k = Math.min(0.35, 19 / Math.hypot(dx, dy)),
    u = dx * k,
    v = dy * k;
  return [-1, 1].map((side) => ({
    control: { x: b.x - 0.5 * u - side * 0.18 * v, y: b.y - 0.5 * v + side * 0.18 * u },
    end: { x: b.x - u - side * 0.51 * v, y: b.y - v + side * 0.51 * u },
  }));
}

// A quadratic's control point is usually outside the visible curve. Include
// extrema inside the segment, including those of the two open arrow tips.
function strokeBounds(type: string, points: Point[]): Bounds {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  function include({ x, y }: Point) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  function curve(a: Point, c: Point, b: Point) {
    include(b);
    for (const axis of ["x", "y"] as const) {
      const t = (a[axis] - c[axis]) / (a[axis] - 2 * c[axis] + b[axis]);
      if (t > 0 && t < 1) {
        const at = (key: "x" | "y") =>
          (1 - t) ** 2 * a[key] + 2 * (1 - t) * t * c[key] + t ** 2 * b[key];
        include({ x: at("x"), y: at("y") });
      }
    }
  }
  points.forEach(include);
  if (type === "arrow" && points.length >= 2) {
    const first = points[0]!,
      last = points.at(-1)!;
    const bend = points.length === 2 ? arrowBend(first, last) : undefined;
    if (bend) curve(first, bend, last);
    for (const { control, end } of arrowTips(bend ?? points.at(-2)!, last))
      curve(last, control, end);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function inkPathData(type: string, b: Bounds, points: Point[]) {
  const { x, y, width: w, height: h } = b;
  const r = x + w,
    d = y + h,
    c = x + w / 2,
    m = y + h / 2;
  if (type === "ellipse")
    return `M${x} ${m} a${w / 2} ${h / 2} 0 1 0 ${w} 0 a${w / 2} ${h / 2} 0 1 0 ${-w} 0`;
  if (type === "diamond") return `M${x} ${m} L${c} ${y} L${r} ${m} L${c} ${d} Z`;
  if (type === "rectangle") {
    const a = Math.min(18, w / 4, h / 4);
    return `M${x + a} ${y} Q${c} ${y - a * 0.09} ${r - a} ${y} Q${r} ${y} ${r} ${y + a} L${r} ${d - a} Q${r} ${d} ${r - a} ${d} Q${c} ${d + a * 0.09} ${x + a} ${d} Q${x} ${d} ${x} ${d - a} L${x} ${y + a} Q${x} ${y} ${x + a} ${y}Z`;
  }
  if (points.length < 2) return "";
  const first = points[0]!,
    last = points.at(-1)!;
  let result = `M${first.x} ${first.y}`;
  const bend = type === "arrow" && points.length === 2 ? arrowBend(first, last) : undefined;
  if (bend) result += ` Q${bend.x} ${bend.y} ${last.x} ${last.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i]!,
      next = points[i + 1]!;
    result += ` Q${a.x} ${a.y} ${(a.x + next.x) / 2} ${(a.y + next.y) / 2}`;
  }
  if (!bend) result += ` L${last.x} ${last.y}`;
  if (type === "arrow") {
    for (const { control, end } of arrowTips(bend ?? points.at(-2)!, last))
      result += `M${last.x} ${last.y} Q${control.x} ${control.y} ${end.x} ${end.y}`;
  }
  return result;
}

export function anchorPoint(a: Anchor | undefined, cards: readonly Placement[]) {
  const b = a && cards.find((p) => p.id === a.id)?.bounds;
  if (a && b) return { x: b.x + a.u * b.width, y: b.y + a.v * b.height };
}
const INK_TYPES = new Set(["line", "arrow", "freedraw", "text", "rectangle", "ellipse", "diamond"]);
export type Mark = Omit<DrawingElementSummary, "points" | "text"> & {
  localBox: Bounds;
  box: Bounds;
  points: Point[];
  bind: Binding | undefined;
  text: string | undefined;
  originalText: string | undefined;
  proposal: string | false;
  detached: boolean;
};
type InkBase = {
  e: DrawingElementSummary;
  bind: Binding | undefined;
  text: string | undefined;
  // Canvas coordinates before the bound ends follow their widgets.
  points: Point[];
};
type InkShape = { points: Point[]; localBox: Bounds };
// What one element snapshot drew last time, with the inputs it was drawn from.
// The fold keeps unchanged snapshots, so a stroke or an agent edit rebuilds only
// the marks it touched and every other Shape keeps its props.
type InkEntry = {
  folder: string;
  base: InkBase | undefined;
  start?: Point;
  end?: Point;
  shape?: InkShape;
  parent?: Bounds;
  parentArrow?: boolean;
  mark?: Mark;
};
const inkCache = new WeakMap<ElementSnapshot, InkEntry>();

function inkBase(raw: ElementSnapshot, folder: string): InkBase | undefined {
  const e = summarizeDrawing([raw], true)[0];
  if (!e || !INK_TYPES.has(e.type)) return;
  const meta = e.canvas;
  return {
    e,
    bind: meta?.folder === folder ? meta : undefined,
    text: typeof raw.text === "string" ? raw.text : e.text,
    points:
      e.points
        ?.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
        .map(([x, y]) => ({ x: e.x + x!, y: e.y + y! })) ?? [],
  };
}
function inkShape({ e, points }: InkBase, start?: Point, end?: Point): InkShape {
  if (!points.length)
    return { points, localBox: { x: e.x, y: e.y, width: e.width, height: e.height } };
  points = [...points];
  if (start) points[0] = start;
  if (end) points[points.length - 1] = end;
  return { points, localBox: strokeBounds(e.type, points) };
}
// The box around `box` once it has turned about its middle.
export function turnedBounds(box: Bounds, angle: number | undefined): Bounds {
  if (!angle) return box;
  const { x, y, width: w, height: h } = box;
  const cos = Math.abs(Math.cos(angle)),
    sin = Math.abs(Math.sin(angle));
  const width = w * cos + h * sin,
    height = w * sin + h * cos;
  return { x: x + (w - width) / 2, y: y + (h - height) / 2, width, height };
}
function finishMark(
  { e, bind, text }: InkBase,
  shape: InkShape,
  start: Point | undefined,
  end: Point | undefined,
  parent: Bounds | undefined,
  parentArrow: boolean,
): Mark {
  let localBox = shape.localBox;
  if (parent)
    localBox = {
      ...localBox,
      x: parent.x + (parent.width - e.width) / 2,
      y: parent.y + (parent.height - e.height) / 2 - (parentArrow ? 20 : 0),
    };
  // Paint in local coordinates. Select, fit and crop in canvas coordinates.
  const box = turnedBounds(localBox, e.angle);
  return {
    ...e,
    localBox,
    box,
    points: shape.points,
    bind,
    text,
    originalText: e.text,
    proposal: bind?.suggestion ?? false,
    detached: !!((bind?.start && !start) || (bind?.end && !end)),
  };
}
const samePoint = (a?: Point, b?: Point) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y);
const sameBox = (a?: Bounds, b?: Bounds) =>
  a === b ||
  (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);

// Returns the same Mark object for an element whose snapshot, folder, bound
// widget frames and container frame are unchanged.
export function inkScene(
  elements: readonly ElementSnapshot[],
  cards: readonly Placement[],
  folder: string,
): Mark[] {
  const drawn: { entry: InkEntry; base: InkBase; shape: InkShape }[] = [];
  for (const raw of elements) {
    let entry = inkCache.get(raw);
    if (!entry || entry.folder !== folder) {
      entry = { folder, base: inkBase(raw, folder) };
      inkCache.set(raw, entry);
    }
    const base = entry.base;
    if (!base) continue;
    const start = anchorPoint(base.bind?.start, cards),
      end = anchorPoint(base.bind?.end, cards);
    if (!entry.shape || !samePoint(entry.start, start) || !samePoint(entry.end, end)) {
      entry.shape = inkShape(base, start, end);
      entry.start = start;
      entry.end = end;
      entry.mark = undefined;
    }
    drawn.push({ entry, base, shape: entry.shape });
  }
  const parents = new Map(drawn.map((d) => [d.base.e.id, d]));
  // A label follows its container's frame as already laid out in this pass.
  const frames = new Map<string, Bounds>();
  for (const d of drawn) frames.set(d.base.e.id, d.shape.localBox);
  return drawn.map(({ entry, base, shape }) => {
    const { e } = base;
    const container = e.containerId ? parents.get(e.containerId) : undefined;
    const parent = container && e.type === "text" ? frames.get(container.base.e.id) : undefined;
    const parentArrow = !!parent && container!.base.e.type === "arrow";
    let mark = entry.mark;
    if (!mark || !sameBox(entry.parent, parent) || entry.parentArrow !== parentArrow) {
      mark = finishMark(base, shape, entry.start, entry.end, parent, parentArrow);
      entry.mark = mark;
      entry.parent = parent;
      entry.parentArrow = parentArrow;
    }
    frames.set(e.id, mark.localBox);
    return mark;
  });
}
