import type { Facing } from "./art.ts";
import { SPOT_TILES, TILE, type Tile } from "./map.ts";
import { applyWrite, type Thing, type Write } from "./types.ts";
import { isFloor, isShore, isSpot, isWater, type SHORES } from "./world.ts";

// The scene shows the ledger, a step behind it: each write plays as one short motion, in order, so a whole chain
// reads as one movement. Lines nobody is moving glide to their place when their spot fills or empties.

export interface Point {
  x: number;
  y: number;
}

export type Motion =
  | "hop" // into or out of the visitor's hands
  | "toss" // put down, or into water
  | "drift" // a current carries it
  | "sink"
  | "rise"
  | "fall" // off the nest or the ledge into the bay
  | "carried" // the gull
  | "blown" // wind or draught
  | "morph" // a rewrite
  | "burn" // a rewrite to ash
  | "break" // a rewrite to sticks
  | "slide"; // a change made somewhere else

export interface Step {
  readonly write: Write;
  readonly motion: Motion;
  readonly start: number;
  readonly end: number;
  readonly from: Point;
  readonly to: Point;
  readonly fromWord: string;
}

export interface Shown {
  readonly line: number;
  readonly word: string;
  readonly where: string;
  readonly x: number;
  readonly y: number;
  // Height above the ground, in pixels, for arcs and hops.
  readonly z: number;
  readonly under: boolean;
  readonly alpha: number;
  readonly step?: Step;
}

const DURATION: Readonly<Record<Motion, number>> = {
  hop: 160,
  toss: 280,
  drift: 760,
  sink: 420,
  rise: 420,
  fall: 460,
  carried: 900,
  blown: 700,
  morph: 620,
  burn: 520,
  break: 420,
  slide: 420,
};

export function motionOf(write: Write, before: Thing | undefined): Motion {
  if (write.kind === "rewrite")
    return write.word === "ash" ? "burn" : write.word === "sticks" ? "break" : "morph";
  const from = before?.where ?? write.from;
  const to = write.to;
  if (write.law === "gull" || (to === "ledge" && isWater(from))) return "carried";
  if (from === "pack" || to === "pack") return "hop";
  if (isFloor(to)) return "sink";
  if (isFloor(from)) return "rise";
  if ((from === "nest" || from === "ledge") && to === "bay") return "fall";
  if (write.law === "draught" || (from === "ledge" && to === "beach")) return "blown";
  if (isWater(from)) return "drift";
  if (write.law === "visitor") return "toss";
  return "slide";
}

export class Scene {
  // What the scene has finished showing, and the writes still to show.
  private shownLedger: Thing[];
  private readonly steps: Write[] = [];
  private active: Step | null = null;
  private readonly positions = new Map<number, Point>();
  hand: Point = { x: 0, y: 0 };
  // Played once per step as it starts, for sound and effects.
  onStep: (step: Step) => void = () => {};

  constructor(things: Thing[]) {
    this.shownLedger = things;
    for (const [line, point] of layout(things, this.hand)) this.positions.set(line, point);
  }

  get things(): readonly Thing[] {
    return this.shownLedger;
  }

  get settled(): boolean {
    return !this.active && !this.steps.length;
  }

  // The ledger as it will look once every queued step has played.
  get target(): Thing[] {
    return this.steps.reduce(
      applyWrite,
      this.active ? applyWrite(this.shownLedger, this.active.write) : this.shownLedger,
    );
  }

  play(writes: readonly Write[]): void {
    this.steps.push(...writes);
  }

  // A read that differs from where the scene is heading: show the difference as plain changes, then follow it.
  reconcile(things: readonly Thing[]): void {
    const target = this.target;
    const known = new Map(target.map((thing) => [thing.line, thing]));
    const writes: Write[] = [];
    // One read can hold a rewrite and its Undo, or several rewrites. The words show at most one, so the versions,
    // which par counts and Empty checks, follow the read.
    const drift = new Map<number, number>();
    for (const thing of things) {
      const was = known.get(thing.line);
      if (!was) continue;
      const off = thing.version - was.version - (was.word === thing.word ? 0 : 1);
      if (off) drift.set(thing.line, off);
      if (was.word !== thing.word)
        writes.push({
          kind: "rewrite",
          line: thing.line,
          version: was.version,
          word: thing.word,
          law: "visitor",
        });
      if (was.where !== thing.where)
        writes.push({
          kind: "move",
          line: thing.line,
          version: was.version,
          from: was.where,
          to: thing.where,
          law: "visitor",
        });
    }
    this.play(writes);
    // New lines appear at once (the wash-up effect is the renderer's); lines that vanished leave.
    const lines = new Set(things.map((thing) => thing.line));
    const added = things.filter((thing) => !known.has(thing.line));
    this.shownLedger = [
      ...this.shownLedger
        .filter((thing) => lines.has(thing.line))
        .map((thing) => {
          const off = drift.get(thing.line);
          return off ? { ...thing, version: thing.version + off } : thing;
        }),
      ...added,
    ];
    for (const thing of added)
      this.positions.set(thing.line, spotPoint(thing.where, 0, 1, this.hand));
  }

  update(now: number, dt: number): Shown[] {
    if (this.active && now >= this.active.end) {
      this.shownLedger = applyWrite(this.shownLedger, this.active.write);
      this.active = null;
    }
    while (!this.active && this.steps.length) {
      const write = this.steps.shift()!;
      const before = this.shownLedger.find((thing) => thing.line === write.line);
      // The visitor's region and the sky have no place on the map, so their changes apply without a motion.
      if (!before || !isSpot(before.where) || (write.kind === "move" && !isSpot(write.to))) {
        // A line back from a kept crate lands where it's written, not where it was last seen.
        if (before && !isSpot(before.where)) this.positions.delete(write.line);
        this.shownLedger = applyWrite(this.shownLedger, write);
        continue;
      }
      const motion = motionOf(write, before);
      const after = applyWrite(this.shownLedger, write);
      const targets = layout(after, this.hand);
      this.active = {
        write,
        motion,
        start: now,
        end: now + DURATION[motion],
        from: this.positions.get(write.line) ?? targets.get(write.line)!,
        to: targets.get(write.line)!,
        fromWord: before.word,
      };
      this.onStep(this.active);
    }

    const targets = layout(this.shownLedger, this.hand);
    const ease = 1 - Math.exp(-dt / 70);
    const shown: Shown[] = [];
    for (const thing of this.shownLedger) {
      if (!isSpot(thing.where)) continue;
      const target = targets.get(thing.line)!;
      const step = this.active?.write.line === thing.line ? this.active : undefined;
      if (step) {
        shown.push(stepPose(thing, step, now, this.hand));
        this.positions.set(thing.line, { x: shown.at(-1)!.x, y: shown.at(-1)!.y });
        continue;
      }
      const point = this.positions.get(thing.line) ?? target;
      const next =
        thing.where === "pack"
          ? target
          : { x: point.x + (target.x - point.x) * ease, y: point.y + (target.y - point.y) * ease };
      this.positions.set(thing.line, next);
      shown.push({
        line: thing.line,
        word: thing.word,
        where: thing.where,
        x: next.x,
        y: next.y,
        z: thing.where === "pack" ? 14 : 0,
        under: isFloor(thing.where),
        alpha: 1,
      });
    }
    return shown;
  }
}

function stepPose(thing: Thing, step: Step, now: number, hand: Point): Shown {
  const t = Math.min(1, Math.max(0, (now - step.start) / (step.end - step.start)));
  const to = step.write.kind === "move" && step.write.to === "pack" ? hand : step.to;
  const e = t * t * (3 - 2 * t);
  let x = step.from.x + (to.x - step.from.x) * e;
  let y = step.from.y + (to.y - step.from.y) * e;
  let z = 0;
  let alpha = 1;
  let under = false;
  const where = step.write.kind === "move" ? step.write.to : thing.where;
  let word = thing.word;
  switch (step.motion) {
    case "hop":
      z =
        14 * (step.write.kind === "move" && step.write.to === "pack" ? e : 1 - e) +
        8 * Math.sin(Math.PI * t);
      break;
    case "toss":
    case "fall":
      z = 18 * Math.sin(Math.PI * t);
      break;
    case "carried":
      z = 26 * Math.sin(Math.PI * t) + 6;
      break;
    case "blown":
      z = 12 * Math.sin(Math.PI * t);
      x += Math.sin(t * Math.PI * 3) * 4;
      break;
    case "drift":
      y += Math.sin(t * Math.PI * 4) * 1.5;
      break;
    case "sink":
      alpha = 1 - 0.5 * t;
      under = t > 0.5;
      break;
    case "rise":
      alpha = 0.5 + 0.5 * t;
      under = t < 0.5;
      break;
    case "morph":
    case "burn":
    case "break":
      // The old Word's sprite until halfway, then the new one; the renderer swirls letters across the change.
      word = t < 0.5 ? step.fromWord : (step.write as { word: string }).word;
      x = step.from.x;
      y = step.from.y;
      break;
    case "slide":
      break;
  }
  return { line: thing.line, word, where, x, y, z, under, alpha, step };
}

// Where each line sits: at its spot's tile, fanned out when a spot holds several things.
export function layout(things: readonly Thing[], hand: Point): Map<number, Point> {
  const bySpot = new Map<string, Thing[]>();
  for (const thing of [...things].sort((a, b) => a.line - b.line)) {
    if (!isSpot(thing.where)) continue;
    const list = bySpot.get(thing.where) ?? [];
    list.push(thing);
    bySpot.set(thing.where, list);
  }
  const points = new Map<number, Point>();
  for (const [where, list] of bySpot)
    list.forEach((thing, index) =>
      points.set(thing.line, spotPoint(where, index, list.length, hand)),
    );
  return points;
}

// Which way each shore's sand runs, and which side the land is on.
const SHORE_LAYOUT: Readonly<Record<(typeof SHORES)[number], { along: Point; inland: Point }>> = {
  beach: { along: { x: 0, y: 1 }, inland: { x: 1, y: 0 } },
  cove: { along: { x: 1, y: 0 }, inland: { x: 0, y: 1 } },
  "north-shore": { along: { x: 1, y: 0 }, inland: { x: 0, y: 1 } },
  "islet-shore": { along: { x: 1, y: 0 }, inland: { x: 0, y: -1 } },
};

function spotPoint(where: string, index: number, count: number, hand: Point): Point {
  if (where === "pack") return hand;
  const tile = SPOT_TILES[where as keyof typeof SPOT_TILES];
  const cx = tile.x * TILE + TILE / 2;
  const cy = tile.y * TILE + TILE / 2;
  if (count <= 1) return { x: cx, y: cy };
  const shore = isShore(where) ? SHORE_LAYOUT[where as (typeof SHORES)[number]] : null;
  if (shore) {
    // Shores are long strips of sand: lay things out along them, a second row on the land side.
    const perRow = 5;
    const row = Math.floor(index / perRow);
    const inRow = Math.min(perRow, count - row * perRow);
    const along = (index % perRow) - (inRow - 1) / 2;
    return {
      x: cx + along * 15 * shore.along.x + row * 9 * shore.inland.x,
      y: cy + along * 15 * shore.along.y + row * 9 * shore.inland.y - 2,
    };
  }
  // Wide enough apart that a click or E lands on the thing under it, not its neighbour.
  const angle = (index / count) * Math.PI * 2 - Math.PI / 2;
  const radius = count === 2 ? 7 : 9;
  return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius * 0.7 };
}

// The keeper walks its path a tile at a time and glides between tiles, facing the way it goes. Its x and y are the tile
// it's walking to; it shows between that and the last one until the step ends.
export const KEEPER_STEP = 170;

export interface Walker {
  x: number;
  y: number;
  from: Point;
  path: Tile[];
  next: number;
  facing: Facing;
}

export function walk(k: Walker, now: number): void {
  if (!k.path.length || now < k.next) return;
  const tile = k.path.shift()!;
  const x = tile.x * TILE + 8;
  const y = tile.y * TILE + 8;
  if (x !== k.x || y !== k.y)
    k.facing = x !== k.x ? (x > k.x ? "right" : "left") : y > k.y ? "down" : "up";
  k.from = { x: k.x, y: k.y };
  // Back to back, a step starts as the last one ends, so the glide doesn't stutter on a late frame.
  k.next = (now - k.next < KEEPER_STEP ? k.next : now) + KEEPER_STEP;
  k.x = x;
  k.y = y;
}

export function walkerAt(k: Walker, now: number): Point {
  const left = (k.next - now) / KEEPER_STEP;
  if (left <= 0) return { x: k.x, y: k.y };
  const t = Math.min(1, left);
  return { x: k.x + (k.from.x - k.x) * t, y: k.y + (k.from.y - k.y) * t };
}
