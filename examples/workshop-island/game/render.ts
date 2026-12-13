import {
  LIGHT_WASH,
  drawWater,
  glow,
  gull,
  keeper,
  pennant,
  sailboat,
  sprite,
  terrain,
  tock,
  tuft,
  tuftSpots,
  visitor,
  waterBase,
  wren,
  type Facing,
  type TerrainState,
} from "./art.ts";
import { col, row } from "./starwake.ts";
import type { waypoint } from "./keeper.ts";
import type { Bottles } from "./bottles.ts";
import { STEP, type Game } from "./game.ts";
import { CHART_TILE, HEIGHT, SPOT_TILES, TILE, TOCK_TILE, WIDTH, type Tile } from "./map.ts";
import type { Island, Light } from "./progress.ts";
import type { Shown, Step } from "./scene.ts";
import { LAND, LINES, kindOf, type Region, type World } from "./world.ts";

// Where an unwritten bottle bobs, and crates wait their turn, in sight of each region's shore.
const OFFSHORE: Readonly<Record<Region, Tile>> = {
  south: { x: 8, y: 28 },
  yard: { x: 38, y: 11 },
  islet: { x: 35, y: 6 },
};

export interface Effect {
  readonly kind:
    | "splash"
    | "ripple"
    | "puff"
    | "letters"
    | "sparkle"
    | "swell"
    | "burst"
    | "dust"
    | "mark"
    | "nope";
  readonly x: number;
  readonly y: number;
  readonly start: number;
  readonly end: number;
  readonly text?: string;
}

export interface KeeperView {
  readonly x: number;
  readonly y: number;
  readonly facing: Facing;
  readonly step: 0 | 1;
  readonly pose: "stand" | "wave" | "look-up" | "point";
  readonly alpha: number;
}

export interface Frame {
  readonly game: Game;
  readonly island: Island;
  readonly keeper: KeeperView;
  readonly effects: readonly Effect[];
  readonly labels: boolean;
  readonly reducedMotion: boolean;
  readonly barrelBurst: boolean;
  readonly preview?: string;
  readonly stars?: readonly number[];
  readonly waypoint?: ReturnType<typeof waypoint>;
  // The morning's ending is playing: the island speaks for itself, without labels.
  readonly ending: boolean;
  readonly camera: { readonly x: number; readonly y: number };
  readonly scale: number;
  // World pixels a touch screen's cards cover along the top.
  readonly inset?: number;
  // The bottles as the app last read them; a waiting message bobs offshore until a bottle is written.
  readonly shelf: Bottles | null;
  // How many crates are kept: each leaves a piece of Wren's chart on the board by the lighthouse. The newest is
  // still landing until landing reaches 1.
  readonly chart: number;
  readonly landing: number;
  // Every crate kept: a light shows west of Gull Rock.
  // 0 dark, 1 lit, 2 answering Gull Rock, 3 answering with a boat sighted under it.
  readonly westLight: 0 | 1 | 2 | 3 | 4;
  // When the view turned west, so Wren's reply starts a whole cycle as it arrives.
  readonly westFrom: number;
  // Dusk falls while Wren's reply plays, so the west light is the brightest thing on the sea.
  readonly dusk: boolean;
  // The open crate's box, drawn with its lid off, and whether a shut one is in hand, so the places it opens show.
  readonly opened: number | null;
  readonly carryingCrate: boolean;
  // Crates work has sent that wait their turn offshore.
  readonly waiting: number;
  // Tock has found an agent to run on this visit.
  readonly tockAwake: boolean;
}

export function effectsFor(step: Step, now: number): Effect[] {
  const at = (
    point: { x: number; y: number },
    kind: Effect["kind"],
    delay: number,
    length: number,
    text?: string,
  ): Effect => ({
    kind,
    x: point.x,
    y: point.y,
    start: now + delay,
    end: now + delay + length,
    text,
  });
  const end = step.end - step.start;
  const write = step.write;
  switch (step.motion) {
    case "hop":
      // Out of your hands: a splash where it meets water, a little dust where it lands.
      if (write.kind !== "move" || write.from !== "pack") return [];
      return [at(step.to, WATER.test(write.to) ? "splash" : "dust", end * LANDS, 500)];
    case "toss":
    case "fall":
      return write.kind === "move" && WATER.test(write.to) ? [at(step.to, "splash", end, 500)] : [];
    case "sink":
      return [at(step.from, "ripple", 0, 700)];
    case "rise":
      return [at(step.to, "ripple", end * 0.5, 700)];
    case "drift":
      return [at(step.to, "swell", end - 120, 420)];
    case "morph":
      return [
        at(step.from, "letters", 0, end, step.fromWord),
        at(step.from, "sparkle", end * 0.45, 380),
      ];
    case "burn":
      return [at(step.from, "puff", 0, end + 300)];
    case "break":
      return [at(step.from, "puff", 0, end)];
    case "carried":
      return [at(step.from, "splash", 0, 380)];
    default:
      return [];
  }
}

const WATER = /^(stream|bay|strait-\d)$/;
// A thing set down touches the ground three quarters of the way through, then settles with a bounce.
const LANDS = 0.75;

// The visitor's height while their hands are busy: a dip to pick up, a crouch and a stretch to put down or throw.
function bodySquash(shown: readonly Shown[], now: number): number {
  for (const { step } of shown) {
    if (step?.motion !== "hop" || step.write.kind !== "move") continue;
    const t = progress(step, now);
    if (step.write.to === "pack") return 1 - 0.16 * Math.sin(Math.PI * t);
    return t < 0.2 ? 1 - t : t < 0.5 ? 0.8 + (t - 0.2) * 1.2 : 1.16 - (t - 0.5) * 0.32;
  }
  return 1;
}

function progress(step: Step, now: number): number {
  return Math.min(1, Math.max(0, (now - step.start) / (step.end - step.start)));
}

// One frame of the island, drawn at an integer scale so every pixel stays crisp. The island's art is drawn on `art`
// at world size, at least the view's size over `scale`; the page scales it up. Only text, a click's mark and the
// arrows to chain steps off screen are drawn on `over`, the view's size in device pixels: what the last frame drew
// there is cleared first. Returns whether anything is on `over`. At one device pixel per world pixel, both can be
// the one canvas.
// The open sea in the map's top-left corner, eight tiles square, tiled above the map's top edge.
const OPEN_SEA = 8 * TILE;

export function draw(art: CanvasRenderingContext2D, over: CanvasRenderingContext2D, frame: Frame) {
  const { game, island, scale, camera } = frame;
  const now = game.now;
  const light = frame.dusk ? "night" : island.light;
  const width = over.canvas.width / scale;
  const height = over.canvas.height / scale;
  const { left, top } = viewOrigin(camera, width, height, frame.inset);
  art.imageSmoothingEnabled = false;
  art.setTransform(1, 0, 0, 1, 0, 0);
  // Still water covers the whole island: only art past its edge needs the background.
  if (left + art.canvas.width > WIDTH * TILE || top + art.canvas.height > HEIGHT * TILE) {
    art.fillStyle = "#0b1626";
    art.fillRect(0, 0, art.canvas.width, art.canvas.height);
  }
  art.setTransform(1, 0, 0, 1, -left, -top);

  const view = {
    x: Math.floor(left / TILE),
    y: Math.floor(top / TILE),
    w: Math.ceil(width / TILE) + 1,
    h: Math.ceil(height / TILE) + 1,
  };
  // The part of a whole-island picture that is in view.
  const seen = {
    x: left,
    y: top,
    w: Math.min(WIDTH * TILE - left, Math.ceil(width)),
    h: Math.min(HEIGHT * TILE - top, Math.ceil(height)),
  };
  const clock = frame.reducedMotion ? 0 : now;
  const thing = (shown: Shown) => {
    drawThing(art, game.world, shown, light, now, frame.reducedMotion);
    if (shown.line === frame.opened && !shown.step) lidOff(art, shown, light);
  };
  const state = {
    gateOpen: island.gateOpen,
    barrelBurst: frame.barrelBurst,
    lampLit: island.lampLit,
    beacon: { lit: island.beacon.lit, aimed: island.beacon.aimed },
  };
  // A new light fades in over the last one, so dawn comes up rather than switching on.
  if (grade.to !== light)
    grade = { from: grade.to ?? light, to: light, at: grade.to ? now : 0, state: grade.state };
  const fade = faded(now);
  drawWater(art, light, clock, view);
  // Above the map's top edge, under a touch screen's cards, the open sea goes on: squares of its open corner, away from
  // any shore's foam, so its swell doesn't repeat in rows.
  for (let y = -OPEN_SEA; y > top - OPEN_SEA; y -= OPEN_SEA)
    for (let x = left - (left % OPEN_SEA); x < left + width; x += OPEN_SEA)
      art.drawImage(waterBase(light), 0, 0, OPEN_SEA, OPEN_SEA, x, y, OPEN_SEA, OPEN_SEA);
  if (fade < 1) fadeOver(art, waterBase(grade.from), 1 - fade, seen);
  drawFish(art, clock, game.visitorPoint(now));
  for (const shown of game.shown) if (shown.under) thing(shown);
  fadeOver(art, terrain(light, state), 1, seen);
  if (fade < 1) fadeOver(art, terrain(grade.from, grade.state ?? state), 1 - fade, seen);
  else grade.state = state;
  for (const spot of tuftSpots()) {
    if (spot.x < left - 8 || spot.x > left + width + 8 || spot.y < top || spot.y > top + height + 8)
      continue;
    // A gust rolls east across the island; between gusts the grass leans a little with the breeze.
    const gust = Math.sin(clock / 520 - spot.x / 40 + Math.sin(spot.y / 37));
    const lean = !clock ? 0 : gust > 0.55 ? 1 : gust < -0.9 ? -1 : 0;
    art.drawImage(tuft(lean, light), spot.x - 5, spot.y - 7);
  }
  if (frame.carryingCrate)
    for (const spot of LAND) {
      const tile = SPOT_TILES[spot];
      const pulse = frame.reducedMotion ? 0.85 : 0.7 + Math.sin(now / 260) * 0.25;
      art.strokeStyle = `rgba(255,233,168,${pulse.toFixed(2)})`;
      art.lineWidth = 1.5;
      art.beginPath();
      art.ellipse(tile.x * TILE + 8, tile.y * TILE + 13, 10, 4.5, 0, 0, Math.PI * 2);
      art.stroke();
    }
  // Reduced motion holds the pennants still, like the grass.
  const flag = pennant((Math.floor(clock / 260) % 3) as 0 | 1 | 2, light);
  art.drawImage(flag, 4 * TILE, 22 * TILE - 6);
  art.drawImage(flag, 16 * TILE, 23 * TILE - 8);

  // Things, the keeper, and the visitor, back to front.
  const v = game.visitor;
  const you = game.visitorPoint(now);
  const walking = game.moving || v.crossing !== null;
  const held = game.heldThing();
  // What E or R would act on wears its line number, so the keyboard and the ledger always agree. It also stands
  // on a ring, a pixel up, ready to be taken.
  const focus = !frame.barrelBurst
    ? null
    : held
      ? (game.boatInReach()?.line ?? null)
      : (game.hover ?? game.reachableLine());
  // The board stands on its tile, so a visitor behind it is behind it.
  bodies.length = 0;
  bodies.push({
    y: CHART_TILE.y * TILE + 8,
    paint: () => {
      drawChart(art, frame.chart, frame.landing, frame.reducedMotion);
      if (frame.barrelBurst && !frame.chart) drawRoute(art, island.current);
    },
  });
  // Awake, Tock bobs a pixel on its feet.
  const hum = frame.tockAwake && !frame.reducedMotion ? Math.round(Math.sin(now / 320)) : 0;
  bodies.push({
    y: TOCK_TILE.y * TILE + 8,
    paint: () =>
      blit(art, tock(frame.tockAwake, light), TOCK_TILE.x * TILE + 8, TOCK_TILE.y * TILE + 4 + hum),
  });
  for (const shown of game.shown) {
    if (shown.under || shown.where === "pack") continue;
    const focused = shown.line === focus && !shown.step;
    bodies.push({
      y: shown.y,
      paint: () => {
        if (focused) {
          const pulse = frame.reducedMotion ? 0 : Math.sin(now / 240) * 0.2;
          art.strokeStyle = `rgba(255,233,168,${(0.65 + pulse).toFixed(2)})`;
          art.lineWidth = 1;
          art.beginPath();
          art.ellipse(shown.x, shown.y + 5, 7, 3, 0, 0, Math.PI * 2);
          art.stroke();
        }
        thing(focused ? { ...shown, z: shown.z + 1 } : shown);
      },
    });
  }
  const k = frame.keeper;
  if (k.alpha > 0)
    bodies.push({
      y: k.y,
      paint: () => {
        art.globalAlpha = k.alpha;
        blit(art, keeper(k.facing, k.step, k.pose, light), k.x, k.y - 4);
        art.globalAlpha = 1;
      },
    });
  // Until the first press, the visitor is still in the barrel.
  if (frame.barrelBurst)
    bodies.push({
      y: you.y,
      paint: () => {
        const look = island.line(LINES.visitor)?.word ?? "visitor";
        const kind = kindOf(game.world, look);
        // Feet follow the steps: one stride and one small hop per tile, and a waddle under something heavy.
        const t = game.stepProgress(now);
        const stride = v.crossing
          ? Math.floor(now / 110) % 2
          : walking
            ? (v.tile.x + v.tile.y) & 1
            : 0;
        const bob = v.crossing ? -stride : -Math.round(Math.sin(Math.PI * t) * 1.5);
        const heavy = game.moving && held !== undefined && island.is(held, "heavy");
        const sway = heavy ? Math.round(Math.sin(Math.PI * t)) * (stride ? 1 : -1) : 0;
        // Standing still a moment, the visitor breathes: a row taller every other 900 ms, feet planted.
        const rest = walking || kind.name !== "visitor" ? 0 : now - v.moveEnd - 1200;
        const breathe =
          !frame.reducedMotion && rest > 0 && Math.floor(rest / 900) % 2 ? 17 / 16 : 1;
        const squash = (frame.reducedMotion ? 1 : bodySquash(game.shown, now)) * breathe;
        // A press into a wall leans the body toward it and back.
        const lean = frame.reducedMotion ? 0 : Math.round(game.bumpLean(now));
        const toward = STEP[v.facing];
        if (v.swimming) {
          art.globalAlpha = 0.85;
          blit(art, visitor(v.facing, 0, light), you.x, you.y + 4, 0.6);
          art.globalAlpha = 1;
          return;
        }
        const body =
          kind.name === "visitor"
            ? visitor(v.facing, stride as 0 | 1, light)
            : sprite(kind.art, light);
        blit(
          art,
          body,
          you.x + sway + toward.x * lean,
          you.y - 4 + bob + toward.y * lean,
          squash,
          2 - squash / breathe,
        );
        for (const shown of game.shown)
          if (shown.where === "pack")
            thing({
              ...shown,
              x: you.x + sway + toward.x * lean,
              y: you.y + toward.y * lean,
              z: 14 - bob - Math.round((1 - squash) * 12),
            });
      },
    });
  bodies.sort((a, b) => a.y - b.y);
  for (const body of bodies) body.paint();
  bodies.length = 0;

  const shelf = frame.shelf;
  if (shelf?.message && !shelf.open && !shelf.next && !frame.ending) {
    const at = OFFSHORE[island.region];
    const bob = frame.reducedMotion ? 0 : Math.round(Math.sin(now / 380) * 1.5);
    blit(art, sprite("bottle", light), at.x * TILE + 8, at.y * TILE + 8 + bob);
  }
  for (let index = 0; index < Math.min(frame.waiting, 3) && !frame.ending; index++) {
    const at = OFFSHORE[island.region];
    const bob = frame.reducedMotion ? 0 : Math.round(Math.sin(now / 380 + index * 2) * 1.5);
    blit(art, sprite("crate", light), at.x * TILE + 8 + index * 18, at.y * TILE + 8 + bob);
  }
  drawGull(art, game, island, light, now, you);
  // The island's effects sit in its light; a click's mark and a changing Word's letters sit above it, like the labels.
  for (const effect of frame.effects)
    if (!overlay(effect)) drawEffect(art, effect, now, light, frame.reducedMotion);
  drawFog(art, light, now, frame.reducedMotion);
  drawLight(art, island, game.shown, light, now, frame.reducedMotion, { left, top, width, height });
  drawBeam(art, island, light, now, frame.reducedMotion);
  if (frame.preview) {
    const kind = kindOf(game.world, frame.preview);
    const x = SPOT_TILES.lamp.x * TILE + 16;
    const y = 24 * TILE - 14 + Math.round(Math.sin(clock / 380) * 2);
    const size = kind.flags.hot ? 46 : 38;
    const color = kind.flags.hot
      ? "255,118,47"
      : kind.name === "moon"
        ? "155,208,255"
        : "255,209,91";
    art.drawImage(glow(color), x - size, y - size, size * 2, size * 2);
    blit(art, sprite(kind.art, "morning"), x, y);
    for (let i = 0; i < 7; i++) {
      const angle = (i * 2 * Math.PI) / 7 + clock / 2200;
      art.fillStyle = i % 2 ? "#fffbd6" : `rgb(${color})`;
      art.fillRect(
        x + Math.round(Math.sin(angle) * 16),
        y + Math.round(Math.cos(angle) * 14),
        1,
        1,
      );
    }
  }
  drawTarget(art, frame, now);
  const ashore =
    !!frame.westLight &&
    drawWestLight(
      art,
      light,
      now - frame.westFrom,
      frame.reducedMotion,
      frame.westLight,
      { left, top, width, height },
      frame.westFrom > 0,
    );
  art.setTransform(1, 0, 0, 1, 0, 0);
  drawSky(art, game.world, island, light, width, now, frame.reducedMotion);
  if (frame.stars?.length) {
    let x = width - 26;
    let y = 22;
    for (const cell of frame.stars) {
      art.beginPath();
      art.moveTo(x, y);
      x = width - 50 - col(cell) * 10;
      y = 10 + row(cell) * 6;
      art.lineTo(x, y);
      art.strokeStyle = "#ffecaf73";
      art.stroke();
      art.drawImage(glow("255,198,70"), x - 10, y - 10, 20, 20);
      const radius = Math.round(2 + Math.sin(cell + clock / 420));
      art.fillStyle = "#fff7cb";
      art.fillRect(x - radius, y, radius * 2 + 1, 1);
      art.fillRect(x, y - radius, 1, radius * 2 + 1);
    }
  }

  // The box round all that is drawn over the art, in world pixels.
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  const drawn = (x0: number, y0: number, x1: number, y1: number) => {
    [box[0], box[1]] = [Math.min(box[0]!, x0), Math.min(box[1]!, y0)];
    [box[2], box[3]] = [Math.max(box[2]!, x1), Math.max(box[3]!, y1)];
  };
  over.setTransform(1, 0, 0, 1, 0, 0);
  if (over !== art) over.clearRect(...overDrawn);
  over.setTransform(scale, 0, 0, scale, -left * scale, -top * scale);
  for (const effect of frame.effects)
    if (overlay(effect)) {
      drawEffect(over, effect, now, light, frame.reducedMotion);
      drawn(effect.x - 24, effect.y - 24, effect.x + 24, effect.y + 24);
    }
  // The focus ring stays; its label shows only when it says what E would pick up.
  const named = held || frame.ending ? null : focus;
  const all = frame.labels && !frame.ending;
  // Carrying, where E would put it down wears its name, as a pile wears its line.
  const drop = held && !frame.ending && focus === null ? game.dropAt() : null;
  if (all || named !== null || drop) drawLabels(over, game, all, named, light, now, drop, drawn);
  if (ashore) {
    nameWren(over, light);
    drawn(WREN_ASHORE.x - 12, WREN_ASHORE.y - 26, WREN_ASHORE.x + 12, WREN_ASHORE.y - 17);
  }

  over.setTransform(scale, 0, 0, scale, 0, 0);
  drawOffscreen(over, game.shown, left, top, width, height, now, drawn);
  // A pixel more all round, for text and arrows that land between pixels.
  const [x0, y0, x1, y1] = box.map((v, n) => (v - (n % 2 ? top : left)) * scale + (n < 2 ? -1 : 1));
  overDrawn = [Math.floor(x0!), Math.floor(y0!), Math.ceil(x1! - x0!), Math.ceil(y1! - y0!)];
  return x1! > x0!;
}

// What the last frame drew over the art, in device pixels: infinite when nothing was, which clears nothing.
let overDrawn: [number, number, number, number] = [0, 0, 0, 0];

// Drawn at the device's resolution over the island's art: text, and a click's mark.
function overlay(effect: Effect): boolean {
  return effect.kind === "mark" || effect.kind === "nope" || effect.kind === "letters";
}

const bodies: { y: number; paint: () => void }[] = [];

function blit(
  ctx: CanvasRenderingContext2D,
  image: HTMLCanvasElement,
  x: number,
  y: number,
  squash = 1,
  stretch = 1,
): void {
  const w = image.width * stretch;
  const h = image.height * squash;
  ctx.drawImage(image, Math.round(x - w / 2), Math.round(y - h + 6), w, h);
}

function drawThing(
  ctx: CanvasRenderingContext2D,
  world: World,
  shown: Shown,
  light: Light,
  now: number,
  still: boolean,
): void {
  const kind = kindOf(world, shown.word);
  const image = sprite(kind.art, light);
  const floating = WATER.test(shown.where) && !shown.step;
  const bob = floating ? Math.round(Math.sin(now / 420 + shown.line) * 1) : 0;
  let z = shown.z;
  let squash = 1;
  const step = shown.step;
  // Set down on land: the arc lands early, squashes on contact, and bounces once, less for heavy things.
  if (
    !still &&
    step?.motion === "hop" &&
    step.write.kind === "move" &&
    step.write.from === "pack"
  ) {
    const t = progress(step, now);
    const land = !WATER.test(step.write.to);
    const arc = land ? Math.min(1, t / LANDS) : t;
    const e = arc * arc * (3 - 2 * arc);
    z = 14 * (1 - e) + 8 * Math.sin(Math.PI * arc);
    if (land && t > LANDS)
      z = (kind.flags.heavy ? 1 : 3) * Math.sin((Math.PI * (t - LANDS)) / (1 - LANDS));
    if (land) squash = 1 - 0.3 * Math.max(0, 1 - Math.abs(t - LANDS) / 0.1);
  }
  if (z > 1) {
    ctx.fillStyle = "rgba(0,0,0,0.25)";
    ctx.beginPath();
    ctx.ellipse(shown.x, shown.y + 5, 5, 2, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = shown.under ? 0.42 * shown.alpha : shown.alpha;
  blit(ctx, image, shown.x, shown.y - z + bob, squash, 2 - squash);
  ctx.globalAlpha = 1;
}

// An open crate: dark inside, its lid leaning on its side.
function lidOff(ctx: CanvasRenderingContext2D, shown: Shown, light: Light): void {
  const x = Math.round(shown.x - 8);
  const y = Math.round(shown.y - shown.z - 10);
  ctx.fillStyle = "#2a1c10";
  ctx.fillRect(x + 3, y + 4, 10, 2);
  ctx.drawImage(sprite("crate", light), 2, 4, 12, 2, x + 7, y + 1, 12, 2);
}

// Wren's chart, pinned to a board by the lighthouse: one picture in six pieces, three across and two down, the way
// the sea lies. Each kept crate fills one in, and the last shows the island west of Gull Rock.
//   # coast   + land   ~ sea   . soundings   o stepping stones   * Wren's marks   L lighthouse   B beacon   w workshop
const CHART_PICTURE: readonly string[] = [
  "                                 ",
  "  #####              #######     ",
  " #+++++#            #+++++++#    ",
  " #++*++#            #+++B+++#  * ",
  "  #++++#             #+++++#     ",
  "   ####               ##o##      ",
  "                        o        ",
  "  ~   ~   ~   .   .   . o .   ~  ",
  "    ~   ~   .   .   .   o   .    ",
  "  ~   ~   ~   .   .   . o .   ~  ",
  "            ############o######  ",
  "           #+++++++++++++++++++# ",
  "   ~      #++++++++++++++++++++# ",
  "      #   #+++++++++++++++###++# ",
  "  ~  ###  #++L++++++++++++#w#++# ",
  "     ###  #+++++++++++++++###++# ",
  "  ~   #   #++++++++++++++++++++# ",
  "    ~     #+++++++++++++++++++#  ",
  "  ~    ~   #+++++++++++++++++#   ",
  "     ~      #+++++++++++++++#    ",
  "  ~     ~    ###############     ",
  "                                 ",
];
// The second sheet, pinned over the first: the passage west. Gull Rock, a reef half under, the island west of the
// rock with its light, and Wren's line from Gull Rock to it.   - Wren's line
const CHART_TWO: readonly string[] = [
  "~       ~       ~       ~       ~",
  "                                 ",
  "   .~. . . .~       ~    #+++#   ",
  "                        #+++++#  ",
  "~       ~       ~      #+++B+++#~",
  "                        #+++++#  ",
  "    ~       ~       ~    #+++#   ",
  "                       - -       ",
  "~       ~       ~    -  ~       ~",
  "              oo - -             ",
  "    ~       ~ - oo  ~       ~    ",
  "      #     -                    ",
  "~  ###+###-     ~ . . . .       ~",
  " ##+++++++##                     ",
  " #+++++++++#~       ~       ~    ",
  "##+++L+++++##                    ",
  "#+++++++++++#   ~       ~       ~",
  "##+++++++++##                    ",
  " #+++++++*+#~       ~       ~    ",
  " ##+++++++##                     ",
  "~  ###+###      ~       ~       ~",
  "      #                          ",
];
// The third sheet: a boat's course, drawn bold, round Gull Rock and its lantern to the beacon.  h hull  s sail  | mast
const CHART_THREE: readonly string[] = [
  "~               ~               ~",
  "                                 ",
  "    s                            ",
  "    ss                      ~    ",
  "    sss            ###           ",
  "    |             #+L+#          ",
  "  hhhhhhh--        ###           ",
  "   hhhhh -----                   ",
  "           --------------        ",
  "              -------------      ",
  "  ~                      ---  ~  ",
  "                         ---     ",
  "                    ######       ",
  "                   #++++++#      ",
  "                  #+++B+++#      ",
  "      ~           #+++++++#      ",
  "                   #++++w#       ",
  "                    #####        ",
  "                                 ",
  "    ~         ~                  ",
  "                                 ",
  "                        ~        ",
];
// The fourth sheet, over the third: the boat that set out from its corner is in, moored at the beacon, and the course
// it came by runs back round Gull Rock. Where its anchor holds, the soundings, and a margin note crossed out.  w anchor
const CHART_FOUR: readonly string[] = [
  "           ~                    ~",
  "  l           .    .             ",
  " #B#   l    .    .      ... .... ",
  "#+B+#  |s       w   .            ",
  "#+++#  |ss     www      .. ..... ",
  "#++++# |sss .   w       -------- ",
  " #+++# |       w w  ~   .... ..  ",
  "  ##hhhhhh   .     .             ",
  "     hhhh        .      ... ..   ",
  "      -      ~              *    ",
  "  ~   -            ~  ~          ",
  "      -      ~        ~          ",
  "     -   ~        .        .   ~ ",
  "  .  -        .         .        ",
  "     -             ~             ",
  " ~    -  .   .    .       ###    ",
  "      -                  #+L+#   ",
  "   .   -       ~          ###  ~ ",
  "        --          .   .    -   ",
  "  ~       -----------   ~    -   ",
  "     .               --------    ",
  "~            ~     .         ~  ~",
];
const CHART_INK: Readonly<Record<string, string>> = {
  " ": "#e9dcb4",
  "#": "#3a5a78",
  "+": "#d3c08a",
  "~": "#8fb0c4",
  ".": "#3a5a78",
  o: "#5b4a3a",
  "*": "#b4432f",
  L: "#b4432f",
  B: "#b4432f",
  w: "#5b3d22",
  "-": "#b4432f",
  h: "#5b3d22",
  s: "#f8f1dc",
  "|": "#3e2915",
  l: "#ffe2a0",
};
const SHEETS = [CHART_PICTURE, CHART_TWO, CHART_THREE, CHART_FOUR];
// Which piece each crate leaves, as a column and row of the picture: this island, the strait, the workshop end, the
// sea past the islet, Gull Rock, and last the island west of the rock.
const CHART_CELLS: readonly Tile[] = [
  { x: 1, y: 1 },
  { x: 1, y: 0 },
  { x: 2, y: 1 },
  { x: 2, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: 0 },
];
// Each piece is 11 by 11 of the picture, drawn two world pixels to one so the chart reads at any zoom.
const CELL = 11;
const INK = 2;
const BOARD = { w: CELL * INK * 3 + 4, h: CELL * INK * 2 + 4, legs: 7 };
// The board's top-left corner: centred on its tile, its legs standing on it.
const CHART_LEFT = CHART_TILE.x * TILE + 8 - Math.floor(BOARD.w / 2);
const CHART_TOP = CHART_TILE.y * TILE + 14 - BOARD.legs - BOARD.h;
// Where the view looks to see the chart, and where a piece lands.
export const CHART_AT = { x: CHART_TILE.x * TILE + 8, y: CHART_TOP + BOARD.h / 2 };
export function chartCell(piece: number): { x: number; y: number } {
  const cell = CHART_CELLS[piece % CHART_CELLS.length]!;
  return {
    x: CHART_LEFT + 2 + (cell.x + 0.5) * CELL * INK,
    y: CHART_TOP + 2 + (cell.y + 0.5) * CELL * INK,
  };
}
const chartImages: HTMLCanvasElement[] = [];
function chartPicture(sheet: number): HTMLCanvasElement {
  if (chartImages[sheet]) return chartImages[sheet];
  const chartImage = (chartImages[sheet] = document.createElement("canvas"));
  chartImage.width = CELL * 3;
  chartImage.height = CELL * 2;
  const paint = chartImage.getContext("2d")!;
  SHEETS[sheet]!.forEach((row, y) =>
    [...row].forEach((cell, x) => {
      paint.fillStyle = CHART_INK[cell] ?? CHART_INK[" "]!;
      paint.fillRect(x, y, 1, 1);
    }),
  );
  return chartImage;
}
// The keeper's route stays pinned here until Wren sends the first piece of her chart.
const ROUTE = [
  [9, 35],
  [20, 28],
  [15, 16],
  [28, 9],
  [39, 17],
  [46, 30],
  [59, 16],
] as const;

function drawRoute(ctx: CanvasRenderingContext2D, beat: number) {
  ctx.save();
  ctx.translate(CHART_LEFT, CHART_TOP);
  ctx.fillStyle = "#20455a";
  ctx.fillRect(2, 2, BOARD.w - 4, BOARD.h - 4);
  ctx.fillStyle = "#5c9d9d";
  for (const [x, y] of [
    [7, 8],
    [28, 36],
    [45, 6],
    [57, 37],
  ] as const) {
    ctx.fillRect(x, y, 6, 1);
    ctx.fillRect(x + 3, y + 2, 6, 1);
  }
  for (const [i, [x, y]] of ROUTE.entries()) {
    const last = ROUTE[i - 1];
    if (last) {
      ctx.fillStyle = i < beat ? "#ffd879" : "#80b3b3";
      for (const t of [0.3, 0.5, 0.7])
        ctx.fillRect(Math.round(x + (last[0] - x) * t), Math.round(y + (last[1] - y) * t), 2, 2);
    }
    ctx.fillStyle = i < beat ? "#ffb13c" : "#689999";
    ctx.fillRect(x - 2, y - 1, 6, 4);
    ctx.fillRect(x - 1, y - 2, 4, 6);
    ctx.fillStyle = i < beat ? "#fff3bf" : "#14314a";
    ctx.fillRect(x, y, 2, 2);
    if (i === beat - 1) {
      ctx.fillStyle = "#fffde0";
      ctx.fillRect(x, y - 5, 2, 12);
      ctx.fillRect(x - 5, y, 12, 2);
    }
  }
  ctx.drawImage(sprite("sun", "morning"), 51, 0);
  ctx.restore();
}

function drawTarget(ctx: CanvasRenderingContext2D, frame: Frame, now: number) {
  const mark = frame.waypoint;
  if (!mark) return;
  const spot = "spot" in mark ? SPOT_TILES[mark.spot] : null;
  const item = "line" in mark ? frame.game.shown.find((s) => s.line === mark.line) : null;
  if (!spot && !item) return;
  const x = spot ? spot.x * TILE + 8 : Math.round(item!.x);
  const y = spot ? spot.y * TILE + 8 : Math.round(item!.y - item!.z);
  const lift = frame.reducedMotion ? 0 : Math.round(Math.sin(now / 240) * 1.5);
  ctx.save();
  ctx.translate(x, y);
  for (const side of [-1, 1]) {
    ctx.fillStyle = "#ffe395";
    ctx.fillRect(side * 10 - 1, -4, 2, 8);
    ctx.fillRect(side * 8 - 1, -6, 2, 2);
    ctx.fillRect(side * 8 - 1, 4, 2, 2);
  }
  // The beach stacks records vertically. Point from the sea so the arrow never hides the next one.
  if (item?.where === "beach") ctx.rotate(-Math.PI / 2);
  ctx.translate(0, lift - 17);
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = "#382225";
    ctx.fillRect(i - 6, i * 2 - 3, 12 - i * 2, 3);
    ctx.fillStyle = i === 0 ? "#fff8c1" : "#ffc857";
    ctx.fillRect(i - 5, i * 2 - 3, 10 - i * 2, 2);
  }
  ctx.restore();
}

function drawChart(
  ctx: CanvasRenderingContext2D,
  pieces: number,
  landing: number,
  still: boolean,
): void {
  const left = CHART_LEFT;
  const top = CHART_TOP;
  ctx.fillStyle = "#5b3d22";
  ctx.fillRect(left + 4, top + BOARD.h, 2, BOARD.legs);
  ctx.fillRect(left + BOARD.w - 6, top + BOARD.h, 2, BOARD.legs);
  ctx.fillRect(left, top, BOARD.w, BOARD.h);
  ctx.fillStyle = "#3e2915";
  ctx.fillRect(left + 2, top + 2, CELL * INK * 3, CELL * INK * 2);
  // Pieces of each sheet cover the one before, cell by cell.
  for (let piece = 0; piece < Math.min(pieces, CHART_CELLS.length * SHEETS.length); piece++) {
    const picture = chartPicture(Math.floor(piece / CHART_CELLS.length));
    const cell = CHART_CELLS[piece % CHART_CELLS.length]!;
    // The newest piece drops onto the board and settles. With reduced motion it fades in where it sits.
    const last = piece === pieces - 1 && landing < 1;
    const t = last ? Math.max(0, landing) : 1;
    const sx = cell.x * CELL;
    const sy = cell.y * CELL;
    ctx.globalAlpha = t;
    ctx.drawImage(
      picture,
      sx,
      sy,
      CELL,
      CELL,
      left + 2 + sx * INK,
      top + 2 + sy * INK - (still ? 0 : Math.round((1 - t) * 10)),
      CELL * INK,
      CELL * INK,
    );
    ctx.globalAlpha = 1;
  }
}

// West of Gull Rock, past the edge of the bay: a low island, and a light on it that comes and goes.
export const WEST_LIGHT = { x: 1 * TILE + 4, y: 24 * TILE + 6 };
export const REPLY_CYCLE = 3600;
const REPLY = [
  [0, 300],
  [600, 1500],
  [1800, 2700],
] as const;
function drawWestLight(
  ctx: CanvasRenderingContext2D,
  light: Light,
  now: number,
  still: boolean,
  stage: 1 | 2 | 3 | 4,
  view: { left: number; top: number; width: number; height: number },
  // The last leg sails only when the view turns to watch it; on a later load the boat is already in.
  watched: boolean,
): boolean {
  // Once chapter four is kept, the west light has done its work: only the boat shows, in from the strait and moored
  // under the beacon. Moored, Wren is ashore on the islet beside it, and stays. Whether Wren is there comes back, for
  // the name drawn over the art.
  if (stage === 4) {
    const sailed = still || !watched ? BOAT_SAILS : now;
    const [bx, by] = boatAt(LANDFALL, MOORING, sailed);
    if (seen(view, bx, by - 9)) drawBoat(ctx, bx, by, light, now, still);
    if (sailed < BOAT_SAILS || !seen(view, WREN_ASHORE.x, WREN_ASHORE.y)) return false;
    blit(ctx, wren(light), WREN_ASHORE.x, WREN_ASHORE.y);
    return true;
  }
  const reply = stage > 1;
  // Out of view to the west, it still shows as a glint on the horizon, at the edge of the view.
  const x = Math.max(WEST_LIGHT.x, view.left + 3);
  const y = Math.max(view.top + 3, Math.min(view.top + view.height - 3, WEST_LIGHT.y));
  const onScreen = x === WEST_LIGHT.x;
  if (onScreen) {
    ctx.fillStyle = "rgba(18,28,40,0.8)";
    ctx.beginPath();
    ctx.ellipse(x, y + 5, 16, 4.5, 0, Math.PI, 0);
    ctx.ellipse(x - 10, y + 6, 8, 3, 0, Math.PI, 0);
    ctx.fill();
    ctx.fillRect(x - 1, y, 3, 5);
  }
  // Wren's reply is a W, short, long, long, then dark. With reduced motion it holds steady.
  const t = ((now % REPLY_CYCLE) + REPLY_CYCLE) % REPLY_CYCLE;
  const lit = still || REPLY.some(([from, to]) => t >= from && t < to);
  const on = still ? 1 : reply ? (lit ? 1 : 0.08) : 0.55 + 0.45 * Math.sin(now / 520);
  if (onScreen && reply && lit) {
    const rock = { x: SPOT_TILES.ledge.x * TILE + 8, y: SPOT_TILES.ledge.y * TILE + 2 };
    const span = rock.x - x;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const ray = ctx.createLinearGradient(x, y, rock.x + 12, rock.y);
    ray.addColorStop(0, "rgba(255,244,200,0.75)");
    ray.addColorStop(0.55, "rgba(255,226,150,0.38)");
    ray.addColorStop(1, "rgba(255,214,130,0)");
    ctx.fillStyle = ray;
    ctx.beginPath();
    ctx.moveTo(x, y - 1.5);
    ctx.lineTo(rock.x + 12, rock.y - 11);
    ctx.lineTo(rock.x + 12, rock.y + 11);
    ctx.lineTo(x, y + 1.5);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(255,250,224,0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + 2, y);
    ctx.lineTo(rock.x, rock.y);
    ctx.stroke();
    // Water reflections along Wren's bearing, echoing the dashed line on sheet two.
    for (let i = 0; i < 5; i++) {
      const p = (i + 1) / 6;
      const sway = still ? 0 : Math.round(Math.sin(now / 260 + i * 1.4));
      ctx.fillStyle = `rgba(255,238,184,${(0.65 - p * 0.35).toFixed(2)})`;
      ctx.fillRect(Math.round(x + span * p - 3 + sway), y + 6 + (i % 2) * 2, 6 - (i >> 1), 1);
    }
    ctx.drawImage(
      radial(0, 18, "rgba(255,234,170,0.45)", "rgba(255,214,130,0)"),
      rock.x - 18,
      rock.y - 18,
    );
    ctx.restore();
  }
  const radius = reply && lit ? 22 : 10;
  ctx.globalAlpha = (reply ? 0.85 : 0.7) * on;
  ctx.drawImage(
    radial(0, radius, "rgba(255,232,164,1)", "rgba(255,226,150,0)"),
    x - radius,
    y - radius,
  );
  ctx.globalAlpha = 1;
  ctx.fillStyle = `rgba(255,248,218,${on.toFixed(2)})`;
  const core = reply && lit ? 3 : 2;
  ctx.fillRect(x - 1, y - 1, core, core);
  // Once chapter three is kept, the second light is a boat's lantern, sailing sheet three's course to wait off Gull Rock.
  if (stage === 3) {
    const [bx, by] = boatAt(BOAT_FROM, BOAT_TO, still ? BOAT_SAILS : now);
    if (seen(view, bx, by - 9)) drawBoat(ctx, bx, by, light, now, still);
  }
  // Under the reply, a second light, low on the water and moving: what chapter three brings.
  else if (onScreen && reply) {
    const [bx, by] = [Math.round(x + 18 + (still ? 0 : 8 * Math.sin(now / 2400))), y + 13];
    ctx.drawImage(radial(0, 5, "rgba(255,196,120,0.6)", "rgba(255,196,120,0)"), bx - 5, by - 5);
    ctx.fillStyle = "rgba(255,214,150,0.9)";
    ctx.fillRect(bx, by, 2, 1);
  }
  return false;
}

// Whether a sprite about 20 px across, centred at x, y, shows in the view.
function seen(
  view: { left: number; top: number; width: number; height: number },
  x: number,
  y: number,
): boolean {
  return (
    x + 20 >= view.left &&
    x - 20 <= view.left + view.width &&
    y + 20 >= view.top &&
    y - 20 <= view.top + view.height
  );
}

// Wren's name over Wren ashore, the way the island names things, in text at the device's resolution.
function nameWren(ctx: CanvasRenderingContext2D, light: Light): void {
  ctx.font = "6px monospace";
  ctx.textAlign = "center";
  ctx.fillStyle = light === "night" ? "rgba(10,18,34,0.85)" : "rgba(30,24,16,0.8)";
  ctx.fillRect(WREN_ASHORE.x - 12, WREN_ASHORE.y - 26, 24, 9);
  ctx.fillStyle = "#f4efe4";
  ctx.fillText("Wren", WREN_ASHORE.x, WREN_ASHORE.y - 19);
}

// Sheet three's course, from under the west light to just south of Gull Rock, clear of the list's card at the west edge.
const BOAT_FROM = { x: WEST_LIGHT.x + 10, y: WEST_LIGHT.y + 18 };
const BOAT_TO = { x: SPOT_TILES.ledge.x * TILE + 8, y: SPOT_TILES.ledge.y * TILE + 44 };
// The last leg, east along the strait, north of the island, to the islet's shore under the beacon, where the view
// waits for it. Low enough on the map to stay clear of the list's card, which sits over the top-left. It moors west of
// where Wren steps ashore, well clear of the wreck to the east.
const LANDFALL = { x: 12 * TILE, y: 8 * TILE + 10 };
export const MOORING = { x: 24 * TILE + 4, y: 8 * TILE + 10 };
const WREN_ASHORE = { x: 26 * TILE + 6, y: 7 * TILE + 8 };
const BOAT_SAILS = 9000;
// Where the boat is a time into a leg: still, it's where the leg ends.
function boatAt(from: Tile, to: Tile, sailed: number): readonly [number, number] {
  const p = Math.min(1, Math.max(0, sailed / BOAT_SAILS));
  const eased = p * p * (3 - 2 * p);
  return [
    Math.round(from.x + (to.x - from.x) * eased),
    Math.round(from.y + (to.y - from.y) * eased),
  ];
}
// Wren's boat, its keel at x, y, riding the swell, and its lantern's glow.
function drawBoat(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  light: Light,
  now: number,
  still: boolean,
): void {
  const image = sailboat(light);
  const top = y - image.height + 2 + (still ? 0 : Math.round(Math.sin(now / 700)));
  const left = x - (image.width >> 1);
  ctx.drawImage(radial(0, 10, "rgba(255,196,120,0.7)", "rgba(255,196,120,0)"), x - 10, top - 8);
  ctx.drawImage(image, left, top);
  // The swell along the waterline.
  ctx.fillStyle = "rgba(238,248,242,0.55)";
  ctx.fillRect(left + 2, y + 2, image.width - 4, 1);
}

// A radial gradient from its centre to its edge, baked once at its own size and drawn with its top-left corner at
// the centre less the radius, where a frame would otherwise build the same gradient again.
const radials = new Map<string, HTMLCanvasElement>();
function radial(inner: number, radius: number, from: string, to: string): HTMLCanvasElement {
  const key = `${inner}|${radius}|${from}|${to}`;
  let found = radials.get(key);
  if (!found) {
    found = document.createElement("canvas");
    found.width = radius * 2;
    found.height = radius * 2;
    const c = found.getContext("2d")!;
    const g = c.createRadialGradient(radius, radius, inner, radius, radius, radius);
    g.addColorStop(0, from);
    g.addColorStop(1, to);
    c.fillStyle = g;
    c.fillRect(0, 0, radius * 2, radius * 2);
    radials.set(key, found);
  }
  return found;
}

function drawGull(
  ctx: CanvasRenderingContext2D,
  game: Game,
  island: Island,
  light: Light,
  now: number,
  you: { x: number; y: number },
): void {
  const carried = game.shown.find((shown) => shown.step?.motion === "carried");
  const nest = SPOT_TILES.nest;
  let x = nest.x * TILE + 8;
  let y = nest.y * TILE + 2;
  let pose: "sleep" | "perch" | "fly0" | "fly1" = island.light === "night" ? "sleep" : "perch";
  const flap = Math.floor(now / 140) % 2 ? "fly1" : "fly0";
  if (carried) {
    x = carried.x;
    y = carried.y - carried.z - 10;
    pose = flap;
  } else if (now - game.gullAlert < 2600) {
    const angle = now / 380;
    x = you.x + Math.cos(angle) * 22;
    y = you.y - 26 + Math.sin(angle) * 8;
    pose = flap;
    ctx.fillStyle = "rgba(0,0,0,0.22)";
    ctx.beginPath();
    ctx.ellipse(
      you.x + Math.cos(angle) * 22,
      you.y + 6 + Math.sin(angle) * 4,
      6,
      2.5,
      0,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  } else if (island.at("nest").length === 0 || island.at("ledge").length > 0) {
    const ledge = SPOT_TILES.ledge;
    x = ledge.x * TILE + 10;
    y = ledge.y * TILE;
  }
  blit(ctx, gull(pose, light), x, y);
}

function drawEffect(
  ctx: CanvasRenderingContext2D,
  effect: Effect,
  now: number,
  light: Light,
  still: boolean,
): void {
  if (now < effect.start || now > effect.end) return;
  const t = (now - effect.start) / (effect.end - effect.start);
  const ink = light === "night" ? "rgba(210,230,255," : "rgba(255,255,255,";
  switch (effect.kind) {
    case "splash":
    case "swell":
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        const r = 3 + t * 9;
        ctx.fillStyle = `${ink}${(1 - t).toFixed(2)})`;
        ctx.fillRect(
          Math.round(effect.x + Math.cos(a) * r),
          Math.round(effect.y + Math.sin(a) * r * 0.5 - Math.sin(Math.PI * t) * 6),
          1,
          1,
        );
      }
      break;
    case "ripple":
      ctx.strokeStyle = `${ink}${(0.8 * (1 - t)).toFixed(2)})`;
      ctx.beginPath();
      ctx.ellipse(effect.x, effect.y + 3, 3 + t * 10, 1.5 + t * 4, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case "puff":
      for (let i = 0; i < 5; i++) {
        ctx.fillStyle = `rgba(120,120,130,${(0.6 * (1 - t)).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(
          effect.x + Math.sin(i * 2.1 + t * 3) * 4,
          effect.y - 4 - t * 14 - i * 2,
          2 + t * 2,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
      break;
    case "letters": {
      // The old Word breaks into its letters, which swirl round the thing as it becomes the new one.
      const letters = (effect.text ?? "").slice(0, 10).split("");
      ctx.font = "bold 6px monospace";
      ctx.textAlign = "center";
      letters.forEach((letter, i) => {
        const a = (i / letters.length) * Math.PI * 2 + t * 5;
        const r = 4 + Math.sin(Math.PI * t) * 10;
        ctx.fillStyle = `rgba(255,236,170,${(1 - t * t).toFixed(2)})`;
        ctx.fillText(letter, effect.x + Math.cos(a) * r, effect.y - 4 + Math.sin(a) * r * 0.6);
      });
      break;
    }
    case "dust":
      // Two low puffs of sand kicked out sideways.
      ctx.fillStyle = `rgba(200,190,160,${(0.7 * (1 - t)).toFixed(2)})`;
      for (const side of [-1, 1])
        ctx.fillRect(
          Math.round(effect.x + side * (3 + t * 6)),
          Math.round(effect.y + 4 - t * 2),
          2,
          1,
        );
      break;
    case "mark":
    case "nope": {
      // Where a click sends you: four corners closing in. Red, with a shake, when you can't get there.
      const nope = effect.kind === "nope";
      const r = nope || still ? 5 : Math.round(7 - t * 4);
      const x = Math.round(effect.x + (nope && !still ? Math.sin(t * 40) * 2 * (1 - t) : 0));
      ctx.fillStyle = nope
        ? `rgba(255,120,100,${(1 - t).toFixed(2)})`
        : `rgba(255,233,168,${(0.9 * (1 - t * t)).toFixed(2)})`;
      // Held still, "can't get there" is a cross, so it doesn't rest on colour alone.
      if (nope && still) {
        for (let i = -3; i <= 3; i++) {
          ctx.fillRect(x + i, Math.round(effect.y) + i, 1, 1);
          ctx.fillRect(x + i, Math.round(effect.y) - i, 1, 1);
        }
        break;
      }
      for (const dx of [-1, 1])
        for (const dy of [-1, 1]) {
          const cx = x + dx * r;
          const cy = Math.round(effect.y) + dy * r;
          ctx.fillRect(dx < 0 ? cx : cx - 1, cy, 2, 1);
          ctx.fillRect(cx, dy < 0 ? cy : cy - 1, 1, 2);
        }
      break;
    }
    case "sparkle":
    case "burst":
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const r = t * (effect.kind === "burst" ? 20 : 12);
        ctx.fillStyle = `rgba(255,240,190,${(1 - t).toFixed(2)})`;
        ctx.fillRect(
          Math.round(effect.x + Math.cos(a) * r),
          Math.round(effect.y - 4 + Math.sin(a) * r),
          1,
          1,
        );
      }
      break;
  }
}

// Night is a wash of dark blue with holes of light round anything that glows, and the lamp's sweeping light.
// Then light adds back on top: warm halos, the lamp's shaft, and fireflies at night.
let mask: HTMLCanvasElement | null = null;
function drawLight(
  ctx: CanvasRenderingContext2D,
  island: Island,
  shown: readonly Shown[],
  light: Light,
  now: number,
  still: boolean,
  view: { left: number; top: number; width: number; height: number },
): void {
  const fade = faded(now);
  const before = LIGHT_WASH[grade.from];
  const wash = LIGHT_WASH[light];
  const old = before.alpha * (1 - fade);
  const dark = Math.min(1, (old + wash.alpha * fade) / 0.22);
  const t = still ? 0 : now;
  if (dark <= 0) return;
  mask ??= document.createElement("canvas");
  const w = Math.ceil(view.width);
  const h = Math.ceil(view.height);
  if (mask.width !== w || mask.height !== h) {
    mask.width = w;
    mask.height = h;
  }
  const m = mask.getContext("2d")!;
  m.globalCompositeOperation = "source-over";
  m.clearRect(0, 0, w, h);
  m.fillStyle = before.color;
  m.globalAlpha = old;
  m.fillRect(0, 0, w, h);
  m.fillStyle = wash.color;
  m.globalAlpha = wash.alpha * fade;
  m.fillRect(0, 0, w, h);
  m.globalAlpha = 1;
  m.globalCompositeOperation = "destination-out";
  const hole = (x: number, y: number, radius: number, strength: number) => {
    m.globalAlpha = strength;
    m.drawImage(
      radial(0, radius, "rgba(0,0,0,1)", "rgba(0,0,0,0)"),
      x - view.left - radius,
      y - view.top - radius,
    );
    m.globalAlpha = 1;
  };
  const glows = (thing: Shown) => {
    const flags = kindOf(island.world, thing.word).flags;
    return flags.hot ? 46 : flags.glows ? 38 : 0;
  };
  for (const thing of shown) if (glows(thing)) hole(thing.x, thing.y - thing.z, glows(thing), 0.9);
  const lamp = { x: SPOT_TILES.lamp.x * TILE + 16, y: 24 * TILE + 6 };
  const angle = still ? -0.6 : now / 1400;
  if (island.lampLit) {
    hole(lamp.x, lamp.y, 70, 0.75);
    m.save();
    m.translate(lamp.x - view.left, lamp.y - view.top);
    m.rotate(angle);
    m.drawImage(wedge("rgba(0,0,0,0.85)", "rgba(0,0,0,0)"), 0, -34);
    m.restore();
  }
  const beacon = { x: SPOT_TILES.beacon.x * TILE + 16, y: 3 * TILE };
  if (island.beacon.lit) hole(beacon.x, beacon.y, 60, 0.85);
  ctx.drawImage(mask, view.left, view.top);

  // The light itself, added on top, so a lit lamp reads from across the island.
  ctx.globalCompositeOperation = "lighter";
  const warm = glow("255,190,100");
  const halo = (x: number, y: number, r: number, a: number) => {
    ctx.globalAlpha = a * dark;
    ctx.drawImage(warm, x - r, y - r, r * 2, r * 2);
  };
  for (const thing of shown) if (glows(thing)) halo(thing.x, thing.y - thing.z - 4, 22, 0.3);
  if (island.lampLit) {
    halo(lamp.x, lamp.y, 30, 0.5);
    ctx.save();
    ctx.translate(lamp.x, lamp.y);
    ctx.rotate(angle);
    ctx.globalAlpha = 0.32 * dark;
    ctx.drawImage(cone(), 0, -34);
    ctx.restore();
  }
  if (island.beacon.lit) halo(beacon.x, beacon.y, 36, 0.6);
  if (light === "night" || light === "lit") {
    const firefly = glow("200,255,120");
    FIREFLIES.forEach(([tx, ty], i) => {
      const x =
        tx * TILE + 8 + (t ? Math.sin(t / 1300 + i * 1.7) * 10 + Math.sin(t / 610 + i) * 3 : 0);
      const y = ty * TILE + 4 + (t ? Math.cos(t / 1700 + i * 2.3) * 6 : 0);
      if (x < view.left || y < view.top || x > view.left + w || y > view.top + h) return;
      const blink = t ? Math.max(0, Math.sin(t / 700 + i * 2.9)) : 0.7;
      ctx.globalAlpha = blink * dark * 0.7;
      ctx.drawImage(firefly, x - 7, y - 7, 14, 14);
      ctx.globalAlpha = blink * dark;
      ctx.fillStyle = "#f4ffb0";
      ctx.fillRect(Math.round(x), Math.round(y), 1, 1);
    });
  }
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
}

// The fog bank beyond the islet, in tiles and a radius in pixels: where the aimed beacon looks, and the way home.
const FOG: readonly (readonly [number, number, number])[] = [
  [39, 2, 40],
  [42, 4, 48],
  [38, 6, 34],
  [42, 8, 40],
  [40, 10, 30],
  [43, 1, 36],
];

// How far the morning has come in, eased, 0 to 1. Reduced motion shows where it ends.
function sunrise(light: Light, now: number, still: boolean): number {
  if (light !== "morning") return 0;
  const t = still ? 1 : faded(now);
  return t * t * (3 - 2 * t);
}

// The fog sits all night, lies under the night wash, and lifts and drifts off east as the morning comes in.
function drawFog(ctx: CanvasRenderingContext2D, light: Light, now: number, still: boolean): void {
  const lift = sunrise(light, now, still);
  if (lift >= 1) return;
  const puff = glow("228,233,240");
  FOG.forEach(([tx, ty, r], i) => {
    const drift = still ? 0 : Math.sin(now / 2600 + i * 1.9) * 4;
    const x = tx * TILE + drift + lift * 70;
    const y = ty * TILE - lift * 30;
    ctx.globalAlpha = 0.55 * (1 - lift);
    ctx.drawImage(puff, x - r, y - r, r * 2, r * 2);
  });
  ctx.globalAlpha = 1;
}

// A guiding beacon in the morning draws its line of light out across the sea, toward where the fog was.
function drawBeam(
  ctx: CanvasRenderingContext2D,
  island: Island,
  light: Light,
  now: number,
  still: boolean,
): void {
  if (!island.beacon.guiding || light !== "morning") return;
  const length = 30 + 280 * sunrise(light, now, still);
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  ctx.translate(SPOT_TILES.beacon.x * TILE + 22, 2 * TILE + 8);
  ctx.rotate(-0.18);
  const ray = ctx.createLinearGradient(0, 0, length, 0);
  ray.addColorStop(0, "rgba(255,226,150,0.55)");
  ray.addColorStop(0.6, "rgba(255,214,130,0.25)");
  ray.addColorStop(1, "rgba(255,214,130,0)");
  ctx.fillStyle = ray;
  ctx.beginPath();
  ctx.moveTo(0, -2);
  ctx.lineTo(length, -9);
  ctx.lineTo(length, 9);
  ctx.lineTo(0, 2);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// Where fireflies hang at night, in tiles: the yard's long grass, the old garden, the islet, the south meadow.
const FIREFLIES: readonly (readonly [number, number])[] = [
  [17, 14],
  [20, 13],
  [23, 16],
  [26, 15],
  [29, 14],
  [19, 17],
  [27, 26],
  [31, 27],
  [29, 29],
  [33, 25],
  [26, 4],
  [32, 4],
  [21, 28],
  [24, 25],
];

// The lamp's shaft, and the hole it cuts in the night: a wedge 220 long fading with distance, baked once each.
const wedges = new Map<string, HTMLCanvasElement>();
function wedge(...stops: string[]): HTMLCanvasElement {
  const key = stops.join("|");
  let found = wedges.get(key);
  if (found) return found;
  found = document.createElement("canvas");
  found.width = 220;
  found.height = 68;
  const c = found.getContext("2d")!;
  const g = c.createLinearGradient(0, 0, 220, 0);
  stops.forEach((stop, i) => g.addColorStop(i / (stops.length - 1), stop));
  c.fillStyle = g;
  c.beginPath();
  c.moveTo(0, 34);
  c.lineTo(220, 0);
  c.lineTo(220, 68);
  c.closePath();
  c.fill();
  wedges.set(key, found);
  return found;
}
const cone = () => wedge("rgba(255,214,140,0.9)", "rgba(255,200,120,0.3)", "rgba(255,200,120,0)");

// Fish shadows under open water, in pixels. They dart on when the visitor comes near.
const FISH = [
  { x: 48, y: 464, rx: 36, ry: 10, v: 0.0007, a: 0 },
  { x: 128, y: 352, rx: 24, ry: 6, v: -0.0009, a: 2 },
  { x: 352, y: 152, rx: 60, ry: 6, v: 0.0005, a: 4 },
  { x: 600, y: 504, rx: 40, ry: 5, v: -0.0006, a: 1 },
];
let fishAt = 0;
function drawFish(ctx: CanvasRenderingContext2D, now: number, you: { x: number; y: number }): void {
  const dt = now && fishAt ? Math.min(64, now - fishAt) : 0;
  fishAt = now;
  ctx.fillStyle = "rgba(2,14,30,0.5)";
  for (const f of FISH) {
    const x = Math.round(f.x + Math.cos(f.a) * f.rx);
    const y = Math.round(f.y + Math.sin(f.a) * f.ry);
    f.a += dt * f.v * (Math.hypot(x - you.x, y - you.y) < 56 ? 5 : 1);
    const dir = -Math.sin(f.a) * f.v >= 0 ? 1 : -1;
    ctx.fillRect(x - 2, y, 5, 2);
    ctx.fillRect(x - dir * 3, y, 1, 1);
    ctx.fillRect(x - dir * 4, y - 1, 1, 4);
  }
}

// How far the current light has faded in over the last one, 0 to 1.
let grade: { from: Light; to: Light | null; at: number; state: TerrainState | null } = {
  from: "night",
  to: null,
  at: 0,
  state: null,
};
// The opening scene draws before the island's lines arrive. Forgetting its light lets the first real frame cut to the
// island's own light instead of fading in from night.
export function restLight(): void {
  grade = { from: "night", to: null, at: 0, state: null };
}
// Whether a new light is still fading in over the last one.
export function lightSettling(now: number): boolean {
  return grade.to !== null && faded(now) < 1;
}

// The light the island turns to next, with its terrain then, or null in the last light: the lamp lights the night;
// the sun brings a grey dawn, or morning if the beacon guides; a guiding beacon turns the grey to morning.
export function nextLight(island: Island, barrelBurst: boolean): [Light, TerrainState] | null {
  const { gateOpen, lampLit, beacon } = island;
  const now = { gateOpen, barrelBurst, lampLit, beacon };
  const guiding = { ...now, beacon: { lit: true, aimed: true } };
  if (island.sunUp) return beacon.guiding ? null : ["morning", guiding];
  return lampLit ? [beacon.guiding ? "morning" : "grey", now] : ["lit", { ...now, lampLit: true }];
}

function faded(now: number): number {
  return Math.min(1, Math.max(0, (now - grade.at) / (grade.to === "morning" ? 3200 : 1200)));
}

// Lays the part in view of a whole-island picture over the frame.
function fadeOver(
  ctx: CanvasRenderingContext2D,
  image: HTMLCanvasElement,
  alpha: number,
  seen: { x: number; y: number; w: number; h: number },
): void {
  ctx.globalAlpha = alpha;
  ctx.drawImage(image, seen.x, seen.y, seen.w, seen.h, seen.x, seen.y, seen.w, seen.h);
  ctx.globalAlpha = 1;
}

// A label's width with its margin, in the labels' font, measured once per text.
const widths = new Map<string, number>();
function textWidth(ctx: CanvasRenderingContext2D, text: string): number {
  let w = widths.get(text);
  if (w === undefined) {
    w = Math.ceil(ctx.measureText(text).width) + 6;
    if (widths.size > 500) widths.clear();
    widths.set(text, w);
  }
  return w;
}

function drawLabels(
  ctx: CanvasRenderingContext2D,
  game: Game,
  all: boolean,
  focus: number | null,
  light: Light,
  now: number,
  drop: { text: string; x: number; y: number } | null,
  drawn: (x0: number, y0: number, x1: number, y1: number) => void,
): void {
  ctx.font = "6px monospace";
  ctx.textAlign = "center";
  const labels = game.shown
    .filter((shown) => all || shown.line === focus)
    .map((shown) => {
      const text = `${shown.line} ${shown.word}`;
      const w = textWidth(ctx, text);
      return {
        line: shown.line,
        text,
        w,
        x: Math.round(shown.x),
        y: Math.round(shown.y - shown.z - 16),
      };
    })
    // The pointed-at label keeps its place; the rest, nearest the front first, step up until each one is clear.
    .sort((a, b) => Number(b.line === focus) - Number(a.line === focus) || b.y - a.y);
  if (drop) labels.unshift({ ...drop, line: -1, w: textWidth(ctx, drop.text) });
  const placed: typeof labels = [];
  for (const label of labels) {
    const hits = (other: (typeof labels)[number]) =>
      Math.abs(other.x - label.x) * 2 < other.w + label.w && Math.abs(other.y - label.y) < 10;
    while (placed.some(hits)) label.y -= 10;
    placed.push(label);
  }
  for (const { line, text, w, x, y } of placed.reverse()) {
    drawn(x - w / 2, y - 6, x + w / 2, y + 8);
    ctx.fillStyle = light === "night" ? "rgba(10,18,34,0.85)" : "rgba(30,24,16,0.8)";
    ctx.fillRect(x - w / 2, y - 6, w, 9);
    ctx.fillStyle = line === focus ? "#ffe9a8" : "#f4efe4";
    ctx.fillText(text, x, y + 1);
    if (line === focus) {
      const bob = Math.floor(now / 300) % 2;
      ctx.fillRect(x - 2, y + 4 + bob, 5, 1);
      ctx.fillRect(x - 1, y + 5 + bob, 3, 1);
      ctx.fillRect(x, y + 6 + bob, 1, 1);
    }
  }
}

// The sky's line hangs in the top corner, whatever it says.
function drawSky(
  ctx: CanvasRenderingContext2D,
  world: World,
  island: Island,
  light: Light,
  width: number,
  now: number,
  still: boolean,
): void {
  const sky = island.line(LINES.sky);
  if (!sky) return;
  const kind = kindOf(world, sky.word);
  const image = sprite(kind.art, light);
  const x = width - 26;
  // The first sun climbs out of the sea as the dawn fades in.
  const night = grade.from === "night" || grade.from === "lit";
  const day = light === "grey" || light === "morning";
  const rise = !still && night && day ? (1 - faded(now)) ** 2 * 28 : 0;
  const y = 22 + (still ? 0 : Math.sin(now / 1800)) + rise;
  const from = light === "morning" ? "rgba(255,220,140,0.55)" : "rgba(220,230,255,0.35)";
  ctx.drawImage(radial(2, 22, from, "rgba(0,0,0,0)"), x - 22, y - 22);
  ctx.drawImage(image, Math.round(x - image.width / 2), Math.round(y - image.height / 2));
}

// A chain step off screen gets a small arrow at the edge pointing at it.
function drawOffscreen(
  ctx: CanvasRenderingContext2D,
  shown: readonly Shown[],
  left: number,
  top: number,
  width: number,
  height: number,
  now: number,
  drawn: (x0: number, y0: number, x1: number, y1: number) => void,
): void {
  for (const s of shown) {
    if (!s.step) continue;
    const x = s.x - left;
    const y = s.y - top;
    if (x >= 0 && x <= width && y >= 0 && y <= height) continue;
    const cx = Math.max(8, Math.min(width - 8, x));
    const cy = Math.max(8, Math.min(height - 8, y));
    drawn(left + cx - 6, top + cy - 6, left + cx + 6, top + cy + 6);
    const a = Math.atan2(y - cy, x - cx);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(a);
    ctx.fillStyle = `rgba(255,233,168,${0.6 + 0.4 * Math.sin(now / 120)})`;
    ctx.beginPath();
    ctx.moveTo(5, 0);
    ctx.lineTo(-3, -4);
    ctx.lineTo(-3, 4);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

// The view's top-left corner in world pixels. Cards over a touch screen's top cover `inset`: the view may run that far
// past the map's top edge, and centres the camera in what shows below them.
function viewOrigin(camera: { x: number; y: number }, width: number, height: number, inset = 0) {
  return {
    left: Math.round(Math.max(0, Math.min(WIDTH * TILE - width, camera.x - width / 2))),
    top: Math.round(
      Math.max(-inset, Math.min(HEIGHT * TILE - height, camera.y - (height + inset) / 2)),
    ),
  };
}

// The tile and the world point under a device pixel of a view `canvas` device pixels in size.
export function tileAt(
  x: number,
  y: number,
  frame: { camera: { x: number; y: number }; scale: number; inset?: number },
  canvas: { readonly width: number; readonly height: number },
): Tile {
  const { left, top } = viewOrigin(
    frame.camera,
    canvas.width / frame.scale,
    canvas.height / frame.scale,
    frame.inset,
  );
  return {
    x: Math.floor((x / frame.scale + left) / TILE),
    y: Math.floor((y / frame.scale + top) / TILE),
  };
}

export function worldPoint(
  x: number,
  y: number,
  frame: { camera: { x: number; y: number }; scale: number; inset?: number },
  canvas: { readonly width: number; readonly height: number },
): { x: number; y: number } {
  const { left, top } = viewOrigin(
    frame.camera,
    canvas.width / frame.scale,
    canvas.height / frame.scale,
    frame.inset,
  );
  return { x: x / frame.scale + left, y: y / frame.scale + top };
}
