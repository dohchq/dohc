import { settle } from "./laws.ts";
import {
  CHART_TILE,
  GATE_TILE,
  HEIGHT,
  LANDINGS,
  SPOT_TILES,
  TILE,
  TOCK_TILE,
  WIDTH,
  findPath,
  insideWorkshop,
  platformSpotAt,
  regionAt,
  walkable,
  waterAt,
  type Tile,
} from "./map.ts";
import { EMPTY } from "./bottles.ts";
import { Island } from "./progress.ts";
import { Scene, type Point, type Shown, type Step } from "./scene.ts";
import { applyWrite, type PlayerState, type Thing, type Write } from "./types.ts";
import {
  LINES,
  OPEN_WATER,
  SHORE_OF,
  STRAIT,
  has,
  isFloor,
  isSpot,
  isWater,
  kindOf,
  type Kind,
  type Region,
  type Spot,
  type World,
} from "./world.ts";
import { Writer, type Backend } from "./writer.ts";

export type Facing = "up" | "down" | "left" | "right";
export const STEP: Readonly<Record<Facing, Tile>> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

// A load faces you toward your region's shore, where what you write washes up.
const FACING_SHORE: Readonly<Record<Region, Facing>> = { south: "left", yard: "up", islet: "down" };

const LAND_SPOTS = (Object.entries(SPOT_TILES) as [Spot, Tile][]).filter(
  ([spot]) =>
    !isFloor(spot) &&
    !OPEN_WATER.has(spot) &&
    spot !== "stream" &&
    spot !== "nest" &&
    spot !== "ledge",
);

export type GameEvent =
  | { readonly kind: "step"; readonly step: Step }
  | { readonly kind: "say"; readonly topic: string; readonly detail?: string }
  | { readonly kind: "sfx"; readonly name: string; readonly x?: number }
  | { readonly kind: "region"; readonly region: Region }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "rewrite-asked"; readonly line: number }
  | { readonly kind: "parcel"; readonly line: number; readonly word: string };

export interface Visitor {
  tile: Tile;
  from: Tile;
  moveStart: number;
  moveEnd: number;
  // Speed at each end of the step, as a share of walking pace: a walk eases out of rest and into a stop.
  ease: { from: number; to: number };
  facing: Facing;
  path: Tile[];
  // Something to do when the path ends: pick up or put down at a line or a tile.
  arrival: (() => void) | null;
  swimming: { from: Point; start: number; end: number } | null;
  crossing: {
    boat: number;
    from: Tile;
    to: Tile;
    start: number;
    end: number;
    region: Region;
  } | null;
  // The line whose warning the gull already gave; it holds until you leave the water's edge.
  warned: number | null;
  // When a press last walked into something, for a small bump toward it.
  bumped: number;
}

export class Game {
  readonly world: World;
  readonly scene: Scene;
  readonly writer: Writer;
  readonly visitor: Visitor;
  private readonly held = new Set<Facing>();
  private heldOrder: Facing[] = [];
  // Taps that land between frames, or while a step is under way, still count: up to two wait their turn.
  private taps: Facing[] = [];
  private thrown: { from: readonly Thing[]; key: string; where?: string } | null = null;
  hover: number | null = null;
  shown: Shown[] = [];
  now = 0;
  // When the gull last woke; it circles for a moment after.
  gullAlert = -Infinity;
  emit: (event: GameEvent) => void = () => {};

  constructor(things: Thing[], world: World, backend: Backend) {
    this.world = world;
    const region = new Island(things, world).region;
    const landing = LANDINGS[region];
    this.visitor = {
      tile: landing,
      from: landing,
      moveStart: 0,
      moveEnd: 0,
      ease: { from: 1, to: 1 },
      facing: FACING_SHORE[region],
      path: [],
      arrival: null,
      swimming: null,
      crossing: null,
      warned: null,
      bumped: -Infinity,
    };
    // A load puts you on your region's shore, so anything the reload left mid-chain plays out first.
    const start = settle(things, world, this.player);
    this.scene = new Scene(things);
    this.scene.play(start.writes);
    this.scene.onStep = (step) => this.emit({ kind: "step", step });
    this.writer = new Writer({
      things,
      world,
      backend,
      player: () => this.player,
      events: {
        committed: () => {},
        refused: (write, error) => {
          this.emit({ kind: "refused", message: messageOf(error) });
          void write;
        },
        idle: (latest) => this.follow(latest),
      },
    });
    this.writer.nudge();
  }

  get player(): PlayerState {
    const v = this.visitor;
    if (v.crossing) return { onOpenWater: true };
    const spot = platformSpotAt(v.tile.x, v.tile.y);
    return { onOpenWater: spot !== null && OPEN_WATER.has(spot) };
  }

  // The island as the scene shows it, read again only when the scene's things change.
  get island(): Island {
    const things = this.scene.things;
    if (this.islandOf?.things !== things)
      this.islandOf = { things, island: new Island(things, this.world) };
    return this.islandOf.island;
  }
  private islandOf: { readonly things: readonly Thing[]; readonly island: Island } | null = null;

  // Where the scene is heading: progress and the keeper read this once the scene has caught up.
  get settledIsland(): Island | null {
    return this.scene.settled && !this.writer.busy ? this.island : null;
  }

  kind(word: string): Kind {
    return kindOf(this.world, word);
  }

  // A read from the live query: a change in the table, or the island's own writes landing.
  read(things: Thing[]): void {
    if (this.writer.busy) return;
    // The island's own writes are already in the scene, so a thing somewhere else was moved from outside. A bottle
    // sinking as it's read is the island's doing; an empty one moved later isn't.
    const target = new Map(this.scene.target.map((thing) => [thing.line, thing]));
    const moved = things.some((thing) => {
      const was = target.get(thing.line);
      return (
        was !== undefined &&
        was.where !== thing.where &&
        isSpot(was.where) &&
        isSpot(thing.where) &&
        !(thing.word === EMPTY && was.word !== EMPTY)
      );
    });
    if (moved) this.emit({ kind: "say", topic: "moved" });
    this.follow(things);
    this.writer.observe(things);
  }

  private follow(things: Thing[]): void {
    this.scene.reconcile(things);
    const chain = settle(this.scene.target, this.world, this.player);
    this.scene.play(chain.writes);
  }

  // A visitor action: show it and its whole chain now, and queue the real write behind it.
  act(write: Write): void {
    const after = applyWrite(this.scene.target, write);
    const chain = settle(after, this.world, this.player);
    this.scene.play([write, ...chain.writes]);
    this.writer.act(write);
  }

  thing(line: number): Thing | undefined {
    return this.scene.target.find((thing) => thing.line === line);
  }

  heldThing(): Thing | undefined {
    return this.scene.target.find((thing) => thing.where === "pack");
  }

  // Input ------------------------------------------------------------------------------------------------------

  press(direction: Facing): void {
    if (!this.held.has(direction)) {
      this.heldOrder.push(direction);
      if (this.taps.length < 2) this.taps.push(direction);
    }
    this.held.add(direction);
    this.visitor.path = [];
    this.visitor.arrival = null;
  }

  release(direction: Facing): void {
    this.held.delete(direction);
    this.heldOrder = this.heldOrder.filter((d) => d !== direction);
    // Let go early in a step and it becomes the last one, slowing into the stop.
    const v = this.visitor;
    const early = this.now - v.moveStart < (v.moveEnd - v.moveStart) * 0.4;
    if (early && !this.heldOrder.length && !this.taps.length && !v.path.length) v.ease.to = SLOW;
  }

  releaseAll(): void {
    this.held.clear();
    this.heldOrder = [];
    this.taps = [];
  }

  facingTile(): Tile {
    const step = STEP[this.visitor.facing];
    return { x: this.visitor.tile.x + step.x, y: this.visitor.tile.y + step.y };
  }

  // E, or a click on a thing once you're next to it.
  interact(line: number | null = null): void {
    const v = this.visitor;
    if (v.crossing || v.swimming) return;
    const held = this.heldThing();
    if (!held) {
      if (line !== null && !this.inReach(line)) return this.emit({ kind: "say", topic: "far" });
      const face = this.facingTile();
      // Wren's chart, by the lighthouse, reads before anything lying near it.
      if (line === null && face.x === CHART_TILE.x && face.y === CHART_TILE.y)
        return this.emit({ kind: "say", topic: "chart" });
      if (line === null && face.x === TOCK_TILE.x && face.y === TOCK_TILE.y)
        return this.emit({ kind: "say", topic: "tock" });
      const target = line ?? this.reachableLine();
      // The keeper's board, by the hearth, lists the laws in plain words.
      if (target === null && face.x === SPOT_TILES.board.x && face.y === SPOT_TILES.board.y)
        return this.emit({ kind: "say", topic: "board" });
      return this.pickUp(target);
    }
    // A boat in reach takes you and whatever you carry; the gull may have a say on the way.
    const boat = this.boatInReach(line);
    if (boat) return this.gullWarns(held, this.island) ? undefined : this.board(boat);
    this.putDown();
  }

  // What you carry goes in the water at the tile, the one you face unless a click chose it, or on the nearest
  // place. A click on water or by a place does this even with a boat in reach; E, or a click on the boat, boards it.
  putDown(at: Tile = this.facingTile()): void {
    const v = this.visitor;
    const held = this.heldThing();
    if (!held || v.crossing || v.swimming) return;
    const water = waterAt(at.x, at.y);
    if (water) return this.putIn(held, water);
    const spot = this.dropSpot();
    if (!spot) return this.emit({ kind: "say", topic: "nowhere" });
    this.act(move(held, spot));
  }

  private pickUp(line: number | null): void {
    if (line === null) return this.emit({ kind: "say", topic: "empty" });
    const thing = this.thing(line);
    if (!thing) return;
    const kind = this.kind(thing.word);
    const island = this.island;
    if (has(kind, "carries") && (thing.where === "north-shore" || thing.where === "islet-shore"))
      return this.board(thing);
    if (kind.rooted) return this.emit({ kind: "say", topic: "rooted", detail: kind.name });
    const under = platformSpotAt(this.visitor.tile.x, this.visitor.tile.y);
    if (under && thing.where === under) {
      const heavy = island.at(under).filter((other) => island.is(other, "heavy"));
      if (heavy.length === 1 && heavy[0]!.line === line)
        return this.emit({ kind: "say", topic: "standing-on" });
    }
    if (!kind.known) this.emit({ kind: "parcel", line, word: thing.word });
    this.act(move(thing, "pack"));
  }

  private putIn(held: Thing, water: Spot): void {
    const kind = this.kind(held.word);
    const v = this.visitor;
    const shore = this.shoreUnder();
    if (has(kind, "carries") && STRAIT.includes(water as never) && shore) {
      // Push off: set the boat on the sand and climb in, in one motion.
      this.act(move(held, shore));
      v.arrival = null;
      return this.board({ ...held, where: shore });
    }
    this.act(move(held, water));
  }

  // A boat on a strait shore that E, or a click on it, would board.
  boatInReach(line: number | null = null): Thing | null {
    const target = line !== null && !this.inReach(line) ? null : (line ?? this.reachableLine());
    const thing = target === null ? null : this.thing(target);
    if (!thing || thing.line === this.heldThing()?.line) return null;
    const shore = thing.where === "north-shore" || thing.where === "islet-shore";
    return shore && has(this.kind(thing.word), "carries") ? thing : null;
  }

  private shoreUnder(): "north-shore" | "islet-shore" | null {
    const { x, y } = this.visitor.tile;
    const near = (tile: Tile) => Math.abs(tile.x - x) + Math.abs(tile.y - y) <= 6;
    if (near(SPOT_TILES["north-shore"]) && regionAt(y) === "yard") return "north-shore";
    if (near(SPOT_TILES["islet-shore"]) && regionAt(y) === "islet") return "islet-shore";
    return null;
  }

  private board(boat: Thing): void {
    const v = this.visitor;
    const north = boat.where === "north-shore";
    const to: Region = north ? "islet" : "yard";
    const from = { ...v.tile };
    v.path = [];
    v.crossing = {
      boat: boat.line,
      from,
      to: LANDINGS[to],
      start: this.now,
      end: this.now + 1900,
      region: to,
    };
    this.emit({ kind: "sfx", name: "crossing" });
    this.act(move(boat, north ? "islet-shore" : "north-shore"));
    this.writer.nudge();
  }

  // The thing you'd pick up: the hovered one if it's within reach, else the nearest one in front of you.
  // Something under your feet counts only when nothing is in front.
  reachableLine(): number | null {
    let best: { line: number; distance: number } | null = null;
    for (const shown of this.shown) {
      const reach = this.reach(shown);
      if (reach === null) continue;
      const distance = shown.line === this.hover ? -1 : reach;
      if (!best || distance < best.distance) best = { line: shown.line, distance };
    }
    return best?.line ?? null;
  }

  // How far a thing is from your hands, or null when you can't reach it: in your hands already, under water, up on
  // Gull Rock, or more than a step away.
  private reach(shown: Shown): number | null {
    if (shown.where === "pack" || shown.under || shown.where === "nest" || shown.where === "ledge")
      return null;
    const face = this.facingTile();
    const centre = { x: face.x * TILE + 8, y: face.y * TILE + 8 };
    const here = { x: this.visitor.tile.x * TILE + 8, y: this.visitor.tile.y * TILE + 8 };
    const reach = Math.min(dist(shown, centre), dist(shown, here) + 10);
    return reach > 20 ? null : reach;
  }

  private inReach(line: number): boolean {
    const shown = this.shown.find((each) => each.line === line);
    return shown !== undefined && this.reach(shown) !== null;
  }

  // Where E would put down what you carry, as a label: where it lands from the water you face, or the nearest place.
  dropAt(): { readonly text: string; readonly x: number; readonly y: number } | null {
    const face = this.facingTile();
    const spot = this.boatInReach() ? null : (waterAt(face.x, face.y) ?? this.dropSpot());
    const tile = !spot || isWater(spot) ? face : SPOT_TILES[spot as keyof typeof SPOT_TILES];
    const held = this.heldThing();
    let where: string | undefined = spot ?? undefined;
    if (held && spot && isWater(spot)) {
      // Settling the throw is worked out again only when the island, the thing or the water changes, not every frame.
      const from = this.scene.target;
      const key = `${held.line} ${held.word} ${spot} ${this.player.onOpenWater}`;
      if (this.thrown?.from !== from || this.thrown.key !== key) {
        const lands = settle(applyWrite(from, move(held, spot)), this.world, this.player);
        this.thrown = {
          from,
          key,
          where: lands.things.find((each) => each.line === held.line)?.where,
        };
      }
      where = this.thrown?.where;
    }
    const text = where === "ledge" ? "Gull Rock" : where?.replace(/-\d$/, "").replace("-", " ");
    return text ? { text, x: tile.x * TILE + 8, y: tile.y * TILE - 4 } : null;
  }

  private dropSpot(): Spot | null {
    const face = this.facingTile();
    const near = (tile: Tile, from: Tile) => Math.abs(tile.x - from.x) + Math.abs(tile.y - from.y);
    let best: { spot: Spot; distance: number } | null = null;
    for (const [spot, tile] of LAND_SPOTS) {
      const distance = Math.min(near(tile, face), near(tile, this.visitor.tile) + 1);
      if (distance <= 4 && (!best || distance < best.distance)) best = { spot, distance };
    }
    if (!best) return null;
    // Only the keeper's side of the gate counts as the workshop.
    const tile = SPOT_TILES[best.spot as keyof typeof SPOT_TILES];
    if (insideWorkshop(tile.x, tile.y) !== insideWorkshop(this.visitor.tile.x, this.visitor.tile.y))
      return null;
    return best.spot;
  }

  // Click to walk, to a tile, a thing, or a body of water. Beside stops next to the goal, for a thing afloat.
  walkTo(goal: Tile, onArrive: (() => void) | null = null, beside = false): boolean {
    const v = this.visitor;
    if (v.crossing || v.swimming) return false;
    const ground = this.island.ground;
    const candidates =
      !beside && walkable(goal.x, goal.y, ground)
        ? [goal]
        : neighbours(goal).filter((t) => walkable(t.x, t.y, ground));
    let best: Tile[] | null = null;
    for (const candidate of candidates) {
      const path = findPath(v.tile, candidate, ground);
      if (path && (!best || path.length < best.length)) best = path;
    }
    if (!best) return false;
    v.path = best;
    v.arrival = onArrive
      ? () => {
          this.faceToward(goal);
          onArrive();
        }
      : null;
    if (!best.length) {
      v.arrival?.();
      v.arrival = null;
    }
    return true;
  }

  // A click on water out of reach while carrying: walk to the nearest edge of that water you can get to, and throw.
  throwToward(goal: Tile): boolean {
    const water = waterAt(goal.x, goal.y);
    if (!water || !this.heldThing()) return false;
    const ground = this.island.ground;
    const edges: { stand: Tile; face: Tile; water: Spot; distance: number }[] = [];
    for (let y = 0; y < HEIGHT; y++)
      for (let x = 0; x < WIDTH; x++) {
        if (!walkable(x, y, ground)) continue;
        for (const face of neighbours({ x, y })) {
          const at = waterAt(face.x, face.y);
          if (at && !walkable(face.x, face.y, ground))
            edges.push({
              stand: { x, y },
              face,
              water: at,
              distance: Math.hypot(face.x - goal.x, face.y - goal.y),
            });
        }
      }
    // The middle of the strait touches no land, so a click there throws from the nearest edge of the water beside it.
    const own = edges.filter((each) => each.water === water);
    const near = (own.length ? own : edges).sort((a, b) => a.distance - b.distance);
    const edge = near.find((each) => findPath(this.visitor.tile, each.stand, ground) !== null);
    if (!edge) return false;
    return this.walkTo(edge.stand, () => {
      this.faceToward(edge.face);
      this.putDown();
    });
  }

  // A click while carrying puts the thing down only where it can go: in water, on a place things are kept, or on
  // the solid thing a place sits against (the beacon's housing, the shelf). Anywhere else a click just walks,
  // including onto a stepping stone.
  placesAt(tile: Tile): boolean {
    const solid = !walkable(tile.x, tile.y, this.island.ground);
    if (waterAt(tile.x, tile.y)) return solid;
    return LAND_SPOTS.some(([, spot]) => {
      const distance = Math.abs(spot.x - tile.x) + Math.abs(spot.y - tile.y);
      return distance === 0 || (solid && distance === 1);
    });
  }

  faceToward(goal: Tile): void {
    const dx = goal.x - this.visitor.tile.x;
    const dy = goal.y - this.visitor.tile.y;
    if (!dx && !dy) return;
    this.visitor.facing =
      Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "down" : "up";
  }

  // The frame --------------------------------------------------------------------------------------------------

  update(now: number, dt: number): void {
    this.now = now;
    const v = this.visitor;
    this.scene.hand = this.visitorPoint(now);
    this.shown = this.scene.update(now, dt);
    if (v.crossing) {
      const boat = this.shown.findIndex((s) => s.line === v.crossing!.boat);
      if (boat >= 0)
        this.shown[boat] = { ...this.shown[boat]!, ...this.scene.hand, z: 0, under: false };
      if (now >= v.crossing.end) {
        const region = v.crossing.region;
        v.tile = v.crossing.to;
        v.from = v.tile;
        v.crossing = null;
        this.crossRegion(region);
      }
      return;
    }
    if (v.swimming) {
      if (now >= v.swimming.end) v.swimming = null;
      return;
    }
    const island = this.island;
    if (now < v.moveEnd) return;
    if (v.from.x !== v.tile.x || v.from.y !== v.tile.y) this.arrive(island);
    v.from = v.tile;
    const tap = v.path.length ? undefined : this.taps.shift();
    const direction = v.path.length ? null : (tap ?? this.heldOrder.at(-1));
    const next = v.path.length ? v.path[0]! : direction ? add(v.tile, STEP[direction]) : null;
    if (!next) {
      if (v.arrival) {
        const arrival = v.arrival;
        v.arrival = null;
        arrival();
      }
      return;
    }
    if (direction) v.facing = direction;
    else this.faceToward(next);
    const ground = island.ground;
    if (!walkable(next.x, next.y, ground, v.tile)) {
      v.path = [];
      v.arrival = null;
      // Walking or pressing into something bumps it once; a key held against it doesn't keep knocking.
      if (tap === undefined && v.bumped >= v.moveEnd) return;
      v.bumped = now;
      this.emit({ kind: "sfx", name: "bump" });
      if (next.x === GATE_TILE.x && next.y === GATE_TILE.y)
        this.emit({ kind: "say", topic: "gate-shut" });
      if (next.x === SPOT_TILES.bank.x && next.y === SPOT_TILES.bank.y)
        this.emit({ kind: "say", topic: "tree" });
      return;
    }
    // A walk onto open water with something shiny stops at the edge once.
    const held = this.heldThing();
    const nextSpot = platformSpotAt(next.x, next.y);
    if (
      held &&
      nextSpot &&
      OPEN_WATER.has(nextSpot) &&
      v.path.length &&
      this.gullWarns(held, island)
    )
      return;
    if (v.path.length) v.path.shift();
    const heavy = held && island.is(held, "heavy");
    const last = !v.path.length && !this.taps.length && !this.heldOrder.length;
    // A step that follows straight on from the last starts where it ended, so the pace never stutters.
    const fromRest = now - v.moveEnd > 40;
    v.ease = { from: fromRest ? SLOW : 1, to: last ? SLOW : 1 };
    v.from = v.tile;
    v.tile = next;
    v.moveStart = fromRest ? now : v.moveEnd;
    v.moveEnd = v.moveStart + (heavy ? 150 : 110);
  }

  // The gull wakes when you take something shiny out over open water, by foot or by boat, and warns you once.
  private gullWarns(held: Thing, island: Island): boolean {
    const v = this.visitor;
    const fed = island.at("ledge").some((t) => island.is(t, "tasty"));
    if (!island.is(held, "shiny") || fed || v.warned === held.line) return false;
    v.warned = held.line;
    v.path = [];
    v.arrival = null;
    this.gullAlert = this.now;
    this.emit({ kind: "sfx", name: "gull-cry" });
    this.emit({ kind: "say", topic: "gull-warn" });
    return true;
  }

  private arrive(island: Island): void {
    const v = this.visitor;
    const region = regionAt(v.tile.y);
    if (region !== island.region) this.crossRegion(region);
    const held = this.heldThing();
    if (!nearOpenWater(v.tile)) v.warned = null;
    if (
      held &&
      island.is(held, "shiny") &&
      nearOpenWater(v.tile) &&
      !island.at("ledge").some((t) => island.is(t, "tasty"))
    ) {
      if (this.now - this.gullAlert > 2500) this.emit({ kind: "sfx", name: "gull-cry" });
      this.gullAlert = this.now;
    }
    const spot = platformSpotAt(v.tile.x, v.tile.y);
    if (!spot || !OPEN_WATER.has(spot)) return;
    // Play what open water does to the load (the gull's snatch) now, as act() does, ahead of the ledger.
    this.scene.play(settle(this.scene.target, this.world, this.player).writes);
    this.writer.nudge();
  }

  private crossRegion(region: Region): void {
    const visitor = this.thing(LINES.visitor);
    if (!visitor || visitor.where === region) return;
    this.act({
      kind: "move",
      line: LINES.visitor,
      version: visitor.version,
      from: visitor.where,
      to: region,
      law: "visitor",
    });
    this.emit({ kind: "region", region });
  }

  // Called each frame after the scene moves: if the thing you stand on is gone, you swim to your shore.
  checkFooting(): void {
    const v = this.visitor;
    if (v.crossing || v.swimming || this.now < v.moveEnd) return;
    const spot = platformSpotAt(v.tile.x, v.tile.y);
    if (!spot || this.island.platforms.has(spot)) return;
    const region = this.island.region;
    v.swimming = { from: this.visitorPoint(this.now), start: this.now, end: this.now + 900 };
    v.tile = LANDINGS[region];
    v.from = v.tile;
    v.path = [];
    v.arrival = null;
    this.emit({ kind: "sfx", name: "swim" });
    this.emit({ kind: "say", topic: "swim" });
  }

  visitorPoint(now: number): Point {
    const v = this.visitor;
    if (v.crossing) {
      const t = Math.min(1, (now - v.crossing.start) / (v.crossing.end - v.crossing.start));
      const e = t * t * (3 - 2 * t);
      const from = { x: SPOT_TILES["north-shore"].x, y: v.crossing.region === "islet" ? 11 : 7 };
      const to = { x: from.x, y: v.crossing.region === "islet" ? 7 : 11 };
      return { x: from.x * TILE + 8, y: (from.y + (to.y - from.y) * e) * TILE + 8 };
    }
    if (v.swimming) {
      const t = Math.min(1, (now - v.swimming.start) / (v.swimming.end - v.swimming.start));
      const to = { x: v.tile.x * TILE + 8, y: v.tile.y * TILE + 8 };
      return {
        x: v.swimming.from.x + (to.x - v.swimming.from.x) * t,
        y: v.swimming.from.y + (to.y - v.swimming.from.y) * t,
      };
    }
    const t = walkCurve(this.stepProgress(now), v.ease.from, v.ease.to);
    return {
      x: (v.from.x + (v.tile.x - v.from.x) * t) * TILE + 8,
      y: (v.from.y + (v.tile.y - v.from.y) * t) * TILE + 8,
    };
  }

  // How far the visitor leans into what it just bumped, in pixels: out 2 and back over 140 ms.
  bumpLean(now = this.now): number {
    const t = (now - this.visitor.bumped) / BUMP_MS;
    return t >= 0 && t < 1 ? Math.sin(Math.PI * t) * 2 : 0;
  }

  // How far through the current step, 0 to 1.
  stepProgress(now = this.now): number {
    const v = this.visitor;
    return v.moveEnd > v.moveStart
      ? Math.min(1, (now - v.moveStart) / (v.moveEnd - v.moveStart))
      : 1;
  }

  get moving(): boolean {
    return this.now < this.visitor.moveEnd;
  }

  writeShore(): Spot {
    return SHORE_OF[this.island.region];
  }
}

const SLOW = 0.3;
const BUMP_MS = 140;

// A cubic Hermite from 0 to 1 that starts and ends at the given speeds; at 1 and 1 it's a straight line, so a held
// walk has no seams between steps.
function walkCurve(t: number, from: number, to: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (t3 - 2 * t2 + t) * from + (3 * t2 - 2 * t3) + (t3 - t2) * to;
}

function move(thing: Thing, to: string): Write {
  return {
    kind: "move",
    line: thing.line,
    version: thing.version,
    from: thing.where,
    to,
    law: "visitor",
  };
}

function add(a: Tile, b: Tile): Tile {
  return { x: a.x + b.x, y: a.y + b.y };
}

function neighbours(tile: Tile): Tile[] {
  return Object.values(STEP).map((step) => add(tile, step));
}

function nearOpenWater(tile: Tile): boolean {
  for (let dy = -3; dy <= 3; dy++)
    for (let dx = -3; dx <= 3; dx++) {
      if (Math.abs(dx) + Math.abs(dy) > 3) continue;
      const water = waterAt(tile.x + dx, tile.y + dy);
      if (water && water !== "stream") return true;
    }
  return false;
}

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function messageOf(error: unknown): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message;
  return "The island couldn't save that change. Try again!";
}
