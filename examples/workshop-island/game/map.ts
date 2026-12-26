import { WATERS, type Region, type Spot } from "./world.ts";

// The island, one character per 16 px tile. The map is code, not data, so no edit to world.json can change its shape.
//   ~ sea   b bay   t strait   s stream   , wet sand   . sand   ' grass   : path   # rock   ^ Gull Rock
//   | wall   w wood floor   G gate   L lighthouse   B beacon   W wreck   = ruined wall   O well   * boulder
export const GRID: readonly string[] = [
  "~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
  "~~~~~~~~~~~~~~~~~~~~~~~~~~~,,,,,,~~~~~~~~~~~",
  "~~~~~~~~~~~~~~~~~~~~~~~~~,'''BB'',~~~~~~~~~~",
  "~~~~~~~~~~~~~~~~~~~~~~~~,#'''BB''',,~~~~~~~~",
  "~~~~~~~~~~~~~~~~~~~~~~~#'''''''''''',~~~~~~~",
  "~~~~~~~~~~~~~~~~~~~~~~~~,'''':'''#,~~~~~~~~~",
  "~~~~~~~~~~~~~~~~~~~~~~~~,....:..#,~~~~~~~~~~",
  "~~~~~~~~~~~~~~~~~~~~~~~~,,,,,:,,,~~~~~~~~~~~",
  "~~~~~~~~~~~~~~~~tttttttttttttWWWttttttt~~~~~",
  "~~~~~~~~~~~~~~~~tttttttttttttWWWttttttt~~~~~",
  "~~~~~~~~~~~~~~~~ttttttttttttttttttttttt~~~~~",
  "~~~~~~~~~~~~~~~~~,,,,#,,,,,,,,,,,,,,~~~~~~~~",
  "~~~~~~~~~~~~~~~~,.....''..::....::::,,,,~~~~",
  "~~~~~~~~~~~~~,,,'..'''''':''::::|||G||||~~~~",
  "~~~~~~~~~~~~,,'''''''''':'''''''|wwwwww|~~~~",
  "~~~~~~~~~~~~~~,'''''''':''''''''|wwwwww|~~~~",
  "~~~~~~~~~~~~~~,''''''':'''''''''|wwwwww|~~~~",
  "~~~~~~~~~~~~~,.'''''':''''''''''|wwwwww|~~~~",
  "~~~~~~~~~~~~~##''''':'''''''''''||||||||~~~~",
  "bbbbbbsssssssssssssssssssssssssssssss,,,,,~~",
  "bbbbbbbbbbb######''':'''#############,,,,,~~",
  "bbbbbbbbbbb########*:*###############,,,,,~~",
  "bbbbbbbbbbb,.''''''':''''''''''''''''...,~~~",
  "bbbb^^^bbbbb,'''''''::::::::::::::::::..,~~~",
  "bbbb^^^bbbb,.''LL'':''''''''':'''''''''',~~~",
  "bbbb^^^bbbb,.''LL':'''''''===:===''''''.,#~~",
  "bbbbbbbbbbb,.''LL:''''''''='''''=''O'''..,~~",
  "bbbbbbbbbbb,.::::'''''''''='''''''''''.,~~~~",
  "bbbbbbbbbbb,''''''''''*'''='''''='''''.,~~~~",
  "bbbbbbbbbbb,'''''''''**'''==''===''''''.,~~~",
  "bbbbbbbbbbb#...''''.,,.'''...''''''',,,,,~~~",
  "bbbbbbbbbbb,...''..,~~,........'.,,,#~~~~~~~",
  "bbbbbbbbbbb~,,,,,,,~~~~,,,,,,#,,,~~~~~~~~~~~",
];

export const WIDTH = 44;
export const HEIGHT = 33;
export const TILE = 16;

export interface Tile {
  readonly x: number;
  readonly y: number;
}

// Where each spot's things are drawn. A floor uses its water's tile; things there show through the water.
export const SPOT_TILES: Readonly<Record<Exclude<Spot, "pack">, Tile>> = {
  beach: { x: 11, y: 27 },
  cove: { x: 38, y: 20 },
  "north-shore": { x: 27, y: 11 },
  "islet-shore": { x: 27, y: 7 },
  barrel: { x: 13, y: 27 },
  lamp: { x: 15, y: 27 },
  bank: { x: 20, y: 21 },
  gate: { x: 35, y: 12 },
  shelf: { x: 35, y: 17 },
  hearth: { x: 35, y: 15 },
  board: { x: 33, y: 15 },
  beacon: { x: 29, y: 4 },
  stream: { x: 20, y: 19 },
  bay: { x: 10, y: 27 },
  "strait-1": { x: 27, y: 10 },
  "strait-2": { x: 27, y: 9 },
  "strait-3": { x: 27, y: 8 },
  "bay-floor": { x: 10, y: 27 },
  "strait-floor-1": { x: 27, y: 10 },
  "strait-floor-2": { x: 27, y: 9 },
  "strait-floor-3": { x: 27, y: 8 },
  nest: { x: 5, y: 23 },
  ledge: { x: 6, y: 24 },
};

// Where the visitor stands after a load, and where a crossing lands them.
export const LANDINGS: Readonly<Record<Region, Tile>> = {
  south: { x: 12, y: 27 },
  yard: { x: 27, y: 12 },
  islet: { x: 27, y: 6 },
};

export const GATE_TILE: Tile = { x: 35, y: 13 };
// The board by the lighthouse that Wren's chart is pinned to.
export const CHART_TILE: Tile = { x: 12, y: 23 };
// Tock, Wren's robot, sits on the grass west of the lighthouse.
export const TOCK_TILE: Tile = { x: 14, y: 25 };
// The workshop's furniture, the chart's board and Tock: you face these, you never stand on them.
const tileKey = (tile: Tile) => tile.x + "," + tile.y;
const PROPS = new Set(
  [SPOT_TILES.hearth, SPOT_TILES.shelf, SPOT_TILES.board, CHART_TILE, TOCK_TILE].map(tileKey),
);
const WATER_SPOT_AT = new Map<string, Spot>(
  WATERS.map((spot) => [tileKey(SPOT_TILES[spot]), spot]),
);

export function at(x: number, y: number): string {
  return GRID[y]?.[x] ?? "~";
}

export function regionAt(y: number): Region {
  if (y >= 19) return "south";
  if (y <= 7) return "islet";
  return "yard";
}

export function insideWorkshop(x: number, y: number): boolean {
  return x >= 33 && x <= 38 && y >= 14 && y <= 17;
}

// The body of water a tile belongs to, for throwing and for putting things down at the edge.
export function waterAt(x: number, y: number): Spot | null {
  switch (at(x, y)) {
    case "s":
      return "stream";
    case "b":
      return "bay";
    case "t":
      return y === 10 ? "strait-1" : y === 9 ? "strait-2" : "strait-3";
    default:
      return null;
  }
}

// The one tile of each body of water you can stand on, when something heavy is there.
export function platformSpotAt(x: number, y: number): Spot | null {
  return WATER_SPOT_AT.get(`${x},${y}`) ?? null;
}

export interface Ground {
  readonly gateOpen: boolean;
  readonly bankBlocked: boolean;
  readonly platforms: ReadonlySet<Spot>;
}

export function walkable(x: number, y: number, ground: Ground, from?: Tile): boolean {
  if (PROPS.has(`${x},${y}`)) return false;
  const platform = platformSpotAt(x, y);
  if (platform) return ground.platforms.has(platform);
  if (x === SPOT_TILES.bank.x && y === SPOT_TILES.bank.y && ground.bankBlocked) return false;
  switch (at(x, y)) {
    case ",":
    case ".":
    case "'":
    case ":":
    case "w":
      return true;
    case "G":
      // The latch opens from inside, so a shut gate can't trap you in the workshop.
      return ground.gateOpen || (from !== undefined && insideWorkshop(from.x, from.y));
    default:
      return false;
  }
}

export const STEP = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};
export type Facing = keyof typeof STEP;
// Preserve pathfinding tie order.
const STEPS = [STEP.right, STEP.left, STEP.down, STEP.up];

// Breadth-first path for click to walk. Returns the steps after `from`, or null when the goal can't be reached.
export function findPath(from: Tile, goal: Tile, ground: Ground): Tile[] | null {
  const key = (t: Tile) => t.y * WIDTH + t.x;
  const came = new Map<number, number>([[key(from), -1]]);
  const queue: Tile[] = [from];
  while (queue.length) {
    const here = queue.shift()!;
    if (here.x === goal.x && here.y === goal.y) {
      const path: Tile[] = [];
      for (let k = key(here); k !== key(from); k = came.get(k)!)
        path.unshift({ x: k % WIDTH, y: Math.floor(k / WIDTH) });
      return path;
    }
    for (const step of STEPS) {
      const next = { x: here.x + step.x, y: here.y + step.y };
      if (came.has(key(next)) || !walkable(next.x, next.y, ground, here)) continue;
      came.set(key(next), key(here));
      queue.push(next);
    }
  }
  return null;
}
