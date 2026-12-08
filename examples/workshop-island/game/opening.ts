import { Game } from "./game.ts";
import { BEATS } from "./keeper.ts";
import { TILE } from "./map.ts";
import type { Frame } from "./render.ts";
import type { Thing } from "./types.ts";
import type { World } from "./world.ts";

// The Things table as schema.sql fills it, so the island can draw its first scene before its lines arrive.
export const OPENING: readonly Thing[] = (
  "visitor south,plank beach,shell beach,key nest,nest nest,moon sky,compass shelf,map shelf,embers hearth," +
  "stone strait-floor-1,stone strait-floor-2,stone strait-floor-3,tree bank,lens strait-floor-2"
)
  .split(",")
  .map((row, index) => {
    const [word, where] = row.split(" ") as [string, string];
    return { line: index + 1, word, where, version: 1 };
  });

// The first frame a new player sees, at rest: the keeper waves from the first beat and the view is on the landing.
export function openingScene(world: World): Frame {
  const game = new Game([...OPENING], world, { send: async () => {}, read: async () => [] });
  game.update(0, 0);
  const beat = BEATS[game.island.current]!;
  return {
    game,
    island: game.island,
    keeper: {
      x: beat.at.x * TILE + 8,
      y: beat.at.y * TILE + 8,
      facing: "down",
      step: 0,
      pose: "wave",
      alpha: 1,
    },
    effects: [],
    labels: false,
    reducedMotion: true,
    barrelBurst: false,
    ending: false,
    camera: game.visitorPoint(0),
    scale: 1,
    shelf: null,
    chart: 0,
    landing: 1,
    westLight: 0,
    westFrom: 0,
    dusk: false,
    opened: null,
    carryingCrate: false,
    waiting: 0,
  };
}
