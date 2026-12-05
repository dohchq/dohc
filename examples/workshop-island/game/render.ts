import {
  LIGHT_WASH,
  drawWater,
  gull,
  keeper,
  pennant,
  sprite,
  terrain,
  visitor,
  type Facing,
} from "./art.ts";
import { bottles } from "./bottles.ts";
import type { Game } from "./game.ts";
import { HEIGHT, SPOT_TILES, TILE, WIDTH, type Tile } from "./map.ts";
import type { Island, Light } from "./progress.ts";
import type { Shown, Step } from "./scene.ts";
import { LINES, kindOf, type Region, type World } from "./world.ts";

// Where an unwritten bottle bobs, in sight of each region's shore.
const OFFSHORE: Readonly<Record<Region, Tile>> = {
  south: { x: 8, y: 28 },
  yard: { x: 38, y: 11 },
  islet: { x: 35, y: 6 },
};

export interface Effect {
  readonly kind: "splash" | "ripple" | "puff" | "letters" | "sparkle" | "swell" | "burst";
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
  readonly camera: { readonly x: number; readonly y: number };
  readonly scale: number;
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
  switch (step.motion) {
    case "toss":
    case "fall":
      return step.write.kind === "move" && /stream|bay|strait/.test(step.write.to)
        ? [at(step.to, "splash", end, 500)]
        : [];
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

// One frame of the island, drawn at an integer scale so every pixel stays crisp.
export function draw(ctx: CanvasRenderingContext2D, frame: Frame): void {
  const { game, island, scale, camera } = frame;
  const now = game.now;
  const light = island.light;
  const width = ctx.canvas.width / scale;
  const height = ctx.canvas.height / scale;
  const left = Math.round(Math.max(0, Math.min(WIDTH * TILE - width, camera.x - width / 2)));
  const top = Math.round(Math.max(0, Math.min(HEIGHT * TILE - height, camera.y - height / 2)));
  ctx.imageSmoothingEnabled = false;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#0b1626";
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(scale, 0, 0, scale, -left * scale, -top * scale);

  const view = {
    x: Math.floor(left / TILE),
    y: Math.floor(top / TILE),
    w: Math.ceil(width / TILE) + 1,
    h: Math.ceil(height / TILE) + 1,
  };
  drawWater(ctx, light, frame.reducedMotion ? 0 : now, view);
  for (const shown of game.shown) if (shown.under) drawThing(ctx, game.world, shown, light, now);
  const state = {
    gateOpen: island.gateOpen,
    barrelBurst: frame.barrelBurst,
    lampLit: island.lampLit,
    beacon: { lit: island.beacon.lit, aimed: island.beacon.aimed },
  };
  ctx.drawImage(terrain(light, state), 0, 0);
  const flag = pennant((Math.floor(now / 260) % 3) as 0 | 1 | 2, light);
  ctx.drawImage(flag, 4 * TILE, 22 * TILE - 6);
  ctx.drawImage(flag, 16 * TILE, 23 * TILE - 8);

  // Things, the keeper, and the visitor, back to front.
  const v = game.visitor;
  const you = game.visitorPoint(now);
  const walking = game.moving || v.crossing !== null;
  const bodies: { y: number; paint: () => void }[] = [];
  for (const shown of game.shown) {
    if (shown.under || shown.where === "pack") continue;
    bodies.push({ y: shown.y, paint: () => drawThing(ctx, game.world, shown, light, now) });
  }
  const k = frame.keeper;
  if (k.alpha > 0)
    bodies.push({
      y: k.y,
      paint: () => {
        ctx.globalAlpha = k.alpha;
        blit(ctx, keeper(k.facing, k.step, k.pose, light), k.x, k.y - 4);
        ctx.globalAlpha = 1;
      },
    });
  // Until the first press, the visitor is still in the barrel.
  if (frame.barrelBurst)
    bodies.push({
      y: you.y,
      paint: () => {
        const look = island.line(LINES.visitor)?.word ?? "visitor";
        const kind = kindOf(game.world, look);
        const bob = walking && Math.floor(now / 110) % 2 ? -1 : 0;
        if (v.swimming) {
          ctx.globalAlpha = 0.85;
          blit(ctx, visitor(v.facing, 0, light), you.x, you.y + 4, 0.6);
          ctx.globalAlpha = 1;
          return;
        }
        const body =
          kind.name === "visitor"
            ? visitor(v.facing, walking && Math.floor(now / 110) % 2 ? 1 : 0, light)
            : sprite(kind.art, light);
        blit(ctx, body, you.x, you.y - 4 + bob);
        for (const shown of game.shown)
          if (shown.where === "pack")
            drawThing(ctx, game.world, { ...shown, x: you.x, y: you.y, z: 14 - bob }, light, now);
      },
    });
  bodies.sort((a, b) => a.y - b.y);
  for (const body of bodies) body.paint();

  const shelf = bottles(island);
  if (shelf.message && !shelf.open) {
    const at = OFFSHORE[island.region];
    const bob = frame.reducedMotion ? 0 : Math.round(Math.sin(now / 380) * 1.5);
    blit(ctx, sprite("bottle", light), at.x * TILE + 8, at.y * TILE + 8 + bob);
  }
  drawGull(ctx, game, island, light, now, you);
  for (const effect of frame.effects) drawEffect(ctx, effect, now, light);
  drawLight(ctx, island, game.shown, light, now, frame.reducedMotion, { left, top, width, height });
  // What E or R would act on wears its line number, so the keyboard and the ledger always agree.
  const focus = !frame.barrelBurst
    ? null
    : game.heldThing()
      ? (game.boatInReach()?.line ?? null)
      : (game.hover ?? game.reachableLine());
  if (frame.labels || focus !== null) drawLabels(ctx, game, frame.labels, focus, light, now);

  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawSky(ctx, game.world, island, light, width, now);
  drawOffscreen(ctx, game.shown, left, top, width, height, now);
}

function blit(
  ctx: CanvasRenderingContext2D,
  image: HTMLCanvasElement,
  x: number,
  y: number,
  squash = 1,
): void {
  const w = image.width;
  const h = image.height * squash;
  ctx.drawImage(image, Math.round(x - w / 2), Math.round(y - h + 6), w, h);
}

function drawThing(
  ctx: CanvasRenderingContext2D,
  world: World,
  shown: Shown,
  light: Light,
  now: number,
): void {
  const kind = kindOf(world, shown.word);
  const image = sprite(kind.art, light);
  const floating = /^(stream|bay|strait-\d)$/.test(shown.where) && !shown.step;
  const bob = floating ? Math.round(Math.sin(now / 420 + shown.line) * 1) : 0;
  if (shown.z > 1) {
    ctx.fillStyle = "rgba(0,0,0,0.25)";
    ctx.beginPath();
    ctx.ellipse(shown.x, shown.y + 5, 5, 2, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = shown.under ? 0.42 * shown.alpha : shown.alpha;
  blit(ctx, image, shown.x, shown.y - shown.z + bob);
  ctx.globalAlpha = 1;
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
    case "sparkle":
    case "burst":
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const r = t * 12;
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
  const wash = LIGHT_WASH[light];
  if (wash.alpha <= 0) return;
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
  m.fillStyle = wash.color;
  m.globalAlpha = wash.alpha;
  m.fillRect(0, 0, w, h);
  m.globalAlpha = 1;
  m.globalCompositeOperation = "destination-out";
  const hole = (x: number, y: number, radius: number, strength: number) => {
    const g = m.createRadialGradient(
      x - view.left,
      y - view.top,
      0,
      x - view.left,
      y - view.top,
      radius,
    );
    g.addColorStop(0, `rgba(0,0,0,${strength})`);
    g.addColorStop(1, "rgba(0,0,0,0)");
    m.fillStyle = g;
    m.fillRect(x - view.left - radius, y - view.top - radius, radius * 2, radius * 2);
  };
  for (const thing of shown) {
    const kind = kindOf(island.world, thing.word);
    if (kind.flags.glows || kind.flags.hot)
      hole(thing.x, thing.y - thing.z, kind.flags.hot ? 46 : 38, 0.9);
  }
  if (island.lampLit) {
    const lamp = { x: SPOT_TILES.lamp.x * TILE + 16, y: 24 * TILE + 6 };
    hole(lamp.x, lamp.y, 70, 0.75);
    const angle = still ? -0.6 : now / 1400;
    m.save();
    m.translate(lamp.x - view.left, lamp.y - view.top);
    m.rotate(angle);
    const sweep = m.createLinearGradient(0, 0, 220, 0);
    sweep.addColorStop(0, "rgba(0,0,0,0.85)");
    sweep.addColorStop(1, "rgba(0,0,0,0)");
    m.fillStyle = sweep;
    m.beginPath();
    m.moveTo(0, 0);
    m.lineTo(220, -34);
    m.lineTo(220, 34);
    m.closePath();
    m.fill();
    m.restore();
  }
  if (island.beacon.lit) hole(SPOT_TILES.beacon.x * TILE + 16, 3 * TILE, 60, 0.85);
  ctx.drawImage(mask, view.left, view.top);
}

function drawLabels(
  ctx: CanvasRenderingContext2D,
  game: Game,
  all: boolean,
  focus: number | null,
  light: Light,
  now: number,
): void {
  ctx.font = "6px monospace";
  ctx.textAlign = "center";
  for (const shown of game.shown) {
    if (!all && shown.line !== focus) continue;
    const text = `${shown.line} ${shown.word}`;
    const w = Math.ceil(ctx.measureText(text).width) + 6;
    const x = Math.round(shown.x);
    const y = Math.round(shown.y - shown.z - 16);
    ctx.fillStyle = light === "night" ? "rgba(10,18,34,0.85)" : "rgba(30,24,16,0.8)";
    ctx.fillRect(x - w / 2, y - 6, w, 9);
    ctx.fillStyle = shown.line === focus ? "#ffe9a8" : "#f4efe4";
    ctx.fillText(text, x, y + 1);
    if (shown.line === focus) {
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
): void {
  const sky = island.line(LINES.sky);
  if (!sky) return;
  const kind = kindOf(world, sky.word);
  const image = sprite(kind.art, light);
  const x = width - 26;
  const y = 22 + Math.sin(now / 1800) * 1;
  const glow = ctx.createRadialGradient(x, y, 2, x, y, 22);
  glow.addColorStop(0, light === "morning" ? "rgba(255,220,140,0.55)" : "rgba(220,230,255,0.35)");
  glow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(x - 22, y - 22, 44, 44);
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
): void {
  for (const s of shown) {
    if (!s.step) continue;
    const x = s.x - left;
    const y = s.y - top;
    if (x >= 0 && x <= width && y >= 0 && y <= height) continue;
    const cx = Math.max(8, Math.min(width - 8, x));
    const cy = Math.max(8, Math.min(height - 8, y));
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

export function tileAt(
  x: number,
  y: number,
  frame: { camera: { x: number; y: number }; scale: number },
  canvas: HTMLCanvasElement,
): Tile {
  const width = canvas.width / frame.scale;
  const height = canvas.height / frame.scale;
  const left = Math.round(Math.max(0, Math.min(WIDTH * TILE - width, frame.camera.x - width / 2)));
  const top = Math.round(
    Math.max(0, Math.min(HEIGHT * TILE - height, frame.camera.y - height / 2)),
  );
  return {
    x: Math.floor((x / frame.scale + left) / TILE),
    y: Math.floor((y / frame.scale + top) / TILE),
  };
}

export function worldPoint(
  x: number,
  y: number,
  frame: { camera: { x: number; y: number }; scale: number },
  canvas: HTMLCanvasElement,
): { x: number; y: number } {
  const width = canvas.width / frame.scale;
  const height = canvas.height / frame.scale;
  const left = Math.round(Math.max(0, Math.min(WIDTH * TILE - width, frame.camera.x - width / 2)));
  const top = Math.round(
    Math.max(0, Math.min(HEIGHT * TILE - height, frame.camera.y - height / 2)),
  );
  return { x: x / frame.scale + left, y: y / frame.scale + top };
}
