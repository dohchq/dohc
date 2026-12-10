// The island's pixel art, drawn from code: palettes for each light, word sprites, the actors, terrain, and water.
// Nothing touches the DOM until a function is called, and every result is cached.

import { GATE_TILE, HEIGHT, SPOT_TILES, TILE, WIDTH, at, type Tile } from "./map.ts";
import type { Light } from "./progress.ts";
import { PALETTE_LETTERS, type Art, type ArtName } from "./world.ts";

export type Facing = "up" | "down" | "left" | "right";

export interface TerrainState {
  readonly gateOpen: boolean;
  readonly barrelBurst: boolean;
  readonly lampLit: boolean;
  readonly beacon: { readonly lit: boolean; readonly aimed: boolean };
}

// The renderer lays this over the scene and cuts holes in it round anything that glows.
export const LIGHT_WASH: Readonly<
  Record<Light, { readonly color: string; readonly alpha: number }>
> = {
  night: { color: "#060b24", alpha: 0.36 },
  lit: { color: "#120c2a", alpha: 0.22 },
  grey: { color: "#d3d8de", alpha: 0.16 },
  morning: { color: "#ffcf7a", alpha: 0 },
};

// ---------------------------------------------------------------------------------------------------------------
// Colour. One base value per key; each light shifts every value the same way, so all art works in every light.

const BASE: Readonly<Record<string, string>> = {
  // The sixteen palette letters a taught word can use.
  k: "#1b1626",
  w: "#f6f1e3",
  s: "#bab3a6",
  d: "#6b6662",
  b: "#704832",
  t: "#cc9f64",
  r: "#d14c3c",
  o: "#ee8b3b",
  y: "#f9d85f",
  g: "#80b24c",
  e: "#3c6c3d",
  c: "#98d6e4",
  u: "#4282c4",
  n: "#2b365d",
  p: "#f2b69d",
  v: "#8f60b2",
  // Shades only the built-in art uses.
  R: "#93302a",
  W: "#d6cebd",
  T: "#a27545",
  B: "#4a2e1f",
  S: "#8f8980",
  D: "#4d4945",
  Y: "#fff7cc",
  O: "#ffb64c",
  G: "#2a2a3c",
  C: "#6c97ad",
  N: "#1b2242",
  F: "#eef8f2",
  Q: "#2e5566",
  Z: "#ffdc8e",
  H: "#000000",
  // Ground.
  sandHi: "#efdeac",
  sand: "#e2c78f",
  sandLo: "#cdb07a",
  damp: "#c4a876",
  wet: "#ab9169",
  wetDark: "#8b7556",
  grassHi: "#a6cb60",
  grass: "#86b24c",
  grassLo: "#6a9b3f",
  grassDeep: "#4d7b34",
  pathHi: "#dcbf88",
  path: "#c8a571",
  pathLo: "#a8865b",
  rockHi: "#b0a89b",
  rock: "#8c857b",
  rockLo: "#716a62",
  rockFace: "#5a554f",
  rockDeep: "#3f3b38",
  floor: "#b07f4b",
  floorHi: "#c6955e",
  floorLo: "#8d6238",
  // Water: deep, mid, shallow, and shoal for each body, and foam.
  seaDeep: "#1c5574",
  sea: "#256a8a",
  seaShallow: "#3a8aa2",
  seaShoal: "#62adb6",
  bayDeep: "#1f6276",
  bay: "#2a7a8a",
  bayShallow: "#449ba2",
  bayShoal: "#6fbcb6",
  straitDeep: "#1a4f72",
  strait: "#22648a",
  straitShallow: "#3884a2",
  straitShoal: "#5ea8b6",
  streamDeep: "#2f7f9c",
  stream: "#3a90aa",
  streamShallow: "#55a8b6",
  streamShoal: "#7ec4c2",
  foam: "#e8f5f0",
  foamDim: "#a9d2d4",
};

// Lamp light, fire, and gold keep most of their colour in the dark.
const EMISSIVE = new Set(["y", "o", "Y", "O", "Z"]);
// Keys drawn part-transparent.
const ALPHA: Readonly<Record<string, number>> = { Q: 0.55, Z: 0.3, H: 0.26 };

type Rgb = readonly [number, number, number];

function hexRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

function rgbHex(rgb: Rgb): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${((1 << 24) | (c(rgb[0]) << 16) | (c(rgb[1]) << 8) | c(rgb[2])).toString(16).slice(1)}`;
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function saturate(rgb: Rgb, k: number): Rgb {
  const lum = rgb[0] * 0.3 + rgb[1] * 0.59 + rgb[2] * 0.11;
  return [lum + (rgb[0] - lum) * k, lum + (rgb[1] - lum) * k, lum + (rgb[2] - lum) * k];
}

function shifted(rgb: Rgb, light: Light): Rgb {
  switch (light) {
    case "night": {
      // Moonlight: cool, a little desaturated, blacks lifted to navy so shapes still read.
      const [r, g, b] = saturate(rgb, 0.58);
      const c = (v: number) => 96 + (v - 96) * 1.16;
      return [c(r * 0.5 + 8), c(g * 0.6 + 14), c(b * 0.9 + 40)];
    }
    case "lit": {
      // The lamp is burning: still night, but warmer and a touch brighter.
      const [r, g, b] = saturate(rgb, 0.72);
      return [r * 0.72 + 26, g * 0.64 + 16, b * 0.7 + 30];
    }
    case "grey": {
      // An early sun behind fog: pale, flat, low contrast.
      const fog: Rgb = [186, 192, 199];
      const [r, g, b] = mix(saturate(rgb, 0.42), fog, 0.4);
      return [r + 6, g + 6, b + 8];
    }
    case "morning": {
      // Soft gold from the east.
      const [r, g, b] = saturate(rgb, 0.96);
      return [r * 1.02 + 14, g * 0.97 + 10, b * 0.88 + 8];
    }
  }
}

function lightRgb(key: string, light: Light): Rgb {
  const base = hexRgb(BASE[key] ?? "#ff00ff");
  const out = shifted(base, light);
  if (!EMISSIVE.has(key)) return out;
  const keep = light === "night" ? 0.78 : light === "lit" ? 0.88 : light === "grey" ? 0.55 : 1;
  return mix(out, base, keep);
}

const paletteCache = new Map<Light, Readonly<Record<string, string>>>();

export function palette(light: Light): Readonly<Record<string, string>> {
  let found = paletteCache.get(light);
  if (!found) {
    const out: Record<string, string> = {};
    for (const letter of PALETTE_LETTERS) out[letter] = rgbHex(lightRgb(letter, light));
    found = Object.freeze(out);
    paletteCache.set(light, found);
  }
  return found;
}

// Every key as [r, g, b, a] for one light, indexed like KEYS.
const KEYS: readonly string[] = ["", ...Object.keys(BASE)];
const KEY_INDEX = new Map(KEYS.map((key, index) => [key, index]));
const rgbaCache = new Map<Light, Uint8ClampedArray>();

function rgbaTable(light: Light): Uint8ClampedArray {
  let table = rgbaCache.get(light);
  if (!table) {
    table = new Uint8ClampedArray(KEYS.length * 4);
    for (let i = 1; i < KEYS.length; i++) {
      const key = KEYS[i]!;
      const rgb =
        key === "H" ? hexRgb(light === "morning" ? "#5a3020" : "#000814") : lightRgb(key, light);
      table.set([rgb[0], rgb[1], rgb[2], Math.round((ALPHA[key] ?? 1) * 255)], i * 4);
    }
    rgbaCache.set(light, table);
  }
  return table;
}

// The same table, one 32-bit word per key, for writing a whole pixel at once.
function rgbaWords(light: Light): Uint32Array {
  const table = rgbaTable(light);
  return new Uint32Array(table.buffer, table.byteOffset, KEYS.length);
}

function keyIndex(key: string): number {
  const index = KEY_INDEX.get(key);
  if (index === undefined) throw new Error(`No colour called ${key}.`);
  return index;
}

// ---------------------------------------------------------------------------------------------------------------
// Seeded noise, so nothing shimmers between frames or reloads.

function hash(x: number, y: number, seed: number): number {
  let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  n ^= n >>> 16;
  return (n >>> 0) / 4294967296;
}

function noise(x: number, y: number, scale: number, seed: number): number {
  const fx = x / scale;
  const fy = y / scale;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const a = hash(ix, iy, seed);
  const b = hash(ix + 1, iy, seed);
  const c = hash(ix, iy + 1, seed);
  const d = hash(ix + 1, iy + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

function context(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D canvas.");
  return ctx;
}

// ---------------------------------------------------------------------------------------------------------------
// Sprites: rows of colour keys, "." clear, baked with a 1 px ink outline into an (w + 2) x (h + 2) canvas.

function bakeRows(rows: readonly string[], light: Light, outline = true): HTMLCanvasElement {
  const h = rows.length;
  const w = Math.max(...rows.map((row) => row.length));
  const canvas = makeCanvas(w + 2, h + 2);
  const ctx = context(canvas);
  const image = ctx.createImageData(w + 2, h + 2);
  const data = image.data;
  const table = rgbaTable(light);
  const ink = keyIndex("k");
  const cell = (x: number, y: number) => {
    const ch = rows[y]?.[x];
    return ch === undefined || ch === "." ? 0 : (KEY_INDEX.get(ch) ?? 0);
  };
  const solid = (x: number, y: number) => {
    const i = cell(x, y);
    return i !== 0 && !(KEYS[i]! in ALPHA);
  };
  for (let y = -1; y <= h; y++)
    for (let x = -1; x <= w; x++) {
      let i = cell(x, y);
      if (
        i === 0 &&
        outline &&
        (solid(x - 1, y) || solid(x + 1, y) || solid(x, y - 1) || solid(x, y + 1))
      )
        i = ink;
      if (i === 0) continue;
      const o = ((y + 1) * (w + 2) + x + 1) * 4;
      data[o] = table[i * 4]!;
      data[o + 1] = table[i * 4 + 1]!;
      data[o + 2] = table[i * 4 + 2]!;
      data[o + 3] = table[i * 4 + 3]!;
    }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

const flipRows = (rows: readonly string[]) => rows.map((row) => [...row].reverse().join(""));

// A small mutable pixel grid for art that is easier to compute than to type.
class Pix {
  readonly w: number;
  readonly h: number;
  readonly cells: string[];
  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.cells = new Array<string>(w * h).fill(".");
  }
  get(x: number, y: number): string {
    return x < 0 || y < 0 || x >= this.w || y >= this.h ? "." : this.cells[y * this.w + x]!;
  }
  set(x: number, y: number, key: string): void {
    if (x >= 0 && y >= 0 && x < this.w && y < this.h)
      this.cells[Math.round(y) * this.w + Math.round(x)] = key;
  }
  rows(): string[] {
    const out: string[] = [];
    for (let y = 0; y < this.h; y++)
      out.push(this.cells.slice(y * this.w, y * this.w + this.w).join(""));
    return out;
  }
}

function fromRows(rows: readonly string[]): Pix {
  const pix = new Pix(Math.max(...rows.map((row) => row.length)), rows.length);
  rows.forEach((row, y) => [...row].forEach((ch, x) => pix.set(x, y, ch)));
  return pix;
}

function disc(cx: number, cy: number, r: number): string[] {
  const rows: string[] = [];
  for (let y = 0; y < 16; y++) {
    let row = "";
    for (let x = 0; x < 16; x++)
      row += (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r ? "#" : ".";
    rows.push(row);
  }
  return rows;
}

function moonRows(): string[] {
  const out = disc(8, 8, 6.6).map((row) => [...row]);
  const bite = disc(11.2, 5.6, 5.4);
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      if (out[y]![x] !== "#") continue;
      if (bite[y]![x] === "#") out[y]![x] = ".";
      else {
        const edge = (x + 0.5 - 11.2) ** 2 + (y + 0.5 - 5.6) ** 2 < 6.8 ** 2;
        out[y]![x] = edge ? "c" : "w";
      }
    }
  for (const [x, y] of [
    [4, 9],
    [6, 12],
    [3, 6],
  ] as const)
    if (out[y]![x] === "w") out[y]![x] = "s";
  if (out[7]![3] === "w") out[7]![3] = "W";
  return out.map((row) => row.join(""));
}

function sunRows(): string[] {
  const out = Array.from({ length: 16 }, () => [..."................"]);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    for (let r = 5.9; r < (i % 2 ? 7.4 : 8.2); r += 0.5) {
      const x = Math.floor(8 + Math.cos(a) * r);
      const y = Math.floor(8 + Math.sin(a) * r);
      if (x >= 0 && y >= 0 && x < 16 && y < 16) out[y]![x] = "o";
    }
  }
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const d = Math.hypot(x + 0.5 - 8, y + 0.5 - 8);
      if (d <= 4.7) out[y]![x] = d < 2.2 && x < 8 && y < 8 ? "Y" : d > 3.9 ? "o" : "y";
    }
  out[5]![6] = "w";
  return out.map((row) => row.join(""));
}

// Each built-in word, 16 x 16, resting near the bottom so it sits on its spot.
const WORDS: Readonly<Record<Exclude<ArtName, "visitor" | "moon" | "sun">, readonly string[]>> = {
  plank: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "..tttttttttttt..",
    ".twwtttttttttTt.",
    ".tttTTtttktttTt.",
    ".tktttttTTttttt.",
    ".tttttttttttttT.",
    ".bbbbbbbbbbbbbb.",
    "..BbbbbbbbbbbB..",
    "................",
    "................",
  ],
  stone: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "......ssss......",
    "....sswwsssS....",
    "...swwsssssSS...",
    "..sswssssssSSS..",
    "..sssssssssSSd..",
    "..SsssssssSSSd..",
    "..SSssssSSSSdd..",
    "...dSSSSSSSddd..",
    "....dddddddd....",
    "................",
    "................",
  ],
  shell: [
    "................",
    "................",
    "................",
    "................",
    "......wpwp......",
    ".....pwpwpw.....",
    "....pwpwpwpw....",
    "...pwpwpwpwpr...",
    "...pwpwpwpwpr...",
    "...pwpwpwpwpr...",
    "....pwpwpwpr....",
    ".....pwpwpr.....",
    "......pprr......",
    ".....ppr.rr.....",
    "................",
    "................",
  ],
  key: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "..yyyy..........",
    ".yYyyoy.........",
    ".yy..oyyyyyyyyy.",
    ".yo..oyoooooooo.",
    ".oyyyo.....yo.o.",
    "..ooo......yo.o.",
    "...........o....",
    "................",
    "................",
    "................",
    "................",
  ],
  nest: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "....tbtbtbtb....",
    "..tbTBBBBBBTbt..",
    ".tbtBBBwwBBBtbt.",
    ".btbtBwwwWBtbtb.",
    ".tbTbtbtbtbtbTt.",
    "..bTbtbtbtbtTb..",
    "...bbTbbbbTbb...",
    "................",
    "................",
  ],
  sticks: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "..t........b....",
    "...t......b.....",
    "....tt...b...t..",
    "..bbbbtbbbbtt...",
    ".....bt..tT.....",
    "...tb..tt.b..b..",
    "..b..T...t..b...",
    ".......b...t....",
    "................",
    "................",
  ],
  compass: [
    "................",
    "................",
    "................",
    ".......yy.......",
    "......o..o......",
    ".....oyyyyo.....",
    "....oywwwwyo....",
    "...oywwwrwwyo...",
    "...ywwwwrwwwy...",
    "...ywwwkkwwwy...",
    "...ywwwuwwwwy...",
    "...oywwuwwwyo...",
    "....oywwwwyo....",
    ".....oyyyyo.....",
    "......oooo......",
    "................",
  ],
  map: [
    "................",
    "................",
    "................",
    "................",
    "..tt.......tt...",
    ".tTtwwwwwwwtTt..",
    ".tTwwwwwwwwwTt..",
    ".tTwwgwwwrwwTt..",
    ".tTwgggwwwrwTt..",
    ".tTwwgwwwrwwTt..",
    ".tTwwwwrwwwrTt..",
    ".tTwwwrwwwrwTt..",
    ".tTwwwwwwwwwTt..",
    ".tTtwwwwwwwtTt..",
    "..tt.......tt...",
    "................",
  ],
  embers: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "......o...y.....",
    ".....y..o.......",
    "....rdyodrd.....",
    "...ddoryddod....",
    "..dorddyoddrd...",
    "..dddoddrdddd...",
    "...dddddddddd...",
    "................",
  ],
  fire: [
    "................",
    ".......y........",
    "......yy........",
    "......yoy.......",
    ".....oyyo..y....",
    "....oyywyo.yo...",
    "....oywwyoyo....",
    "...royywwyyor...",
    "...royYwwYyor...",
    "....roywwyor....",
    "....rooyyoor....",
    "...bbrrooorbb...",
    "..btbbBbbBbbtb..",
    "...bb......bb...",
    "................",
    "................",
  ],
  lantern: [
    "................",
    "......dddd......",
    ".....d....d.....",
    "......nnnn......",
    ".....nnnnnn.....",
    "....nyyYYyyn....",
    "....nyYwwYyn....",
    "....nyywwyyn....",
    "....nyyooyyn....",
    "....nyoooyon....",
    "....nnnnnnnn....",
    ".....nddddn.....",
    "......nnnn......",
    "................",
    "................",
    "................",
  ],
  ash: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "........s.......",
    "......sswss.....",
    ".....ssssSss....",
    "....sSdssSSds...",
    "...sSddsSddSSs..",
    "....ddddddddd...",
    "................",
  ],
  feather: [
    "................",
    "...........ww...",
    "..........wwsw..",
    ".........wwwsw..",
    "........wwwsww..",
    ".......wwwsww...",
    "......wwwsWw....",
    ".....wwwsWw.....",
    "....wwwsWw......",
    "....wwsWw.......",
    "...wwsWw........",
    "...wsW..........",
    "..sW............",
    "..s.............",
    "................",
    "................",
  ],
  kite: [
    ".......r........",
    "......rry.......",
    ".....rrryy......",
    "....rrrryyy.....",
    "...rrrrryyyy....",
    "...yyyyyrrrr....",
    "....yyyyrrr.....",
    ".....yyyrr......",
    "......yyr.......",
    ".......b........",
    "........b.......",
    ".......u.b......",
    "......uu..b.....",
    ".........b.u....",
    "..........uu....",
    "................",
  ],
  fish: [
    "................",
    "................",
    "................",
    "................",
    "................",
    ".....uuu........",
    "...cccccccu...uu",
    "..cwkccccccu.uu.",
    ".cwwcccccccccuu.",
    ".cwwwcccccccuuu.",
    "..wwwwwcccccu.uu",
    "...wwwwwwcu...u.",
    ".....uu.........",
    "................",
    "................",
    "................",
  ],
  bread: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    ".....tttttt.....",
    "...ttoyttoytt...",
    "..ttyottyottyt..",
    ".ttttttttttttto.",
    ".otttttttttttoo.",
    "..oooooooooooo..",
    "................",
    "................",
    "................",
  ],
  coin: [
    "................",
    "................",
    "................",
    "......yyyy......",
    "....yyYYyyyy....",
    "...yyYyyyyyyo...",
    "...yYyyooyyyo...",
    "..yyyyoyyoyyyo..",
    "..yyyyoyyoyyyo..",
    "..yyyyyooyyyyo..",
    "...yyyyyyyyyo...",
    "...oyyyyyyyoo...",
    "....ooyyyyoo....",
    "......oooo......",
    "................",
    "................",
  ],
  bell: [
    "................",
    ".......dd.......",
    "......oyyo......",
    ".....oyyYyo.....",
    ".....oyyYyo.....",
    "....oyyyYyyo....",
    "....oyyyYyyo....",
    "....oyyyyyyo....",
    "...oyyyyyyyyo...",
    "..oyyyyyyyyyyo..",
    "..oooooooooooo..",
    ".......ok.......",
    "................",
    "................",
    "................",
    "................",
  ],
  anchor: [
    "................",
    ".......dd.......",
    "......d..d......",
    ".......dd.......",
    ".....ssssss.....",
    ".......sd.......",
    ".......sd.......",
    ".......sd.......",
    ".......sd.......",
    "..s....sd....s..",
    "..ss...sd...sd..",
    "...sss.sd.sdd...",
    "....ssssdddd....",
    "......sddd......",
    "................",
    "................",
  ],
  tree: [
    "......gggg......",
    "....ggggggge....",
    "...gggggggggee..",
    "..ggggwggggggee.",
    "..gggggggggggee.",
    ".gggggggggggeeee",
    ".ggggggggggeeeee",
    "..ggggggggeeeee.",
    "..eggggggeeeee..",
    "...eeegeeeeee...",
    ".....eebbe......",
    "......bTb.......",
    "......bTb.......",
    "......bTb.......",
    ".....bbTbb......",
    "................",
  ],
  lens: [
    "................",
    "................",
    ".....oooooo.....",
    "...ooyyyyyyoo...",
    "..oyccccccccyo..",
    "..ycwwcccccuyo..",
    ".oycwcccccuuyo..",
    ".oyccccccuuuyo..",
    ".oycccccuuuuyo..",
    ".oyccccuuuuuyo..",
    "..ycccuuuuuuyo..",
    "..oyuuuuuuuyo...",
    "...ooyyyyyyoo...",
    ".....oooooo.....",
    "................",
    "................",
  ],
  cat: [
    "................",
    "................",
    "...o......o.....",
    "...oo....oo.....",
    "...ooooooooo....",
    "...okyoooyko....",
    "...ooowwwooo....",
    "....oowpwoo.....",
    ".....oooooo.....",
    "....oorooroo..o.",
    "....oooooooo..o.",
    "....oorooroo.oo.",
    "....oowooowoo...",
    "....ww.oo.ww....",
    "................",
    "................",
  ],
  crab: [
    "................",
    "................",
    "................",
    "................",
    ".rr..........rr.",
    "r.rr........rr.r",
    "rr.r........r.rr",
    "..rr..w..w..rr..",
    "...rr.k..k.rr...",
    "....rrrrrrrr....",
    "...rrwrrrrwrr...",
    "..rRrrrrrrrrRr..",
    "..r.RRRRRRRR.r..",
    ".r..r......r..r.",
    "................",
    "................",
  ],
  boat: [
    "................",
    "................",
    "................",
    ".......b........",
    "......t.........",
    "...TTTTTTTTT....",
    "..TttttttttTTT..",
    ".TtbbtbbbbtbbtT.",
    "TtbbbtbBbbtbbbtT",
    "TtbbbtbbbbtbbbtT",
    ".TtbbtbbbbtbbtT.",
    "..TttttttttTTT..",
    "...TTTTTTTTT....",
    "......t.........",
    ".......b........",
    "................",
  ],
  parcel: [
    "................",
    "................",
    "................",
    ".....r..r.......",
    "......rr........",
    ".tttttrrttttt...",
    ".ttTttrrtttTT...",
    ".tttttrrtwwwwww.",
    ".rrrrrrrrwwkkww.",
    ".tTtttrrtwkwwkw.",
    ".tttttrrtwwwwkw.",
    ".tTtttrrtwwwkww.",
    ".TTTTTrrTwwwwww.",
    "..TTTTrrTwwwkww.",
    ".........wwwwww.",
    "................",
  ],
  crate: [
    "................",
    "................",
    "................",
    "................",
    "..TTTTTTTTTTTT..",
    "..TttttttttttT..",
    "..TbbbbbbbbbbT..",
    "..TtTttttttbtT..",
    "..TttTttttbttT..",
    "..TtttTttbtttT..",
    "..TttttTbttttT..",
    "..TtttbtTttttT..",
    "..TbbbbbbbbbbT..",
    "..TTTTTTTTTTTT..",
    "................",
    "................",
  ],
  bottle: [
    "................",
    "................",
    "......Tt........",
    "......Bb........",
    "......ee........",
    ".....eFge.......",
    ".....eFge.......",
    "....eFggge......",
    "...eFgwwgge.....",
    "...eFwkkwge.....",
    "...egwwwwge.....",
    "...egwkkwge.....",
    "...eggwwgge.....",
    "...egggggge.....",
    "....eeeeee......",
    "................",
  ],
  "empty-bottle": [
    "................",
    "................",
    "................",
    "................",
    "......ee........",
    ".....eFce.......",
    ".....eFce.......",
    "....eFccce......",
    "...eFcccccce....",
    "...eFcccccce....",
    "...eccccccce....",
    "...eccccccce....",
    "...ecccccgge....",
    "...ecccggggge...",
    "....eeeeeeee....",
    "................",
  ],
};

// ---------------------------------------------------------------------------------------------------------------
// The visitor: a yellow raincoat and sou'wester, so they stay findable at night.

const VISITOR: Readonly<
  Record<"down" | "up" | "right", { body: readonly string[]; legs: readonly [string[], string[]] }>
> = {
  down: {
    body: [
      "................",
      "......yyyy......",
      "....yyyyyyyy....",
      "...yyYyyyyyyo...",
      "..oyyyyyyyyyyoo.",
      "...oobbbbbboo...",
      "....bpkppkpb....",
      "....brppppro....",
      ".....oppppo.....",
      "....yyyooyyo....",
      "...pyyyoyyyop...",
      "...pyyyoyyyop...",
      "....yyyoyyoo....",
    ],
    legs: [
      [".....nn..nn.....", ".....nn..nn.....", "................"],
      [".....nn..nn.....", ".........nn.....", "................"],
    ],
  },
  up: {
    body: [
      "................",
      "......yyyy......",
      "....yyyyyyyy....",
      "...yyyyyyyyyy...",
      "..oyyyyyyyyyyo..",
      "...oobbbbbboo...",
      "....bbbbbbbb....",
      "....pbbbbbbp....",
      ".....oyyyyo.....",
      "....yyyyyyyo....",
      "...pyyyoyyyop...",
      "...pyyyoyyyop...",
      "....yyyyyyoo....",
    ],
    legs: [
      [".....nn..nn.....", ".....nn..nn.....", "................"],
      [".....nn..nn.....", ".....nn.........", "................"],
    ],
  },
  right: {
    body: [
      "................",
      ".....yyyy.......",
      "....yyyyyyy.....",
      "...yyyyyyYyy....",
      "...oyyyyyyyyyoo.",
      "....oobbpppp....",
      ".....bbpppkp....",
      ".....bppppprp...",
      "......oyyyo.....",
      ".....yyyyyyo....",
      ".....yyyyyyo....",
      ".....yyypyyo....",
      ".....yyyyyoo....",
    ],
    legs: [
      ["......nnnn......", "......nnnn......", "................"],
      [".....nn...nn....", "....nn.....nn...", "................"],
    ],
  },
};

function visitorRows(facing: Facing, step: 0 | 1): readonly string[] {
  const look = VISITOR[facing === "left" ? "right" : facing];
  const rows = [...look.body, ...look.legs[step]];
  return facing === "left" ? flipRows(rows) : rows;
}

const actorCache = new Map<string, HTMLCanvasElement>();

function cached(key: string, make: () => HTMLCanvasElement): HTMLCanvasElement {
  let found = actorCache.get(key);
  if (!found) {
    found = make();
    actorCache.set(key, found);
  }
  return found;
}

export function visitor(facing: Facing, step: 0 | 1, light: Light): HTMLCanvasElement {
  return cached(`visitor|${facing}|${step}|${light}`, () =>
    bakeRows(visitorRows(facing, step), light),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The keeper: blue coat, white beard, a cap with a brass badge.

type Pose = "stand" | "wave" | "look-up" | "point";

const KEEPER_HEAD: Readonly<Record<"down" | "up" | "right", readonly string[]>> = {
  down: [
    "................",
    ".....nnnnnn.....",
    "....nnnnynnn....",
    "...kkkkkkkkkk...",
    "....wppppppw....",
    "....pkppppkp....",
    "....wwpprpww....",
    "....wwwwwwww....",
  ],
  up: [
    "................",
    ".....nnnnnn.....",
    "....nnnnnnnn....",
    "...nnnnnnnnnn...",
    "....wwwwwwww....",
    "....wwwwwwww....",
    "....pwwwwwwp....",
    ".....wwwwww.....",
  ],
  right: [
    "................",
    ".....nnnnnn.....",
    "....nnnnnyn.....",
    ".....nnkkkkkk...",
    ".....wwpppppp...",
    ".....wwppkppp...",
    ".....wwpppprp...",
    ".....wwwwwwww...",
  ],
};

const KEEPER_LOOK_UP: Readonly<Record<"down" | "up" | "right", readonly string[]>> = {
  down: [
    "................",
    "................",
    ".....nnnnnn.....",
    "...kkkkkkkkkk...",
    "....wpkppkpw....",
    "....wpppppppw...",
    "....wwpprpww....",
    "....wwwwwwww....",
  ],
  up: KEEPER_HEAD.up,
  right: [
    "................",
    "......nnnn......",
    ".....nnnnnkk....",
    ".....nnnkkpppk..",
    ".....wwppppkp...",
    ".....wwpppppp...",
    ".....wwwwpprp...",
    ".....wwwwwwww...",
  ],
};

const KEEPER_BODY: Readonly<
  Record<"down" | "up" | "right", Readonly<Record<"stand" | "wave" | "point", readonly string[]>>>
> = {
  down: {
    stand: [
      "....uwwwwwwu....",
      "...uuuwwwwuuu...",
      "..puuuuwwuuuup..",
      "..puuuuyuuuuup..",
      "...uuuuuuuuuu...",
    ],
    wave: [
      "....uwwwwwwu.u..",
      "...uuuwwwwuuuu..",
      "..puuuuwwuuuu...",
      "..puuuuyuuuuu...",
      "...uuuuuuuuuu...",
    ],
    point: [
      "....uwwwwwwu....",
      "...uuuwwwwuuuuup",
      "..puuuuwwuuuu...",
      "..puuuuyuuuuu...",
      "...uuuuuuuuuu...",
    ],
  },
  up: {
    stand: [
      "....uuuuuuuu....",
      "...uuuuuuuuuu...",
      "..puuuuNuuuuup..",
      "..puuuuNuuuuup..",
      "...uuuuuuuuuu...",
    ],
    wave: [
      "....uuuuuuuu.u..",
      "...uuuuuuuuuuu..",
      "..puuuuNuuuuu...",
      "..puuuuNuuuuu...",
      "...uuuuuuuuuu...",
    ],
    point: [
      "....uuuuuuuu....",
      "...uuuuuuuuuuuup",
      "..puuuuNuuuuu...",
      "..puuuuNuuuuu...",
      "...uuuuuuuuuu...",
    ],
  },
  right: {
    stand: [
      ".....uwwwwwu....",
      ".....uuwwwuu....",
      ".....uuuuupu....",
      ".....uuuuyuu....",
      ".....uuuuuuu....",
    ],
    wave: [
      ".....uwwwwwu.u..",
      ".....uuwwwuuu...",
      ".....uuuuuuu....",
      ".....uuuuyuu....",
      ".....uuuuuuu....",
    ],
    point: [
      ".....uwwwwwu....",
      ".....uuwwwuuuuup",
      ".....uuuuuuu....",
      ".....uuuuyuu....",
      ".....uuuuuuu....",
    ],
  },
};

const KEEPER_WAVE_HAND: Readonly<Record<"down" | "up" | "right", readonly [number, number]>> = {
  down: [13, 5],
  up: [13, 5],
  right: [13, 5],
};

const KEEPER_LEGS: Readonly<Record<"down" | "up" | "right", readonly [string[], string[]]>> = {
  down: [
    ["....uuuuuuuu....", ".....dd..dd.....", ".....bb..bb....."],
    ["....uuuuuuuu....", ".....dd..dd.....", ".....bb........."],
  ],
  up: [
    ["....uuuuuuuu....", ".....dd..dd.....", ".....bb..bb....."],
    ["....uuuuuuuu....", ".....dd..dd.....", ".........bb....."],
  ],
  right: [
    [".....uuuuuuu....", "......dddd......", "......bbbb......"],
    [".....uuuuuuu....", ".....dd..dd.....", "....bb....bb...."],
  ],
};

function keeperRows(facing: Facing, step: 0 | 1, pose: Pose): string[] {
  const side = facing === "left" ? "right" : facing;
  const head = pose === "look-up" ? KEEPER_LOOK_UP[side] : KEEPER_HEAD[side];
  const body = KEEPER_BODY[side][pose === "look-up" || pose === "stand" ? "stand" : pose];
  const rows = fromRows([...head, ...body, ...KEEPER_LEGS[side][step]]);
  if (pose === "wave") {
    const [x, y] = KEEPER_WAVE_HAND[side];
    rows.set(x, y, "p");
    rows.set(x, y + 1, "p");
    rows.set(x, y + 2, "u");
  }
  const out = rows.rows();
  return facing === "left" ? flipRows(out) : out;
}

export function keeper(facing: Facing, step: 0 | 1, pose: Pose, light: Light): HTMLCanvasElement {
  return cached(`keeper|${facing}|${step}|${pose}|${light}`, () =>
    bakeRows(keeperRows(facing, step, pose), light),
  );
}

// Wren, ashore at last: the keeper's build, waving, in a red coat and a brown hat.
const WREN: Readonly<Record<string, string>> = { u: "r", n: "b", w: "t" };
export function wren(light: Light): HTMLCanvasElement {
  return cached(`wren|${light}`, () =>
    bakeRows(
      keeperRows("down", 0, "wave").map((row) => row.replace(/[unw]/g, (cell) => WREN[cell]!)),
      light,
    ),
  );
}

// Wren's boat, at the island's scale: a lantern on the mast, a cream sail and jib about as tall as Wren, and a red
// hull to match Wren's coat. Its keel is the bottom row.
const SAILBOAT: readonly string[] = [
  "..........o..........",
  ".........oYo.........",
  "..........B..........",
  "..........Bw.........",
  "..........Bww........",
  "..........Bwww.......",
  ".........wBwwww......",
  "........wwBwwwwW.....",
  ".......wwwBwwwwWW....",
  "......wwwwBwwwwwWW...",
  ".....wwwwwBwwwwwwWW..",
  "....wwwwwwBwwwwwwwWW.",
  "...WWWWWWWBWWWWWWWWW.",
  "..........B..........",
  "tTTTTTTTTTTTTTTTTTTTt",
  ".rrrrrrrrrrrrrrrrrrr.",
  "..RRRRRRRRRRRRRRRRR..",
  "....RRRRRRRRRRRRR....",
];
export function sailboat(light: Light): HTMLCanvasElement {
  return cached(`sailboat|${light}`, () => bakeRows(SAILBOAT, light));
}

// Tock, Wren's robot: a steel box with a visor. Asleep, its eyes and lights are dark; awake, they glow.
const TOCK = [
  "................",
  "................",
  ".......AA.......",
  ".......dd.......",
  "...dddddddddd...",
  "..dssssssssssd..",
  "..dsnnnnnnnnsd..",
  "..dsnEEnnEEnsd..",
  "..dsnnnnnnnnsd..",
  "..dssssssssssd..",
  "...dddddddddd...",
  "....dSSSSSSd....",
  "...dSssLLssSd...",
  "...dSssssssSd...",
  "....dd....dd....",
  "................",
];
const TOCK_LIGHTS: Readonly<Record<"asleep" | "awake", Readonly<Record<string, string>>>> = {
  asleep: { A: "d", E: "D", L: "D" },
  awake: { A: "o", E: "Y", L: "o" },
};
export function tock(awake: boolean, light: Light): HTMLCanvasElement {
  const lights = TOCK_LIGHTS[awake ? "awake" : "asleep"];
  return cached(`tock|${awake}|${light}`, () =>
    bakeRows(
      TOCK.map((row) => row.replace(/[AEL]/g, (cell) => lights[cell]!)),
      light,
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The gull and the pennants.

const GULL: Readonly<Record<"sleep" | "perch" | "fly0" | "fly1", readonly string[]>> = {
  sleep: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    ".....wwww.......",
    "...wwwwwwww.....",
    "..wwkkwwsssss...",
    "..wwwwwsssssSd..",
    "...wwwwwwwssSdk.",
    "....wwwwwwww....",
    "......o..o......",
    "................",
  ],
  perch: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "....www.........",
    "...wkwww........",
    ".yrwwwww........",
    "....wwwwwww.....",
    "....wwwwwwssS...",
    ".....wwwsssSSd..",
    "......wwwwssSdk.",
    ".......wwwww....",
    "........o..o....",
    "........o..o....",
    "................",
  ],
  fly0: [
    "................",
    "................",
    "Dd............dD",
    ".Sd..........dS.",
    "..Ss........sS..",
    "...ss..ww..ss...",
    "....sswwwwss....",
    ".....wwkwkw.....",
    "......wyyw......",
    ".......ww.......",
    "......w..w......",
    "................",
    "................",
    "................",
    "................",
    "................",
  ],
  fly1: [
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    ".......ww.......",
    "..sssswwwwssss..",
    "DSsssswkwkwssssSD",
    "D.....wyyw.....D",
    ".......ww.......",
    "......w..w......",
    "................",
    "................",
    "................",
    "................",
  ],
};

export function gull(pose: "sleep" | "perch" | "fly0" | "fly1", light: Light): HTMLCanvasElement {
  return cached(`gull|${pose}|${light}`, () => bakeRows(GULL[pose], light));
}

// A red pennant streaming east on the wind. The pole is column 1 of the canvas; terrain draws the rest of it.
function pennantRows(frame: 0 | 1 | 2): string[] {
  const pix = new Pix(13, 9);
  for (let y = 0; y < 9; y++) pix.set(0, y, "t");
  pix.set(0, 0, "y");
  const length = 12;
  for (let x = 1; x <= length; x++) {
    const along = x / length;
    const centre = 3 + Math.sin(x * 0.75 - frame * 2.1) * along * 1.4;
    const half = (1 - along) * 2.6 + 0.4;
    for (let y = 0; y < 9; y++) {
      const d = y + 0.5 - centre;
      if (Math.abs(d) < half) pix.set(x, y, d > half * 0.25 ? "R" : "r");
    }
  }
  return pix.rows();
}

export function pennant(frame: 0 | 1 | 2, light: Light): HTMLCanvasElement {
  return cached(`pennant|${frame}|${light}`, () => bakeRows(pennantRows(frame), light));
}

// ---------------------------------------------------------------------------------------------------------------
// Word sprites, built-in or taught.

function wordRows(name: ArtName): readonly string[] {
  switch (name) {
    case "visitor":
      return visitorRows("down", 0);
    case "moon":
      return moonRows();
    case "sun":
      return sunRows();
    default:
      return WORDS[name];
  }
}

const spriteCache = new Map<string, HTMLCanvasElement>();

export function sprite(art: Art, light: Light): HTMLCanvasElement {
  const rows = typeof art === "string" ? null : art;
  const key = `${light}|${rows ? rows.join("/") : art}`;
  let found = spriteCache.get(key);
  if (!found) {
    found = bakeRows(rows ?? wordRows(art as ArtName), light);
    if (spriteCache.size > 600) spriteCache.clear();
    spriteCache.set(key, found);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Terrain: one pixel layer of colour keys for the whole island, built once, then coloured for each light.

const PW = WIDTH * TILE;
const PH = HEIGHT * TILE;
const WATER_TILES = "~btsW^";
const isWaterTile = (ch: string) => WATER_TILES.includes(ch);
const STRUCTURE = "|wG";

interface Layer {
  readonly idx: Uint8Array;
  // 0 none, 1 soft shadow, 2 deep shadow.
  readonly shade: Uint8Array;
}

interface Ground extends Layer {
  readonly land: Uint8Array;
  readonly toWater: Float32Array;
}

// Each tile's value, with a ring of the tiles past the edge, so a field reads numbers rather than the map.
const GW = WIDTH + 2;
function tileValues(value: (ch: string) => number): Float64Array {
  const grid = new Float64Array(GW * (HEIGHT + 2));
  for (let j = -1; j <= HEIGHT; j++)
    for (let i = -1; i <= WIDTH; i++) grid[(j + 1) * GW + i + 1] = value(at(i, j));
  return grid;
}

// A smooth field from tile values, sampled per pixel between tile centres: corners round, stairs become slopes.
function field(px: number, py: number, grid: Float64Array): number {
  const u = (px + 0.5) / TILE - 0.5;
  const v = (py + 0.5) / TILE - 0.5;
  const i = Math.floor(u);
  const j = Math.floor(v);
  const fu = u - i;
  const fv = v - j;
  const o = (j + 1) * GW + i + 1;
  const a = grid[o]!;
  const b = grid[o + 1]!;
  const c = grid[o + GW]!;
  const d = grid[o + GW + 1]!;
  return a * (1 - fu) * (1 - fv) + b * fu * (1 - fv) + c * (1 - fu) * fv + d * fu * fv;
}

// Distance in pixels from each pixel to the nearest pixel where mask equals target (3-4 chamfer).
function distanceTo(mask: Uint8Array, target: number): Float32Array {
  const big = 60000;
  const d = new Uint16Array(PW * PH).fill(big);
  for (let i = 0; i < d.length; i++) if (mask[i] === target) d[i] = 0;
  for (let y = 0; y < PH; y++)
    for (let x = 0; x < PW; x++) {
      const i = y * PW + x;
      let v = d[i]!;
      if (x > 0) v = Math.min(v, d[i - 1]! + 3);
      if (y > 0) {
        v = Math.min(v, d[i - PW]! + 3);
        if (x > 0) v = Math.min(v, d[i - PW - 1]! + 4);
        if (x < PW - 1) v = Math.min(v, d[i - PW + 1]! + 4);
      }
      d[i] = v;
    }
  for (let y = PH - 1; y >= 0; y--)
    for (let x = PW - 1; x >= 0; x--) {
      const i = y * PW + x;
      let v = d[i]!;
      if (x < PW - 1) v = Math.min(v, d[i + 1]! + 3);
      if (y < PH - 1) {
        v = Math.min(v, d[i + PW]! + 3);
        if (x < PW - 1) v = Math.min(v, d[i + PW + 1]! + 4);
        if (x > 0) v = Math.min(v, d[i + PW - 1]! + 4);
      }
      d[i] = v;
    }
  const out = new Float32Array(d.length);
  for (let i = 0; i < d.length; i++) out[i] = d[i]! / 3;
  return out;
}

function pathMask(): { path: Uint8Array; edge: Uint8Array } {
  const path = new Uint8Array(PW * PH);
  const edge = new Uint8Array(PW * PH);
  const isPath = (x: number, y: number) => at(x, y) === ":" || at(x, y) === "G";
  const segments: [number, number, number, number][] = [];
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      if (!isPath(x, y)) continue;
      segments.push([x, y, x, y]);
      for (const [dx, dy] of [
        [1, 0],
        [0, 1],
        [1, 1],
        [-1, 1],
      ] as const) {
        if (!isPath(x + dx, y + dy)) continue;
        // A diagonal step that already has a corner tile would only thicken the bend.
        if (dx !== 0 && dy !== 0 && (isPath(x + dx, y) || isPath(x, y + dy))) continue;
        segments.push([x, y, x + dx, y + dy]);
      }
    }
  for (const [x0, y0, x1, y1] of segments) {
    const ax = x0 * TILE + 8;
    const ay = y0 * TILE + 8;
    const bx = x1 * TILE + 8;
    const by = y1 * TILE + 8;
    const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
    for (let py = Math.min(ay, by) - 9; py <= Math.max(ay, by) + 9; py++)
      for (let px = Math.min(ax, bx) - 9; px <= Math.max(ax, bx) + 9; px++) {
        if (px < 0 || py < 0 || px >= PW || py >= PH) continue;
        const t =
          len2 === 0
            ? 0
            : Math.max(
                0,
                Math.min(1, ((px + 0.5 - ax) * (bx - ax) + (py + 0.5 - ay) * (by - ay)) / len2),
              );
        const d = Math.hypot(px + 0.5 - ax - (bx - ax) * t, py + 0.5 - ay - (by - ay) * t);
        const r = 4.6 + noise(px, py, 5, 61) * 2;
        const i = py * PW + px;
        if (d < r) {
          path[i] = 1;
          if (d > r - 1.2) edge[i] = 1;
        }
      }
  }
  // Where segments overlap, a pixel ringed by path on all sides is not an edge.
  for (let i = 0; i < path.length; i++) {
    if (!edge[i]) continue;
    const x = i % PW;
    if (x > 0 && x < PW - 1 && path[i - 1] && path[i + 1] && path[i - PW] && path[i + PW])
      edge[i] = 0;
  }
  return { path, edge };
}

let groundMemo: Ground | null = null;

function ground(): Ground {
  if (groundMemo) return groundMemo;
  const N = PW * PH;
  const land = new Uint8Array(N);
  const rockM = new Uint8Array(N);
  const grassF = new Float32Array(N);
  const structure = tileValues((ch) => (STRUCTURE.includes(ch) ? 1 : 0));
  const grassValue = tileValues((ch) => ("':LB|wG=O*".includes(ch) ? 1 : ch === "#" ? 0.55 : 0));
  const landValue = tileValues((ch) => (isWaterTile(ch) ? 0 : 1));
  const rockValue = tileValues((ch) => (ch === "#" ? 1 : 0));
  const { path, edge } = pathMask();
  // A tile with water all round stays water whatever the noise: skip it.
  const around = [-GW - 1, -GW, -GW + 1, -1, 0, 1, GW - 1, GW, GW + 1];
  const sea = landValue.map((_, o) => +around.every((d) => landValue[o + d] === 0));

  for (let py = 0; py < PH; py++)
    for (let px = 0; px < PW; px++) {
      const i = py * PW + px;
      const t = (Math.floor(py / TILE) + 1) * GW + Math.floor(px / TILE) + 1;
      if (sea[t] && !structure[t]) continue;
      const own = structure[t] === 1;
      const wobble =
        (noise(px, py, 26, 10) - 0.5) * 0.5 +
        (noise(px, py, 10, 11) - 0.5) * 0.26 +
        (noise(px, py, 3.5, 12) - 0.5) * 0.08;
      land[i] = own || field(px, py, landValue) + wobble > 0.5 ? 1 : 0;
      if (!land[i]) continue;
      grassF[i] = field(px, py, grassValue) + (noise(px, py, 8, 31) - 0.5) * 0.3;
      const rockF =
        field(px, py, rockValue) +
        (noise(px, py, 6, 21) - 0.5) * 0.36 +
        (noise(px, py, 2.5, 22) - 0.5) * 0.12;
      rockM[i] = rockF > 0.5 && !path[i] ? 1 : 0;
    }
  const toWater = distanceTo(land, 0);
  const idx = new Uint8Array(N);
  const shade = new Uint8Array(N);
  const K = (key: string) => keyIndex(key);
  const rock = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < PW && y < PH && rockM[y * PW + x] === 1;

  for (let py = 0; py < PH; py++)
    for (let px = 0; px < PW; px++) {
      const i = py * PW + px;
      if (!land[i]) continue;
      const h = hash(px, py, 5);
      const dw = toWater[i]!;
      if (path[i]) {
        const n = noise(px, py, 6, 71) + (h - 0.5) * 0.2;
        idx[i] = K(edge[i] ? "pathLo" : h < 0.04 ? "pathLo" : n > 0.68 ? "pathHi" : "path");
        continue;
      }
      if (rockM[i]) {
        let face = 0;
        for (let k = 1; k <= 6; k++)
          if (!rock(px, py + k)) {
            face = k;
            break;
          }
        if (dw <= 1.5) idx[i] = K("rockDeep");
        else if (face) {
          const stratum = (px + Math.floor(noise(px, py, 4, 25) * 5)) % 4 === 0;
          idx[i] = K(face === 1 || stratum ? "rockDeep" : face <= 3 ? "rockFace" : "rockLo");
        } else if (!rock(px, py - 1) || !rock(px - 1, py)) idx[i] = K("rockHi");
        else if (Math.abs(noise(px, py, 7, 24) - 0.5) < 0.035) idx[i] = K("rockLo");
        else {
          const n = noise(px, py, 5, 23) + (h - 0.5) * 0.18;
          idx[i] = K(n > 0.64 ? "rockHi" : n < 0.36 ? "rockLo" : "rock");
        }
        continue;
      }
      const g = grassF[i]!;
      if (g > 0.5 && dw > 2.5) {
        const n = noise(px, py, 17, 41) * 0.75 + noise(px, py, 5, 43) * 0.25 + (h - 0.5) * 0.1;
        const blade = h < 0.05 && hash(px, py + 1, 5) > 0.3;
        idx[i] = K(
          g < 0.545
            ? "grassLo"
            : blade
              ? "grassHi"
              : n < 0.22
                ? "grassLo"
                : n > 0.8
                  ? "grassHi"
                  : "grass",
        );
        if (h > 0.965) idx[i] = K("grassLo");
        continue;
      }
      // Sand, wetter towards the water.
      const wn = (noise(px, py, 6, 51) - 0.5) * 2.4;
      if (dw <= 1.4) idx[i] = K("wetDark");
      else if (dw <= 3.6 + wn) idx[i] = K("wet");
      else if (dw <= 7 + wn * 1.5) idx[i] = K(h < 0.55 ? "damp" : "sand");
      else {
        const n = noise(px, py, 7, 52) + (h - 0.5) * 0.12;
        const ripple = (py + Math.sin(px / 6 + noise(px, py, 20, 53) * 6) * 2.2) % 7 < 1;
        idx[i] = K(
          h < 0.035
            ? "sandLo"
            : h > 0.975
              ? "sandHi"
              : ripple && n > 0.4
                ? "sandLo"
                : n > 0.66
                  ? "sandHi"
                  : "sand",
        );
      }
      if (g > 0.4 && h < 0.3) idx[i] = K("grassLo");
    }

  // Shadow at the foot of every cliff.
  for (let py = 1; py < PH; py++)
    for (let px = 0; px < PW; px++) {
      const i = py * PW + px;
      if (!land[i] || rockM[i]) continue;
      if (rock(px, py - 1)) shade[i] = 2;
      else if (rock(px, py - 2) || rock(px, py - 3)) shade[i] = 1;
    }

  const layer: Ground = { idx, shade, land, toWater };
  decorate(layer, grassF, rockM, path);
  drawWorkshop(layer);
  stampStatic(layer);
  groundMemo = layer;
  return layer;
}

function decorate(layer: Ground, grassF: Float32Array, rockM: Uint8Array, path: Uint8Array): void {
  const { idx } = layer;
  const K = (key: string) => keyIndex(key);
  const grassy = (x: number, y: number, margin: number) => {
    const i = y * PW + x;
    return (
      x > 1 &&
      y > 2 &&
      x < PW - 2 &&
      y < PH - 1 &&
      grassF[i]! > margin &&
      !rockM[i] &&
      !path[i] &&
      layer.toWater[i]! > 3
    );
  };
  const put = (x: number, y: number, key: string) => {
    if (x >= 0 && y >= 0 && x < PW && y < PH) idx[y * PW + x] = K(key);
  };
  // Tufts of grass.
  for (let t = 0; t < 4200; t++) {
    const x = Math.floor(hash(t, 1, 81) * PW);
    const y = Math.floor(hash(t, 2, 81) * PH);
    if (!grassy(x, y, 0.62) || !grassy(x - 1, y - 2, 0.6) || !grassy(x + 1, y, 0.6)) continue;
    put(x - 1, y, "grassDeep");
    put(x, y, "grassDeep");
    put(x + 1, y, "grassDeep");
    put(x - 1, y - 1, "grassHi");
    put(x + 1, y - 1, "grassHi");
    put(x, y - 1, "grass");
    if (t % 3 === 0) put(x, y - 2, "grassHi");
  }
  // Flowers, sparse.
  const flowers = ["w", "y", "p", "v", "w", "c"];
  for (let t = 0; t < 320; t++) {
    const x = Math.floor(hash(t, 3, 82) * PW);
    const y = Math.floor(hash(t, 4, 82) * PH);
    if (!grassy(x, y, 0.7)) continue;
    put(x, y + 1, "grassDeep");
    put(x, y, flowers[t % flowers.length]!);
  }
  // The ruined cottage's garden has gone wild. No yellow: it would glow all night.
  const ruin = tilesOf("=");
  const wild = ["w", "p", "v", "w", "c"];
  for (let t = 0; t < 700 && ruin.length; t++) {
    const near = ruin[t % ruin.length]!;
    const x = near.x * TILE + 8 + Math.floor((hash(t, 7, 84) - 0.5) * 3 * TILE);
    const y = near.y * TILE + 8 + Math.floor((hash(t, 8, 84) - 0.5) * 3 * TILE);
    if (!grassy(x, y, 0.6)) continue;
    put(x, y + 1, "grassDeep");
    put(x, y, wild[t % wild.length]!);
  }
  // Pebbles and shells on dry sand.
  for (let t = 0; t < 500; t++) {
    const x = Math.floor(hash(t, 5, 83) * PW);
    const y = Math.floor(hash(t, 6, 83) * PH);
    const i = y * PW + x;
    if (!layer.land[i] || grassF[i]! > 0.45 || rockM[i] || path[i] || layer.toWater[i]! < 4)
      continue;
    if (t % 5 === 0) {
      put(x, y, t % 2 ? "p" : "w");
    } else {
      put(x, y, "s");
      put(x + 1, y, "S");
      put(x, y + 1, "sandLo");
    }
  }
}

// The workshop: stone walls seen from above, their faces towards the south, a plank floor inside.
const WS = { x0: 32 * TILE, y0: 13 * TILE, x1: 40 * TILE, y1: 19 * TILE };
const WALL = { inX0: 33 * TILE, inX1: 39 * TILE, inY0: 14 * TILE, inY1: 18 * TILE };

function drawWorkshop(layer: Ground): void {
  const { idx, shade } = layer;
  const K = (key: string) => keyIndex(key);
  const set = (x: number, y: number, key: string, s = 0) => {
    const i = y * PW + x;
    idx[i] = K(key);
    shade[i] = s;
  };
  // Floor planks, 4 px tall, staggered joints.
  for (let y = WALL.inY0 - 6; y < WALL.inY1; y++)
    for (let x = WALL.inX0 - 2; x < WALL.inX1 + 2; x++) {
      const row = Math.floor(y / 4);
      const joint = (x + Math.floor(hash(row, 0, 91) * 24)) % 24 === 0;
      const seam = y % 4 === 3;
      const n = noise(x, y, 11, 92) + (hash(x, y, 93) - 0.5) * 0.16;
      set(
        x,
        y,
        seam || joint
          ? "floorLo"
          : y % 4 === 0 && n > 0.4
            ? "floorHi"
            : n < 0.08
              ? "floorLo"
              : "floor",
      );
    }
  // Walls: a cap on top, and a face below it where we can see the wall's south side.
  const capTop = (key: "north" | "south") => (key === "north" ? WS.y0 + 2 : WALL.inY1);
  const stone = (x: number, y: number, face: boolean) => {
    const course = Math.floor(y / (face ? 4 : 3));
    const brick = (x + (course % 2) * 4 + Math.floor(hash(course, 1, 94) * 3)) % 8 === 0;
    const mortar = y % (face ? 4 : 3) === 0 || brick;
    const h = hash(x, y, 95);
    if (face) return mortar ? "D" : h < 0.2 ? "rockFace" : "S";
    return mortar ? "S" : h < 0.15 ? "W" : h > 0.9 ? "S" : "s";
  };
  const wallX0 = WS.x0 + 7;
  const wallX1 = WS.x1 - 7;
  // North wall: cap y0+2..y0+7, inner face to y0+15.
  for (let x = wallX0; x < wallX1; x++) {
    for (let y = capTop("north"); y < WS.y0 + 8; y++) set(x, y, stone(x, y, false));
    for (let y = WS.y0 + 8; y < WS.y0 + 16; y++) set(x, y, stone(x, y, true));
    shade[(WS.y0 + 16) * PW + x] = 2;
    shade[(WS.y0 + 17) * PW + x] = 1;
    shade[(WS.y0 + 18) * PW + x] = 1;
  }
  // Side walls: caps only.
  for (let y = capTop("north"); y < WALL.inY1 + 6; y++) {
    for (let x = wallX0; x < WALL.inX0; x++) set(x, y, stone(x, y, false));
    for (let x = WALL.inX1; x < wallX1; x++) set(x, y, stone(x, y, false));
    if (y >= WS.y0 + 8) {
      shade[y * PW + WALL.inX0] = 2;
      shade[y * PW + WALL.inX0 + 1] = 1;
    }
  }
  // South wall: cap then the outer face.
  for (let x = wallX0; x < wallX1; x++) {
    for (let y = WALL.inY1; y < WALL.inY1 + 6; y++) set(x, y, stone(x, y, false));
    for (let y = WALL.inY1 + 6; y < WALL.inY1 + 14; y++) set(x, y, stone(x, y, true));
    for (const dy of [14, 15]) {
      const i = (WALL.inY1 + dy) * PW + x;
      if (layer.land[i]) shade[i] = dy === 14 ? 2 : 1;
    }
  }
  // Ink lines along the wall tops so the building reads at 1x.
  for (let x = wallX0 - 1; x <= wallX1; x++) {
    set(x, capTop("north") - 1, "k");
    set(x, WALL.inY1 + 13, "k");
  }
  for (let y = capTop("north") - 1; y < WALL.inY1 + 14; y++) {
    set(wallX0 - 1, y, "k");
    set(wallX1, y, "k");
  }
  for (let x = WALL.inX0; x < WALL.inX1; x++) set(x, WALL.inY1 - 1, "k");
  for (let y = WS.y0 + 8; y < WALL.inY1; y++) {
    set(WALL.inX0 - 1, y, "k");
    set(WALL.inX1, y, "k");
  }
  for (let x = WALL.inX0 - 1; x <= WALL.inX1; x++) set(x, WS.y0 + 7, "k");
}

// Stamps a sprite into the terrain layer, with an ink outline round its solid pixels.
function stamp(layer: Layer, pix: Pix, x0: number, y0: number, outline = true): void {
  const solid = (x: number, y: number) => {
    const ch = pix.get(x, y);
    return ch !== "." && !(ch in ALPHA);
  };
  const ink = keyIndex("k");
  for (let y = -1; y <= pix.h; y++)
    for (let x = -1; x <= pix.w; x++) {
      const gx = x0 + x;
      const gy = y0 + y;
      if (gx < 0 || gy < 0 || gx >= PW || gy >= PH) continue;
      const ch = pix.get(x, y);
      const i = gy * PW + gx;
      if (ch !== ".") {
        if (ch in ALPHA && layer.idx[i] !== 0 && ch !== "Z") {
          layer.shade[i] = Math.max(layer.shade[i]!, 1);
          continue;
        }
        layer.idx[i] = keyIndex(ch);
        layer.shade[i] = 0;
      } else if (
        outline &&
        (solid(x - 1, y) || solid(x + 1, y) || solid(x, y - 1) || solid(x, y + 1))
      ) {
        layer.idx[i] = ink;
        layer.shade[i] = 0;
      }
    }
}

function shadowUnder(layer: Layer, cx: number, cy: number, rx: number, ry: number): void {
  for (let y = Math.floor(cy - ry); y <= cy + ry; y++)
    for (let x = Math.floor(cx - rx); x <= cx + rx; x++) {
      if (((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2 > 1) continue;
      const i = y * PW + x;
      if (layer.idx[i] === 0) layer.idx[i] = keyIndex("H");
      else layer.shade[i] = Math.max(layer.shade[i]!, 1);
    }
}

// ---- Props ----------------------------------------------------------------------------------------------------

const LH = { x: 15 * TILE, y: 24 * TILE };

function lighthouseBody(): Pix {
  const p = new Pix(32, 48);
  const cx = 16;
  // Round stone plinth.
  for (let y = 37; y < 48; y++)
    for (let x = 2; x < 30; x++) {
      const top = ((x + 0.5 - cx) / 13.5) ** 2 + ((y + 0.5 - 40) / 3.6) ** 2 <= 1;
      const face = Math.abs(x + 0.5 - cx) <= 13.5 && y >= 40 && y < 47;
      if (top && y < 41) p.set(x, y, (x + y) % 5 === 0 ? "S" : "s");
      else if (face) {
        const mortar = y % 3 === 0 || (x + (Math.floor(y / 3) % 2) * 3) % 6 === 0;
        p.set(x, y, y === 46 ? "D" : mortar ? "D" : x > 23 ? "D" : "S");
      }
    }
  // Tower, tapering, red and white bands.
  for (let y = 10; y < 40; y++) {
    const half = 8.6 - ((39 - y) / 29) * 2.6;
    for (let x = 0; x < 32; x++) {
      const rel = (x + 0.5 - cx) / half;
      if (Math.abs(rel) > 1) continue;
      const red = Math.floor((y - 10) / 6) % 2 === 1;
      let key = red ? "r" : "w";
      if (rel > 0.42) key = red ? "R" : "W";
      if (rel > 0.78) key = red ? "R" : "S";
      if (rel < -0.62) key = red ? "o" : "w";
      if (rel < -0.62 && !red) key = "Y";
      p.set(x, y, key === "Y" ? "w" : key);
    }
  }
  // Door with a step.
  for (let y = 32; y < 40; y++)
    for (let x = 13; x < 19; x++) {
      const arch = y === 32 && (x === 13 || x === 18);
      if (!arch) p.set(x, y, x === 13 || x === 18 || y === 32 ? "D" : x === 16 ? "B" : "b");
    }
  p.set(17, 36, "y");
  for (let x = 12; x < 20; x++) p.set(x, 40, "S");
  // Gallery: floor and railing.
  for (let x = 4; x < 28; x++) {
    p.set(x, 9, "d");
    p.set(x, 10, "D");
    p.set(x, 7, "n");
    if (x % 3 === 1) p.set(x, 8, "n");
  }
  // Roof.
  for (let y = 0; y < 3; y++)
    for (let x = 0; x < 32; x++) {
      const half = [1.5, 4.5, 6.8][y]!;
      const rel = (x + 0.5 - cx) / half;
      if (Math.abs(rel) <= 1) p.set(x, y, y === 0 ? "n" : rel > 0.35 ? "R" : "r");
    }
  return p;
}

// The lamp room and the tower's windows, dark or burning.
function lighthouseLamp(lit: boolean): Pix {
  const p = new Pix(32, 48);
  for (let y = 3; y < 7; y++)
    for (let x = 10; x < 22; x++) {
      const post = x === 10 || x === 21 || x === 14 || x === 17;
      if (post) p.set(x, y, "n");
      else if (lit)
        p.set(
          x,
          y,
          y === 4 && x > 14 && x < 17 ? "Y" : y >= 4 && y <= 5 && x > 11 && x < 20 ? "Y" : "O",
        );
      else p.set(x, y, x === 12 && y === 4 ? "C" : x === 19 && y === 5 ? "C" : "G");
    }
  for (const [x, y] of [
    [15, 19],
    [16, 19],
    [15, 20],
    [16, 20],
    [15, 27],
    [16, 27],
  ] as const)
    p.set(x, y, lit ? "O" : "G");
  if (lit) {
    p.set(15, 19, "Y");
    p.set(15, 27, "Y");
  }
  return p;
}

const BEACON = { x: 29 * TILE, y: 2 * TILE };

function beaconBase(): Pix {
  const p = new Pix(32, 32);
  const cx = 16;
  for (let y = 12; y < 31; y++)
    for (let x = 0; x < 32; x++) {
      const top = ((x + 0.5 - cx) / 12.5) ** 2 + ((y + 0.5 - 20) / 5) ** 2 <= 1;
      const face = Math.abs(x + 0.5 - cx) <= 12.5 && y >= 20 && y < 30;
      if (top) {
        const ring = ((x + 0.5 - cx) / 12.5) ** 2 + ((y + 0.5 - 20) / 5) ** 2 > 0.62;
        p.set(x, y, ring ? ((x + y) % 4 === 0 ? "S" : "s") : (x + y) % 3 === 0 ? "W" : "s");
      } else if (face) {
        const mortar = y % 3 === 2 || (x + (Math.floor(y / 3) % 2) * 2) % 5 === 0;
        p.set(x, y, y === 29 ? "D" : mortar ? "D" : x > 23 ? "D" : x < 7 ? "s" : "S");
      }
    }
  // A compass rose cut into the stone.
  for (const [x, y] of [
    [16, 17],
    [16, 23],
    [10, 20],
    [22, 20],
  ] as const)
    p.set(x, y, "S");
  return p;
}

function beaconTop(lit: boolean, aimed: boolean): Pix {
  const p = new Pix(64, 48);
  const oy = 16;
  const win = lit ? "Y" : "G";
  const glow = lit ? "O" : "C";
  if (!aimed) {
    // The housing faces south, at nobody.
    for (let y = 2; y < 21; y++)
      for (let x = 9; x < 23; x++) {
        if (y < 5) {
          const half = 1 + y * 2;
          if (Math.abs(x + 0.5 - 16) <= half) p.set(x, oy + y - 4, y === 2 ? "n" : "d");
          continue;
        }
        const side = x === 9 || x === 22;
        const frame = y === 5 || y === 18;
        const window = x >= 12 && x <= 19 && y >= 8 && y <= 15;
        p.set(
          x,
          oy + y - 4,
          window
            ? x === 13 && y === 9
              ? "w"
              : (x === 12 || x === 19 || y === 8 || y === 15) && lit
                ? glow
                : win
            : frame
              ? "o"
              : side
                ? "N"
                : "n",
        );
      }
    if (lit)
      for (let y = 0; y < 12; y++)
        for (let x = 0; x < 32; x++) {
          const across = Math.abs(x + 0.5 - 16);
          if (across < 2 + (12 - y) * 0.35 && p.get(x, y) === ".") p.set(x, y, "Z");
        }
  } else {
    // Turned to the north-east: the window looks up and right, towards the fog.
    const c = { x: 16, y: 18 };
    const ux = Math.SQRT1_2;
    const uy = -Math.SQRT1_2;
    for (let y = 0; y < 48; y++)
      for (let x = 0; x < 64; x++) {
        const dx = x + 0.5 - c.x;
        const dy = (y + 0.5 - (c.y + oy - 4)) * 1.15;
        const a = dx * ux + dy * uy;
        const b = -dx * uy + dy * ux;
        if (Math.abs(a) <= 6.5 && Math.abs(b) <= 6) {
          const front = a > 4;
          const window = front && Math.abs(b) <= 3.5;
          p.set(x, y, window ? win : a > 3 ? "o" : b > 3.5 ? "N" : "n");
        }
      }
    // A brass needle on the drum points the same way.
    for (let i = 0; i < 4; i++) p.set(18 + i, oy + 10 - i, "r");
    if (lit)
      for (let y = 0; y < 48; y++)
        for (let x = 0; x < 64; x++) {
          if (p.get(x, y) !== ".") continue;
          const dx = x + 0.5 - 22;
          const dy = y + 0.5 - (oy + 8);
          const along = dx * ux + dy * uy;
          const across = Math.abs(-dx * uy + dy * ux);
          if (along > 0 && across < 2.5 + along * 0.32 && along < 44) p.set(x, y, "Z");
        }
  }
  return p;
}

const WRECK = { x: 29 * TILE - 4, y: 8 * TILE - 4 };

function wreck(): Pix {
  const p = new Pix(56, 40);
  const c = { x: 28, y: 21 };
  // The bow points up and to the left; the stern has gone under.
  const ax = -0.88;
  const ay = -0.47;
  for (let y = 0; y < 40; y++)
    for (let x = 0; x < 56; x++) {
      const dx = x + 0.5 - c.x;
      const dy = (y + 0.5 - c.y) * 1.25;
      const u = dx * ax + dy * ay;
      const w = -dx * ay + dy * ax;
      const half =
        u > 0
          ? 9 * Math.sqrt(Math.max(0, 1 - (u / 23) ** 2.2))
          : 9 * Math.sqrt(Math.max(0, 1 - (u / 21) ** 2));
      if (Math.abs(w) > half) continue;
      const rim = Math.abs(w) > half - 1.8;
      const sunk = u < -4 + noise(x, y, 5, 101) * 6;
      const rib = Math.abs(((u % 5) + 5) % 5) < 1 && !rim;
      let key = rim ? (w < 0 ? "t" : "T") : rib ? "b" : Math.abs(w) < 1 && u > -2 ? "T" : "B";
      if (sunk) key = rim ? "C" : "Q";
      p.set(x, y, key);
    }
  // A broken mast lying across the deck and into the water.
  for (let i = 0; i < 24; i++) {
    const x = 26 + i * 0.95;
    const y = 12 + i * 0.12;
    const under = i > 17;
    p.set(x, y, under ? "Q" : "T");
    p.set(x, y + 1, under ? "Q" : "b");
  }
  // Foam where the hull meets the water.
  for (let y = 1; y < 39; y++)
    for (let x = 1; x < 55; x++) {
      const here = p.get(x, y);
      if (here !== "Q" && here !== "C") continue;
      const dry = [p.get(x - 1, y), p.get(x + 1, y), p.get(x, y - 1), p.get(x, y + 1)].some(
        (n) => "tTbB".includes(n) && n !== ".",
      );
      if (dry && hash(x, y, 102) < 0.7) p.set(x, y, "F");
    }
  return p;
}

const ROCK = { x: 4 * TILE - 3, y: 23 * TILE - 6 };

// Gull Rock: a sheer stack, a flat top streaked white, and a ledge on its bay side.
function gullRock(): Pix {
  const p = new Pix(54, 56);
  const top = { x: 27, y: 15, rx: 19, ry: 8 };
  const baseY = 50;
  const inTop = (x: number, y: number) =>
    ((x + 0.5 - top.x) / top.rx) ** 2 + ((y + 0.5 - top.y) / top.ry) ** 2 <= 1;
  for (let y = 0; y < 56; y++)
    for (let x = 0; x < 54; x++) {
      const wob = (noise(x, y, 4, 111) - 0.5) * 3;
      const flare = Math.max(0, (y - 30) / 20) * 4;
      const inFace =
        Math.abs(x + 0.5 - top.x) <= top.rx + flare + wob && y >= top.y && y <= baseY + wob * 0.6;
      if (inTop(x, y + wob * 0.4)) {
        const n = noise(x, y, 4, 112) + (hash(x, y, 113) - 0.5) * 0.2;
        const rim = !inTop(x, y - 1.5);
        p.set(
          x,
          y,
          rim
            ? "rockHi"
            : Math.abs(noise(x, y, 6, 114) - 0.5) < 0.04
              ? "rockLo"
              : n > 0.6
                ? "rockHi"
                : "rock",
        );
      } else if (inFace) {
        const depth = y - top.y;
        const stratum =
          (x + Math.floor(noise(x, y, 5, 115) * 4)) % 5 === 0 ||
          (y + Math.floor(noise(x, y, 9, 116) * 3)) % 7 === 0;
        const dark = x + 0.5 > top.x + top.rx * 0.45 + flare * 0.5;
        const wet = y > baseY - 4 + wob;
        p.set(
          x,
          y,
          wet
            ? "rockDeep"
            : stratum
              ? "rockDeep"
              : dark
                ? "rockFace"
                : depth < 6
                  ? "rockLo"
                  : "rockFace",
        );
        if (!dark && !stratum && !wet && hash(x, y, 117) < 0.12) p.set(x, y, "rockLo");
      }
    }
  // The ledge on the bay side.
  const ledge = {
    x: SPOT_TILES.ledge.x * TILE + 8 - ROCK.x + 2,
    y: SPOT_TILES.ledge.y * TILE + 10 - ROCK.y,
  };
  for (let y = ledge.y - 4; y <= ledge.y + 4; y++)
    for (let x = ledge.x - 9; x <= ledge.x + 9; x++) {
      const e = ((x + 0.5 - ledge.x) / 8.5) ** 2 + ((y + 0.5 - ledge.y) / 3) ** 2;
      if (e <= 1) p.set(x, y, y < ledge.y - 1 ? "rockHi" : "rock");
      else if (e <= 1.9 && y > ledge.y) p.set(x, y, "rockDeep");
    }
  // Guano: white streaks from the top's rim and the ledge, and splashes on top.
  for (let x = 2; x < 52; x++) {
    if (hash(x, 0, 118) > 0.32) continue;
    let y = 0;
    while (y < 56 && !(p.get(x, y) !== "." && !inTop(x, y) && y > top.y)) y++;
    const length = 3 + Math.floor(hash(x, 1, 118) * 12);
    for (let k = 0; k < length && y + k < baseY - 3; k++)
      if (p.get(x, y + k) !== ".") p.set(x, y + k, k < 2 ? "w" : "W");
  }
  for (let x = ledge.x - 7; x < ledge.x + 7; x++) {
    if (hash(x, 2, 118) > 0.45) continue;
    const length = 2 + Math.floor(hash(x, 3, 118) * 7);
    for (let k = 2; k < length + 2; k++)
      if (p.get(x, ledge.y + k) !== ".") p.set(x, ledge.y + k, "W");
  }
  for (let t = 0; t < 46; t++) {
    const x = Math.floor(hash(t, 4, 118) * 54);
    const y = Math.floor(hash(t, 5, 118) * 24);
    if (inTop(x, y) && p.get(x, y) !== ".") p.set(x, y, t % 3 ? "w" : "W");
  }
  // A scrape of straw where the gull nests, without a nest of its own: the nest is a line in the ledger.
  const nest = {
    x: SPOT_TILES.nest.x * TILE + 8 - ROCK.x,
    y: SPOT_TILES.nest.y * TILE + 12 - ROCK.y,
  };
  for (let t = 0; t < 14; t++) {
    const a = (t / 14) * Math.PI * 2;
    p.set(nest.x + Math.cos(a) * 6, nest.y + Math.sin(a) * 2.5, t % 2 ? "t" : "T");
  }
  return p;
}

function hearth(): Pix {
  return fromRows([
    "................",
    "................",
    "..DsSsDsSsDsS...",
    ".SsWssSsWsssSsD.",
    ".sSDDDDDDDDDSsS.",
    ".SDNNNNNNNNNDSs.",
    ".sDNdNNNsNNNDsS.",
    ".SDNNNBNNNdNDSs.",
    ".sDNNdNNBNNNDsS.",
    ".SDNNNNNNNNNDSs.",
    ".sSDDDDDDDDDSsS.",
    ".SsWssSsWssSsSD.",
    ".DSDSSDSSDSSDSD.",
    "..DDDDDDDDDDDD..",
    "................",
    "................",
  ]);
}

function shelf(): Pix {
  return fromRows([
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "TttttttttttttttT",
    "TtTtttttttTttttT",
    "TttttttTttttttTT",
    "TTTTTTTTTTTTTTTT",
    "bbbbbbbbbbbbbbbb",
    "bBbbbbbBbbbbbbBb",
    "bbbbbbbbbbbbbbbb",
    "BbB..........BbB",
    "BBB..........BBB",
    "................",
  ]);
}

function board(): Pix {
  return fromRows([
    "................",
    ".bbbbbbbbbbbbbb.",
    ".bTTTTTTTTTTTTb.",
    ".bTwwwTTTwwwwTb.",
    ".bTwwrTTTwrwwTb.",
    ".bTwkwTTTwkkwTb.",
    ".bTwwwTwwwwwwTb.",
    ".bTTTTTwrwwwTTb.",
    ".bTwwwwwkkwwTTb.",
    ".bTwrwwwwwwTTTb.",
    ".bTwkkwTTTTTTTb.",
    ".bbbbbbbbbbbbbb.",
    "...B........B...",
    "...b........b...",
    "...b........b...",
    "................",
  ]);
}

function lampBase(): Pix {
  return fromRows([
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "................",
    "....dddddddd....",
    "...dNNNNNNNNd...",
    "....dddddddd....",
    "...sssssssssS...",
    "...SsSSSSSSSD...",
    "...SSSSSSSSDD...",
    "...SDSSDSSDDD...",
    "...DDDDDDDDDD...",
    "................",
  ]);
}

function barrel(burst: boolean): Pix {
  if (!burst)
    return fromRows([
      "................",
      "................",
      "....BTTTTTTB....",
      "...BtttTtttTB...",
      "...BtTttttTtB...",
      "...BBTTTTTTBB...",
      "...dddddddddd...",
      "...bTbtbTbtbB...",
      "...bTbtbTbtbB...",
      "...bTbtbTbtbB...",
      "...dddddddddd...",
      "...bTbtbTbtbB...",
      "...bTbtbTbtbB...",
      "...dddddddddd...",
      "....BBBBBBBB....",
      "................",
    ]);
  return fromRows([
    "................",
    "................",
    "................",
    "................",
    "................",
    "..TTTb......bb..",
    "......Tb..bT....",
    "..dddd....ddddd.",
    ".d....d..d.BTB.d",
    ".d.TT.d..d.....d",
    "..dddd....ddddd.",
    ".bb.....TTTb....",
    "...bTT......bbT.",
    "......bTb.......",
    "................",
    "................",
  ]);
}

function gate(open: boolean): Pix {
  if (open)
    return fromRows([
      "................",
      "................",
      "DD............DD",
      "Ds............sD",
      "Dsb..........bsD",
      "DsTb........bTsD",
      "DsTb........bTsD",
      "DsTb........bTsD",
      "DDTb........bTDD",
      "DSTb........bTSD",
      "DSTb........bTSD",
      "DSTb........bTSD",
      "DSTb........bTSD",
      "DSTb........bTSD",
      "DST..........TSD",
      "DD............DD",
    ]);
  return fromRows([
    "................",
    "................",
    "DDDDDDDDDDDDDDDD",
    "DsBbbbbbbbbbbbsD",
    "DsbTbtTbbTtbTbsD",
    "DsbTbtTbbTtbTbsD",
    "DsddddddddddddsD",
    "DsbTbtTbbTtbTbsD",
    "DDbTbtTbbTtbTbDD",
    "DSbTbtTbbTtbTbSD",
    "DSbTbtTyyTtbTbSD",
    "DSddddddddddddSD",
    "DSbTbtTbbTtbTbSD",
    "DSbTbtTbbTtbTbSD",
    "DSBBBBBBBBBBBBSD",
    "DDDDDDDDDDDDDDDD",
  ]);
}

function tilesOf(ch: string): Tile[] {
  const found: Tile[] = [];
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) if (at(x, y) === ch) found.push({ x, y });
  return found;
}

// The ruined cottage: every = tile is a wall's footprint, joined to the = tiles beside it, raised to a broken height.
function ruinWalls(tiles: readonly Tile[]): { pix: Pix; x0: number; y0: number } {
  const x0 = Math.min(...tiles.map((t) => t.x)) * TILE;
  const y0 = (Math.min(...tiles.map((t) => t.y)) - 1) * TILE;
  const w = (Math.max(...tiles.map((t) => t.x)) + 1) * TILE - x0;
  const h = (Math.max(...tiles.map((t) => t.y)) + 1) * TILE - y0;
  const foot = new Uint8Array(w * h);
  const box = (ax: number, ay: number, bx: number, by: number) => {
    for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) foot[(y - y0) * w + x - x0] = 1;
  };
  for (const t of tiles) {
    const px = t.x * TILE;
    const py = t.y * TILE;
    box(px + 5, py + 9, px + 11, py + 14);
    if (at(t.x + 1, t.y) === "=") box(px + 8, py + 9, px + 16, py + 14);
    if (at(t.x - 1, t.y) === "=") box(px, py + 9, px + 8, py + 14);
    if (at(t.x, t.y - 1) === "=") box(px + 5, py, px + 11, py + 14);
    if (at(t.x, t.y + 1) === "=") box(px + 5, py + 9, px + 11, py + 16);
  }
  const pix = new Pix(w, h);
  // North to south, so each wall's cap covers the face of the wall behind it.
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (!foot[y * w + x]) continue;
      const gx = x + x0;
      const gy = y + y0;
      const tall = Math.max(
        1,
        Math.round(noise(gx, gy, 9, 191) * 7 + hash(gx >> 2, gy >> 2, 192) * 2 - 1),
      );
      for (let k = 0; k < tall; k++) {
        const fy = gy - k;
        const joint = (gx + (Math.floor(fy / 3) % 2) * 3) % 6 === 0;
        pix.set(x, y - k, k === 0 || fy % 3 === 0 || joint ? "D" : "S");
      }
      const cy = gy - tall;
      const moss = noise(gx, cy, 5, 193) > 0.62 && hash(gx, cy, 194) < 0.7;
      const mortar = cy % 3 === 0 || (gx + (Math.floor(cy / 3) % 2) * 4) % 8 === 0;
      pix.set(x, y - tall, moss ? "grassLo" : mortar ? "S" : hash(gx, cy, 195) < 0.2 ? "W" : "s");
    }
  // Fallen stones at the walls' feet.
  for (let t = 0; t < tiles.length * 2; t++) {
    const near = tiles[t % tiles.length]!;
    const x = near.x * TILE - x0 + 8 + Math.round((hash(t, 1, 196) - 0.5) * 26);
    const y = near.y * TILE - y0 + 12 + Math.round((hash(t, 2, 196) - 0.5) * 14);
    if (pix.get(x, y) !== "." || pix.get(x + 1, y) !== "." || foot[y * w + x]) continue;
    pix.set(x, y, "S");
    pix.set(x + 1, y, "D");
  }
  return { pix, x0, y0 };
}

// A round stone well under a little shingled roof, its bucket wound up.
function well(): Pix {
  return fromRows([
    "...BTTTTTTTTB...",
    "..BTttttttttTB..",
    ".BTtTtTtTtTtTtB.",
    ".BBBBBBBBBBBBBB.",
    "...b........b...",
    "...b..dddd..b...",
    "...b....t...b...",
    "...b...TTt..b...",
    "..sWsSsBBsWsSs..",
    ".sSDDDDDDDDDDSs.",
    ".WDNNNNNNNNNNDW.",
    ".sDNNNNNNCNNNDs.",
    ".SsDDDDDDDDDDsS.",
    ".SDSSDSSDSSDSSD.",
    ".DSSDSSDSSDSSDD.",
    "..DDDDDDDDDDDD..",
  ]);
}

// A boulder in the grass, a little different on every tile. One against a cliff is bigger, and leans into it.
function boulder(seed: number, big: boolean): Pix {
  const p = new Pix(16, 16);
  const rx = big ? 7.4 : 5.8 + hash(seed, 1, 197) * 1.6;
  const ry = big ? 6 : 4.6 + hash(seed, 2, 197) * 1.2;
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const dx = (x + 0.5 - 8) / rx;
      const dy = (y + 0.5 - 9) / ry;
      if (dx * dx + dy * dy + (noise(x + seed * 16, y, 3, 198) - 0.5) * 0.6 > 1) continue;
      const key =
        dy > 0.4 ? (dy > 0.75 ? "rockDeep" : "rockFace") : dy + dx * 0.4 < -0.5 ? "rockHi" : "rock";
      p.set(x, y, key === "rock" && dx > 0.5 ? "rockLo" : key);
    }
  return p;
}

function stampRuins(layer: Ground): void {
  const walls = tilesOf("=");
  if (walls.length) {
    const { pix, x0, y0 } = ruinWalls(walls);
    stamp(layer, pix, x0, y0);
  }
  for (const t of tilesOf("O")) {
    shadowUnder(layer, t.x * TILE + 8, t.y * TILE + 14, 8, 2);
    stamp(layer, well(), t.x * TILE, t.y * TILE - 2);
  }
  for (const t of tilesOf("*")) {
    const lean = (at(t.x + 1, t.y) === "#" ? 3 : 0) - (at(t.x - 1, t.y) === "#" ? 3 : 0);
    shadowUnder(layer, t.x * TILE + 9 + lean, t.y * TILE + 14, 7, 2);
    stamp(layer, boulder(t.x * 31 + t.y, lean !== 0), t.x * TILE + lean, t.y * TILE + 1);
  }
}

function pole(layer: Layer, x: number, fromY: number, toY: number): void {
  const ink = keyIndex("k");
  for (let y = fromY; y < toY; y++) {
    layer.idx[y * PW + x] = keyIndex(y === fromY ? "y" : "t");
    layer.shade[y * PW + x] = 0;
    for (const dx of [-1, 1]) layer.idx[y * PW + x + dx] = ink;
  }
  layer.idx[(fromY - 1) * PW + x] = ink;
}

function stampStatic(layer: Ground): void {
  const at = (spot: keyof typeof SPOT_TILES) => ({
    x: SPOT_TILES[spot].x * TILE,
    y: SPOT_TILES[spot].y * TILE,
  });
  stampRuins(layer);
  shadowUnder(layer, ROCK.x + 31, ROCK.y + 51, 26, 6);
  stamp(layer, gullRock(), ROCK.x, ROCK.y);
  stamp(layer, wreck(), WRECK.x, WRECK.y);
  shadowUnder(layer, LH.x + 19, LH.y + 46, 15, 3);
  stamp(layer, lighthouseBody(), LH.x, LH.y);
  shadowUnder(layer, BEACON.x + 18, BEACON.y + 30, 14, 3);
  stamp(layer, beaconBase(), BEACON.x, BEACON.y);
  const lamp = at("lamp");
  shadowUnder(layer, lamp.x + 9, lamp.y + 15, 7, 2);
  stamp(layer, lampBase(), lamp.x, lamp.y);
  stamp(layer, hearth(), at("hearth").x, at("hearth").y);
  stamp(layer, shelf(), at("shelf").x, at("shelf").y);
  stamp(layer, board(), at("board").x, at("board").y);
  // Pennant poles, where the renderer hangs the flags (the flag canvas's pole is its column 1).
  pole(layer, 4 * TILE + 1, 22 * TILE - 2, ROCK.y + 12);
  pole(layer, 16 * TILE + 1, 23 * TILE - 2, LH.y + 1);
}

function stampState(layer: Layer, state: TerrainState): void {
  stamp(layer, lighthouseLamp(state.lampLit), LH.x, LH.y, false);
  stamp(layer, beaconTop(state.beacon.lit, state.beacon.aimed), BEACON.x, BEACON.y - 16 + 4);
  const g = GATE_TILE;
  stamp(layer, gate(state.gateOpen), g.x * TILE, g.y * TILE, false);
  if (state.gateOpen) {
    // The threshold: floor shows through the open gate.
    for (let y = g.y * TILE + 2; y < g.y * TILE + 16; y++)
      for (let x = g.x * TILE + 3; x < g.x * TILE + 13; x++) {
        const i = y * PW + x;
        layer.idx[i] = keyIndex(y % 4 === 3 ? "floorLo" : "floor");
        layer.shade[i] = y < g.y * TILE + 8 ? 1 : 0;
      }
  }
  const b = SPOT_TILES.barrel;
  if (!state.barrelBurst) shadowUnder(layer, b.x * TILE + 9, b.y * TILE + 15, 6, 2);
  stamp(layer, barrel(state.barrelBurst), b.x * TILE, b.y * TILE);
}

// The pixels of a picture of the whole island from one index up to another.
type Band = { pixels: Uint32Array; data: Uint8ClampedArray; from: number; to: number };

// Bakes a picture of the whole island `rows` rows at a time, pausing after each band but the last.
function* bands(rows: number, fill: (band: Band) => void) {
  const canvas = makeCanvas(PW, PH);
  const ctx = context(canvas);
  const image = ctx.createImageData(PW, PH);
  const data = image.data;
  const pixels = new Uint32Array(data.buffer, data.byteOffset, data.length >> 2);
  for (let y = 0; ; y += rows) {
    fill({ pixels, data, from: y * PW, to: Math.min(PH, y + rows) * PW });
    ctx.putImageData(image, 0, 0, 0, y, PW, rows);
    if (y + rows >= PH) return canvas;
    yield;
  }
}

// Runs a bake through to its end.
function done<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function paint(layer: Layer, light: Light, { pixels, data, from, to }: Band) {
  const table = rgbaTable(light);
  const words = rgbaWords(light);
  const deep = light === "morning" ? [0.78, 0.7, 0.72] : [0.72, 0.74, 0.86];
  for (let i = from; i < to; i++) {
    const k = layer.idx[i]!;
    if (k === 0) continue;
    const s = layer.shade[i]!;
    if (s === 0) {
      pixels[i] = words[k]!;
      continue;
    }
    const o = i * 4;
    const f = s === 1 ? 0.84 : 0.68;
    data[o] = table[k * 4]! * f * (deep[0]! / 0.72);
    data[o + 1] = table[k * 4 + 1]! * f * (deep[1]! / 0.74);
    data[o + 2] = table[k * 4 + 2]! * f * (deep[2]! / 0.86);
    data[o + 3] = table[k * 4 + 3]!;
  }
}

const terrainCache = new Map<string, HTMLCanvasElement>();

export function terrain(light: Light, state: TerrainState): HTMLCanvasElement {
  return done(terrainSteps(light, state, PH));
}

// The terrain of `light` and `state`, baked `rows` rows a step unless it's kept.
function* terrainSteps(light: Light, state: TerrainState, rows: number) {
  const key = `${light}|${+state.gateOpen}${+state.barrelBurst}${+state.lampLit}${+state.beacon.lit}${+state.beacon.aimed}`;
  const hit = terrainCache.get(key);
  if (hit) {
    terrainCache.delete(key);
    terrainCache.set(key, hit);
    return hit;
  }
  const base = ground();
  const layer: Layer = { idx: base.idx.slice(), shade: base.shade.slice() };
  stampState(layer, state);
  const canvas = yield* bands(rows, (band) => paint(layer, light, band));
  terrainCache.set(key, canvas);
  if (terrainCache.size > 6) terrainCache.delete(terrainCache.keys().next().value!);
  return canvas;
}

// Bakes the still water of `light` and its terrain for `state` ahead of time, `rows` rows a step, so the light can
// come in without a pause. What it bakes is kept where `waterBase` and `terrain` look first.
export function* bakeAhead(light: Light, state: TerrainState, rows: number): Generator<void, void> {
  if (!waterCache.has(light)) yield* waterSteps(light, rows);
  yield* terrainSteps(light, state, rows);
}

// Taller grass the wind can bend: three blades leaning by `lean`, baked once per light.
export function tuft(lean: -1 | 0 | 1, light: Light): HTMLCanvasElement {
  return cached(`tuft${lean}${light}`, () => {
    const p = new Pix(9, 6);
    for (const [x, h] of [
      [2, 5],
      [4, 6],
      [6, 4],
    ] as const)
      for (let k = 0; k < h; k++)
        p.set(x + Math.round(lean * (k / h) ** 2 * 2.4), 5 - k, k < h / 2 ? "e" : "g");
    return bakeRows(p.rows(), light, false);
  });
}

let tuftMemo: readonly Tile[] | null = null;

// Where the tufts grow: deep in the grass, clear of paths, rock, and props, in pixels.
export function tuftSpots(): readonly Tile[] {
  if (tuftMemo) return tuftMemo;
  const g = ground();
  const grass = new Set(["grass", "grassLo", "grassHi", "grassDeep"].map(keyIndex));
  const ok = (x: number, y: number) => grass.has(g.idx[y * PW + x]!) && g.toWater[y * PW + x]! > 8;
  const out: Tile[] = [];
  for (let t = 0; t < 1400 && out.length < 90; t++) {
    const x = 6 + Math.floor(hash(t, 1, 91) * (PW - 12));
    const y = 8 + Math.floor(hash(t, 2, 91) * (PH - 10));
    if (ok(x - 4, y) && ok(x + 4, y) && ok(x - 4, y - 6) && ok(x + 4, y - 6)) out.push({ x, y });
  }
  tuftMemo = out;
  return out;
}

// A soft round light, drawn with "lighter" for anything that glows.
export function glow(rgb: string): HTMLCanvasElement {
  return cached(`glow${rgb}`, () => {
    const canvas = makeCanvas(64, 64);
    const ctx = context(canvas);
    const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, `rgba(${rgb},0.9)`);
    g.addColorStop(0.35, `rgba(${rgb},0.35)`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
    return canvas;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Water: a still base per light, then foam drifting with each current, lapping shore foam, and glitter.
// Every frame is a handful of drawImage calls over the view; nothing loops over pixels after the first bake.

type Body = "sea" | "bay" | "strait" | "stream";
const BODIES: readonly Body[] = ["sea", "bay", "strait", "stream"];
const BODY_OF: Readonly<Record<string, Body>> = {
  "~": "sea",
  b: "bay",
  t: "strait",
  s: "stream",
  W: "strait",
  "^": "bay",
};

// Pixels per second along each current, and the foam tile it scrolls.
const FLOW: Readonly<
  Record<Body, { dx: number; dy: number; speed: number; w: number; h: number; count: number }>
> = {
  sea: { dx: 1, dy: 0.25, speed: 2.5, w: 64, h: 48, count: 10 },
  bay: { dx: 1, dy: 0, speed: 5, w: 64, h: 32, count: 9 },
  strait: { dx: 0, dy: -1, speed: 7, w: 32, h: 64, count: 9 },
  stream: { dx: 1, dy: 0, speed: 16, w: 48, h: 16, count: 6 },
};

interface WaterShape {
  readonly masks: Readonly<Record<Body, HTMLCanvasElement>>;
  readonly open: HTMLCanvasElement;
  // Each mask's bounds, by body and then the open water, in pixels.
  readonly boxes: readonly { x0: number; y0: number; x1: number; y1: number }[];
  // The colour key of every pixel of still water, and the pixels of each ring of shore foam. Light only recolours them.
  readonly keys: Uint8Array;
  readonly rings: readonly [Int32Array, Int32Array];
}

interface WaterLight {
  readonly base: HTMLCanvasElement;
  readonly foam: Readonly<Record<Body, CanvasPattern>>;
  readonly rings: readonly [HTMLCanvasElement, HTMLCanvasElement];
  readonly glitter: readonly CanvasPattern[];
}

let shapeMemo: WaterShape | null = null;
let scratch: HTMLCanvasElement | null = null;

function scratchContext(w: number, h: number): CanvasRenderingContext2D {
  scratch ??= makeCanvas(w, h);
  if (scratch.width < w || scratch.height < h) {
    scratch.width = Math.max(scratch.width, w);
    scratch.height = Math.max(scratch.height, h);
  }
  return context(scratch);
}

function bodyAt(px: number, py: number): Body {
  const tx = Math.floor(px / TILE);
  const ty = Math.floor(py / TILE);
  const own = BODY_OF[at(tx, ty)];
  if (own) return own;
  let best: Body = "sea";
  let bestD = Infinity;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const b = BODY_OF[at(tx + dx, ty + dy)];
      if (!b) continue;
      const ex = (tx + dx) * TILE + 8 - px;
      const ey = (ty + dy) * TILE + 8 - py;
      const d = ex * ex + ey * ey;
      if (d < bestD) {
        bestD = d;
        best = b;
      }
    }
  return best;
}

function waterShape(): WaterShape {
  if (shapeMemo) return shapeMemo;
  const g = ground();
  const table = rgbaTable("morning");
  const solid = new Uint8Array(PW * PH);
  for (let i = 0; i < solid.length; i++) {
    const k = g.idx[i]!;
    solid[i] = k !== 0 && table[k * 4 + 3] === 255 ? 1 : 0;
  }
  const toLand = distanceTo(solid, 1);
  const body = new Uint8Array(PW * PH);
  // A tile with the one body all round it stays that body, however the noise blends it.
  const calm = Array.from({ length: WIDTH * HEIGHT }, (_, o) => {
    const [x, y] = [o % WIDTH, Math.floor(o / WIDTH)];
    const b = BODY_OF[at(x, y)];
    return [-1, 0, 1].every((d) => [-1, 0, 1].every((e) => BODY_OF[at(x + e, y + d)] === b)) && b;
  });
  for (let py = 0; py < PH; py++)
    for (let px = 0; px < PW; px++) {
      // Only water off the shore has a body, and only near another body does it need working out.
      if (toLand[py * PW + px]! <= 1) continue;
      const still = calm[Math.floor(py / TILE) * WIDTH + Math.floor(px / TILE)];
      if (still) {
        body[py * PW + px] = BODIES.indexOf(still);
        continue;
      }
      // Blend the borders between bodies with a little noise so the sea and the strait don't meet on a grid line.
      const jx = px + (noise(px, py, 9, 131) - 0.5) * 14;
      const jy = py + (noise(px, py, 9, 132) - 0.5) * 14;
      body[py * PW + px] = BODIES.indexOf(bodyAt(jx, jy));
    }
  const boxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const mask = (keep: (i: number) => boolean) => {
    const canvas = makeCanvas(PW, PH);
    const ctx = context(canvas);
    const image = ctx.createImageData(PW, PH);
    const box = { x0: PW, y0: PH, x1: 0, y1: 0 };
    for (let i = 0; i < solid.length; i++)
      if (keep(i)) {
        image.data[i * 4 + 3] = 255;
        [box.x0, box.x1] = [Math.min(box.x0, i % PW), Math.max(box.x1, (i % PW) + 1)];
        [box.y0, box.y1] = [Math.min(box.y0, (i / PW) | 0), ((i / PW) | 0) + 1];
      }
    boxes.push(box);
    ctx.putImageData(image, 0, 0);
    return canvas;
  };
  const masks = Object.fromEntries(
    BODIES.map((b, n) => [
      b,
      mask((i) => body[i] === n && toLand[i]! >= (b === "stream" ? 2 : 3.5)),
    ]),
  ) as Record<Body, HTMLCanvasElement>;
  const open = mask((i) => toLand[i]! > 9 && body[i] !== 3);

  const levels = BODIES.map((b) => [
    keyIndex(`${b}Shoal`),
    keyIndex(`${b}Shallow`),
    keyIndex(b),
    keyIndex(`${b}Deep`),
  ]);
  const foam = keyIndex("foam");
  const foamDim = keyIndex("foamDim");
  const keys = new Uint8Array(PW * PH);
  for (let py = 0; py < PH; py++)
    for (let px = 0; px < PW; px++) {
      const i = py * PW + px;
      const d = toLand[i]!;
      const b = body[i]!;
      const jitter = (hash(px, py, 141) - 0.5) * 2.4 + (noise(px, py, 14, 142) - 0.5) * 7;
      const depth = d + jitter;
      let k: number;
      if (d <= 1) k = foam;
      else if (d <= 2 && hash(px, py, 143) < 0.5) k = foamDim;
      else {
        const lv = levels[b]!;
        const deepAt = b === 3 ? 99 : b === 2 ? 15 : 19;
        k = depth < 4.5 ? lv[0]! : depth < 10 ? lv[1]! : depth < deepAt ? lv[2]! : lv[3]!;
        // Long, still swells on open water.
        if (k === lv[3] && noise(px * 0.3, py, 5, 144) > 0.74) k = lv[2]!;
      }
      keys[i] = k;
    }
  const ring = (from: number, to: number, seed: number) => {
    const out: number[] = [];
    for (let i = 0; i < toLand.length; i++) {
      const d = toLand[i]!;
      if (d < from || d >= to) continue;
      if (noise(i % PW, (i / PW) | 0, 5, seed) < 0.38) continue;
      out.push(i);
    }
    return Int32Array.from(out);
  };
  shapeMemo = {
    masks,
    open,
    boxes,
    keys,
    rings: [ring(1.5, 3.2, 171), ring(3.6, 5.4, 172)],
  };
  return shapeMemo;
}

// Every light stays baked once seen, so going back to a light never bakes it again.
const waterCache = new Map<Light, WaterLight>();

function waterFor(light: Light): WaterLight {
  return waterCache.get(light) ?? done(waterSteps(light, PH));
}

function* waterSteps(light: Light, rows: number): Generator<void, WaterLight> {
  const shape = waterShape();
  const table = rgbaTable(light);
  const words = rgbaWords(light);
  const keys = shape.keys;
  const base = yield* bands(rows, ({ pixels, from, to }) => {
    for (let i = from; i < to; i++) pixels[i] = words[keys[i]!]!;
  });

  const foam = keyIndex("foam");
  const foamDim = keyIndex("foamDim");
  const sctx = scratchContext(64, 64);
  const tint = (rgb: Uint8ClampedArray, a: number) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;
  const foamRgb = table.subarray(foam * 4, foam * 4 + 3);
  const dimRgb = table.subarray(foamDim * 4, foamDim * 4 + 3);
  const foamPatterns = {} as Record<Body, CanvasPattern>;
  for (const b of BODIES) {
    const f = FLOW[b];
    const tile = makeCanvas(f.w, f.h);
    const t = context(tile);
    for (let n = 0; n < f.count; n++) {
      const x = Math.floor(hash(n, 1, 151 + BODIES.indexOf(b)) * f.w);
      const y = Math.floor(hash(n, 2, 151 + BODIES.indexOf(b)) * f.h);
      const len = 2 + Math.floor(hash(n, 3, 151) * (b === "stream" ? 5 : 3));
      t.fillStyle = tint(n % 3 === 0 ? dimRgb : foamRgb, b === "sea" ? 0.55 : 0.8);
      for (let k = 0; k < len; k++) {
        t.fillRect((x + k) % f.w, y, 1, 1);
      }
      // A darker trough under each crest gives the foam a little body.
      t.fillStyle = "rgba(0,20,40,0.22)";
      t.fillRect(x, (y + 1) % f.h, len, 1);
    }
    foamPatterns[b] = sctx.createPattern(tile, "repeat")!;
  }

  const ringWord = new Uint32Array(
    Uint8ClampedArray.of(foamRgb[0]!, foamRgb[1]!, foamRgb[2]!, 200).buffer,
  )[0]!;
  // A ring's points are in order, so each band sets the next run of them.
  const ring = (points: Int32Array) => {
    let n = 0;
    return bands(rows, ({ pixels, to }) => {
      for (; n < points.length && points[n]! < to; n++) pixels[points[n]!] = ringWord;
    });
  };

  const glint =
    light === "morning" ? [255, 236, 160] : light === "grey" ? [210, 216, 222] : [214, 230, 255];
  const glitter: CanvasPattern[] = [];
  for (let frame = 0; frame < 4; frame++) {
    const tile = makeCanvas(64, 64);
    const t = context(tile);
    for (let n = 0; n < 9; n++) {
      const phase = (n + frame) % 4;
      if (phase > 1) continue;
      const x = Math.floor(hash(n, 7, 161) * 62) + 1;
      const y = Math.floor(hash(n, 8, 161) * 62) + 1;
      t.fillStyle = `rgba(${glint[0]},${glint[1]},${glint[2]},${phase === 0 ? 0.95 : 0.5})`;
      t.fillRect(x, y, 1, 1);
      if (phase === 0) t.fillRect(x - 1, y, n % 3 === 0 ? 4 : 3, 1);
    }
    glitter.push(sctx.createPattern(tile, "repeat")!);
  }

  const made: WaterLight = {
    base,
    foam: foamPatterns,
    rings: [yield* ring(shape.rings[0]), yield* ring(shape.rings[1])],
    glitter,
  };
  waterCache.set(light, made);
  return made;
}

// The still water of one light, for fading from one light to the next.
export function waterBase(light: Light): HTMLCanvasElement {
  return waterFor(light).base;
}

// The lights baked so far, for tests.
export function bakedWaterLights(): readonly Light[] {
  return [...waterCache.keys()];
}

// The foam and glitter over the view, composed into one layer. It is composed again only when a current moves on a
// whole pixel, the glitter turns, or the view or the light changes; every other frame reuses it.
let foamLayer: HTMLCanvasElement | null = null;
let foamLight: Light | null = null;
const foamKept = new Float64Array(5 + BODIES.length * 2).fill(Number.NaN);
const foamNext = new Float64Array(foamKept.length);

// Draws the water under the tiles in view. `view` is in tiles; timeMs 0 holds the sea still.
export function drawWater(
  ctx: CanvasRenderingContext2D,
  light: Light,
  timeMs: number,
  view: { x: number; y: number; w: number; h: number },
): void {
  const x0 = Math.max(0, view.x) * TILE;
  const y0 = Math.max(0, view.y) * TILE;
  const x1 = Math.min(WIDTH, view.x + view.w) * TILE;
  const y1 = Math.min(HEIGHT, view.y + view.h) * TILE;
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  const water = waterFor(light);
  const shape = waterShape();
  ctx.drawImage(water.base, x0, y0, w, h, x0, y0, w, h);
  const seconds = timeMs / 1000;
  const glitter = light === "grey" ? -1 : Math.floor(timeMs / 260) % 4;
  foamNext[0] = x0;
  foamNext[1] = y0;
  foamNext[2] = w;
  foamNext[3] = h;
  foamNext[4] = glitter;
  BODIES.forEach((b, n) => {
    const f = FLOW[b];
    const travel = Math.floor(seconds * f.speed);
    foamNext[5 + n * 2] = Math.round(f.dx * travel) % f.w;
    foamNext[6 + n * 2] = Math.round(f.dy * travel) % f.h;
  });
  // A new view or light composes it all. Otherwise only the box round each body whose foam moved, and round the open
  // water when its glitter turns, is composed again, every layer in order, so it comes out the same.
  const moved = (n: number) => foamKept[n] !== foamNext[n];
  const full = foamLight !== light || foamLayer === null || [0, 1, 2, 3].some(moved);
  let [rx0, ry0, rx1, ry1] = full ? [x0, y0, x1, y1] : [x1, y1, x0, y0];
  shape.boxes.forEach((box, n) => {
    const at = n < BODIES.length ? 5 + n * 2 : 4;
    if (full || (!moved(at) && (at === 4 || !moved(at + 1)))) return;
    [rx0, ry0] = [Math.max(x0, Math.min(rx0, box.x0)), Math.max(y0, Math.min(ry0, box.y0))];
    [rx1, ry1] = [Math.min(x1, Math.max(rx1, box.x1)), Math.min(y1, Math.max(ry1, box.y1))];
  });
  foamKept.set(foamNext);
  foamLight = light;
  if (rx1 > rx0 && ry1 > ry0) {
    const [lx, ly, lw, lh] = [rx0 - x0, ry0 - y0, rx1 - rx0, ry1 - ry0];
    foamLayer ??= makeCanvas(w, h);
    if (foamLayer.width < w || foamLayer.height < h) {
      foamLayer.width = Math.max(foamLayer.width, w);
      foamLayer.height = Math.max(foamLayer.height, h);
    }
    const out = context(foamLayer);
    out.clearRect(lx, ly, lw, lh);
    const s = scratchContext(w, h);
    const layer = (
      fill: CanvasPattern,
      mask: HTMLCanvasElement,
      ox: number,
      oy: number,
      alpha = 1,
    ) => {
      s.setTransform(1, 0, 0, 1, 0, 0);
      s.globalCompositeOperation = "source-over";
      s.clearRect(lx, ly, lw, lh);
      s.setTransform(1, 0, 0, 1, -x0 + ox, -y0 + oy);
      s.fillStyle = fill;
      s.fillRect(rx0 - ox, ry0 - oy, lw, lh);
      s.setTransform(1, 0, 0, 1, 0, 0);
      s.globalCompositeOperation = "destination-in";
      s.drawImage(mask, rx0, ry0, lw, lh, lx, ly, lw, lh);
      s.globalCompositeOperation = "source-over";
      out.globalAlpha = alpha;
      out.drawImage(scratch!, lx, ly, lw, lh, lx, ly, lw, lh);
      out.globalAlpha = 1;
    };
    BODIES.forEach((b, n) =>
      layer(water.foam[b], shape.masks[b], foamNext[5 + n * 2]!, foamNext[6 + n * 2]!),
    );
    if (glitter >= 0)
      layer(water.glitter[glitter]!, shape.open, 0, 0, light === "morning" ? 1 : 0.85);
  }
  ctx.drawImage(foamLayer!, 0, 0, w, h, x0, y0, w, h);
  // Two rings of shore foam breathe out of step, so the sea laps at every edge.
  const beat = seconds * 1.6;
  ctx.globalAlpha = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(beat));
  ctx.drawImage(water.rings[0], x0, y0, w, h, x0, y0, w, h);
  ctx.globalAlpha = 0.2 + 0.45 * (0.5 + 0.5 * Math.sin(beat - 2.2));
  ctx.drawImage(water.rings[1], x0, y0, w, h, x0, y0, w, h);
  ctx.globalAlpha = 1;
}
