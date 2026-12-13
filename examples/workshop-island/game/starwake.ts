import { digest } from "./crates.ts";
import { STEP, type Facing } from "./game.ts";

export const SIDE = 6;
export const WINDS = Object.keys(STEP) as Facing[];
export const col = (cell: number) => cell % SIDE;
export const row = (cell: number) => Math.floor(cell / SIDE);

export interface Sea {
  readonly reefs: readonly number[];
  readonly stars: readonly number[];
  readonly start: number;
  readonly dock: number;
  readonly heavy: boolean;
}

export type Boat = { at: number; caught: number };
export const home = (sea: Sea, boat: Boat) =>
  boat.at === sea.dock && boat.caught === (1 << sea.stars.length) - 1;

export function sail(sea: Sea, boat: Boat, wind: Facing): Boat {
  const { x, y } = STEP[wind];
  let { at, caught } = boat;
  while (true) {
    const next = at + x + SIDE * y;
    if (next < 0 || next >= SIDE * SIDE || col(next) !== col(at) + x || sea.reefs.includes(next))
      break;
    at = next;
    const star = sea.stars.indexOf(at);
    if (star >= 0 && !(caught & (1 << star))) {
      caught |= 1 << star;
      if (sea.heavy) break;
    }
  }
  return { at, caught };
}

// At most 36 positions times 16 possible sets of stars. The first arrival gives both par and a hint.
export function course(sea: Sea, from: Boat) {
  const queue = [{ boat: from, turns: 0, first: null as Facing | null }];
  const seen = new Set<number>();
  for (const { boat, turns, first } of queue) {
    if (home(sea, boat)) return { turns, first };
    const key = boat.at + SIDE * SIDE * boat.caught;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const wind of WINDS) {
      const next = sail(sea, boat, wind);
      if (next.at !== boat.at) queue.push({ boat: next, turns: turns + 1, first: first ?? wind });
    }
  }
  return null;
}

export function chart(word: string, heavy: boolean, tide: string, passage: number) {
  let seed = parseInt(digest(JSON.stringify([word, tide, passage])), 16);
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  const flip = random(4);
  const orient = (cell: number) =>
    (flip & 1 ? SIDE - 1 - col(cell) : col(cell)) +
    SIDE * (flip & 2 ? SIDE - 1 - row(cell) : row(cell));
  const make = (reefs: number[], stars: number[]) => ({
    start: orient(30),
    dock: orient(5),
    reefs: reefs.map(orient),
    stars: stars.map(orient),
    heavy,
  });
  const practice = make([7, 10, 13, 20, 22, 25, 34], [31 + random(2), 9 + 6 * random(4)]);
  const par = (sea: Sea) => course(sea, { at: sea.start, caught: 0 })!.turns;
  if (passage === 1) return { sea: practice, par: par(practice) };
  const count = Math.min(4, 2 + Math.floor(passage / 3));
  const target = Math.min(12, 3 + passage);
  let best = { sea: practice, par: 0 };
  for (let attempt = 0; attempt < 36; attempt++) {
    const cells = Array.from({ length: 36 }, (_, i) => i).filter((i) => i !== 30 && i !== 5);
    const take = () => cells.splice(random(cells.length), 1)[0]!;
    const sea = make(Array.from({ length: 7 }, take), Array.from({ length: count }, take));
    const path = course(sea, { at: sea.start, caught: 0 });
    if (path && path.turns > best.par && path.turns <= target + 2) best = { sea, par: path.turns };
    if (best.par >= target) break;
  }
  return best.par ? best : { sea: practice, par: par(practice) };
}
