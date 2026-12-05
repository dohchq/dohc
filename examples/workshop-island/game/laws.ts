import { seaReaction } from "./bottles.ts";
import { Island } from "./progress.ts";
import { applyWrite, type Law, type PlayerState, type Thing, type Write } from "./types.ts";
import {
  CURRENT_TO,
  FLOOR_OF,
  LINES,
  WATER_ABOVE,
  canBurnAt,
  has,
  isFloor,
  isSpot,
  isWater,
  kindOf,
  type Kind,
  type World,
} from "./world.ts";

// The island's laws, in priority order. Each reads one snapshot and returns the next single write, or null when the
// island is settled. Nothing here remembers anything, so a chain cut short by a reload or a refused write resumes
// from the next snapshot.
export function nextReaction(
  things: readonly Thing[],
  world: World,
  player: PlayerState,
): Write | null {
  const island = new Snapshot(things, world);
  for (const law of LAWS) {
    const write = law(island, player);
    if (write) return write;
  }
  return null;
}

// Runs the laws on a copy until it settles, for animating a whole chain at once. The app still commits one write at
// a time, each from a fresh read.
export function settle(
  things: readonly Thing[],
  world: World,
  player: PlayerState,
  limit = 4 * things.length + 8,
): { readonly writes: Write[]; readonly things: Thing[]; readonly settled: boolean } {
  let current = [...things];
  const writes: Write[] = [];
  for (let step = 0; step < limit; step++) {
    const write = nextReaction(current, world, player);
    if (!write) return { writes, things: current, settled: true };
    writes.push(write);
    current = applyWrite(current, write);
  }
  return { writes, things: current, settled: false };
}

class Snapshot {
  // Only things at a spot obey the laws. The visitor line holds a region and the sky line holds "sky".
  readonly placed: readonly Thing[];
  readonly things: readonly Thing[];
  readonly world: World;
  private readonly kinds = new Map<number, Kind>();

  constructor(things: readonly Thing[], world: World) {
    this.things = things;
    this.world = world;
    this.placed = [...things]
      .filter((thing) => isSpot(thing.where))
      .sort((a, b) => a.line - b.line);
  }

  kind(thing: Thing): Kind {
    let kind = this.kinds.get(thing.line);
    if (!kind) this.kinds.set(thing.line, (kind = kindOf(this.world, thing.word)));
    return kind;
  }

  is(thing: Thing, flag: Parameters<typeof has>[1]): boolean {
    return has(this.kind(thing), flag);
  }

  at(where: string): Thing[] {
    return this.placed.filter((thing) => thing.where === where);
  }

  // A fed gull doesn't hunt.
  get gullFed(): boolean {
    return this.at("ledge").some((thing) => this.is(thing, "tasty"));
  }

  get gateOpen(): boolean {
    return this.placed.some(
      (thing) =>
        thing.line === LINES.key && thing.where === "gate" && this.kind(thing).name === "key",
    );
  }
}

const move = (thing: Thing, to: string, law: Law): Write => ({
  kind: "move",
  line: thing.line,
  version: thing.version,
  from: thing.where,
  to,
  law,
});
const rewrite = (thing: Thing, word: string, law: Law): Write => ({
  kind: "rewrite",
  line: thing.line,
  version: thing.version,
  word,
  law,
});

type LawFn = (island: Snapshot, player: PlayerState) => Write | null;

const LAWS: readonly LawFn[] = [
  // 1. No nest, no perch.
  (island) => {
    const atNest = island.at("nest");
    if (!atNest.length || atNest.some((thing) => island.kind(thing).name === "nest")) return null;
    return move(atNest[0]!, "bay", "nest");
  },
  // 2. Fire burns the lowest-numbered thing that burns, on land and high places.
  (island) => {
    for (const thing of island.placed) {
      if (!canBurnAt(thing.where) || !island.is(thing, "burns")) continue;
      const fire = island
        .at(thing.where)
        .some((other) => other.line !== thing.line && island.is(other, "hot"));
      if (fire) return rewrite(thing, "ash", "fire");
    }
    return null;
  },
  // 3. Out: a brief hot thing with nothing it could burn goes out, anywhere but the hearth.
  (island) => {
    for (const thing of island.placed) {
      if (!island.is(thing, "brief") || !island.is(thing, "hot") || thing.where === "hearth")
        continue;
      const fuel =
        canBurnAt(thing.where) &&
        island
          .at(thing.where)
          .some((other) => other.line !== thing.line && island.is(other, "burns"));
      if (!fuel) return rewrite(thing, "ash", "out");
    }
    return null;
  },
  // 4. Doused.
  (island) => {
    const thing = island.placed.find(
      (candidate) =>
        (isWater(candidate.where) || isFloor(candidate.where)) && island.is(candidate, "hot"),
    );
    return thing ? rewrite(thing, "ash", "doused") : null;
  },
  // 5. The draught: an open gate lets the north wind blow brief things off the hearth.
  (island) => {
    if (!island.gateOpen) return null;
    const thing = island.at("hearth").find((candidate) => island.is(candidate, "brief"));
    return thing ? move(thing, "shelf", "draught") : null;
  },
  // 6. Water.
  (island) => {
    for (const thing of island.placed) {
      if (!isWater(thing.where)) continue;
      const heavy = island.is(thing, "heavy");
      if (thing.where === "stream") {
        if (!heavy) return move(thing, CURRENT_TO.stream, "water");
        continue;
      }
      const floats = island.is(thing, "floats");
      if (heavy && !floats) return move(thing, FLOOR_OF[thing.where], "water");
      if (heavy) continue;
      if (island.is(thing, "tasty")) return move(thing, "ledge", "water");
      if (island.is(thing, "shiny") && !island.gullFed) return move(thing, "ledge", "water");
      return move(thing, CURRENT_TO[thing.where], "water");
    }
    return null;
  },
  // 7. Rising: anything that wouldn't sink rises off the floor.
  (island) => {
    for (const thing of island.placed) {
      if (!isFloor(thing.where)) continue;
      if (island.is(thing, "heavy") && !island.is(thing, "floats")) continue;
      return move(thing, WATER_ABOVE[thing.where], "rising");
    }
    return null;
  },
  // 8. High places. The nest holds against the wind; the ledge doesn't.
  (island) => {
    for (const thing of island.placed) {
      if (thing.where === "ledge") {
        if (island.is(thing, "flies")) return move(thing, "beach", "high");
        if (island.is(thing, "heavy")) return move(thing, "bay", "high");
      }
      if (thing.where === "nest" && island.is(thing, "heavy")) {
        const nest = island.at("nest").find((candidate) => island.kind(candidate).name === "nest");
        if (nest) return rewrite(nest, "sticks", "high");
      }
    }
    return null;
  },
  // 9. The gull takes a shiny thing out of your hands on open water.
  (island, player) => {
    if (!player.onOpenWater || island.gullFed) return null;
    const held = island.at("pack")[0];
    return held && island.is(held, "shiny") ? move(held, "ledge", "gull") : null;
  },
  // 10. The sea reads its bottles: one whose message came true is emptied.
  (island) => seaReaction(new Island(island.things, island.world)),
];
