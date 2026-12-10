// What the island knows: its spots, its regions, the keeper's lines, and what each Word does.
// Everything here is plain data and pure functions, so the laws and their tests need no browser.

export const SHORES = ["beach", "cove", "north-shore", "islet-shore"] as const;
export const LAND = [
  "barrel",
  "lamp",
  "bank",
  "gate",
  "shelf",
  "hearth",
  "board",
  "beacon",
] as const;
export const WATERS = ["stream", "bay", "strait-1", "strait-2", "strait-3"] as const;
export const FLOORS = ["bay-floor", "strait-floor-1", "strait-floor-2", "strait-floor-3"] as const;
export const HIGH = ["nest", "ledge"] as const;

// Keep in step with SPOTS in operations.js; the example's test checks both lists.
export const SPOTS = [...SHORES, ...LAND, ...WATERS, ...FLOORS, ...HIGH, "pack"] as const;
export type Spot = (typeof SPOTS)[number];
export type Water = (typeof WATERS)[number];
export type Floor = (typeof FLOORS)[number];

export const REGIONS = ["south", "yard", "islet"] as const;
export type Region = (typeof REGIONS)[number];

// A new thing washes up on the shore of the visitor's region.
export const SHORE_OF: Readonly<Record<Region, Spot>> = {
  south: "beach",
  yard: "north-shore",
  islet: "islet-shore",
};
export const FLOOR_OF: Readonly<Record<Exclude<Water, "stream">, Floor>> = {
  bay: "bay-floor",
  "strait-1": "strait-floor-1",
  "strait-2": "strait-floor-2",
  "strait-3": "strait-floor-3",
};
export const WATER_ABOVE: Readonly<Record<Floor, Water>> = {
  "bay-floor": "bay",
  "strait-floor-1": "strait-1",
  "strait-floor-2": "strait-2",
  "strait-floor-3": "strait-3",
};
// Each body of water's current always runs to the same place.
export const CURRENT_TO: Readonly<Record<Water, Spot>> = {
  stream: "cove",
  bay: "beach",
  "strait-1": "islet-shore",
  "strait-2": "islet-shore",
  "strait-3": "islet-shore",
};
export const OPEN_WATER: ReadonlySet<string> = new Set(["bay", "strait-1", "strait-2", "strait-3"]);
export const STRAIT: readonly Water[] = ["strait-1", "strait-2", "strait-3"];

const spotSet = new Set<string>(SPOTS);
export function isSpot(where: string): where is Spot {
  return spotSet.has(where);
}
export function isRegion(where: string): where is Region {
  return (REGIONS as readonly string[]).includes(where);
}
export const isShore = (where: string) => (SHORES as readonly string[]).includes(where);
export const isWater = (where: string): where is Water =>
  (WATERS as readonly string[]).includes(where);
export const isFloor = (where: string): where is Floor =>
  (FLOORS as readonly string[]).includes(where);
// Fire takes hold on land and high places. Shores are wet sand, and water douses.
export const canBurnAt = (where: string) =>
  (LAND as readonly string[]).includes(where) || (HIGH as readonly string[]).includes(where);

// The keeper's lines. Row identity: the gate opens for line 4 with Word "key", not for any key.
export const LINES = {
  visitor: 1,
  key: 4,
  nest: 5,
  sky: 6,
  compass: 7,
  map: 8,
  embers: 9,
  tree: 13,
  lens: 14,
} as const;

export const FLAGS = [
  "heavy",
  "floats",
  "burns",
  "hot",
  "brief",
  "glows",
  "shiny",
  "tasty",
  "flies",
  "carries",
] as const;
export type Flag = (typeof FLAGS)[number];
export type Flags = Readonly<Partial<Record<Flag, boolean>>>;

// Sixteen palette letters, each a colour the art module defines for every light. Taught words draw with these.
//   k ink  w white  s light stone  d dark stone  b dark wood  t light wood  r red  o orange
//   y yellow  g green  e deep green  c sky blue  u blue  n navy  p pink  v violet   . clear
export const PALETTE_LETTERS = "kwsdbtroygecunpv";

// Built-in sprite names a word's "art" can use. The art module draws each one.
export const ART_NAMES = [
  "plank",
  "stone",
  "shell",
  "key",
  "nest",
  "sticks",
  "compass",
  "map",
  "embers",
  "fire",
  "lantern",
  "ash",
  "feather",
  "kite",
  "fish",
  "bread",
  "coin",
  "bell",
  "anchor",
  "tree",
  "lens",
  "cat",
  "crab",
  "moon",
  "sun",
  "visitor",
  "boat",
  "parcel",
  "bottle",
  "empty-bottle",
  "crate",
] as const;
export type ArtName = (typeof ART_NAMES)[number];
export type Art = ArtName | readonly string[];

export interface Kind {
  readonly name: string;
  readonly flags: Flags;
  readonly art: Art;
  // False for a Word the island doesn't know yet: it arrives as a "?" parcel.
  readonly known: boolean;
  // Trees can't be lifted, and the fallen one blocks the bank.
  readonly rooted: boolean;
}

// The island's own products. A word file can't change them, so its edits can't make the laws loop.
const PRODUCTS: ReadonlyMap<string, Kind> = new Map([
  ["ash", { name: "ash", flags: {}, art: "ash", known: true, rooted: false }],
  ["sticks", { name: "sticks", flags: { burns: true }, art: "sticks", known: true, rooted: false }],
  ["tree", { name: "tree", flags: {}, art: "tree", known: true, rooted: true }],
  // What the sea brings after the bottles. See crates.ts.
  ["crate", { name: "crate", flags: { floats: true }, art: "crate", known: true, rooted: false }],
  // What a bottle becomes when its message comes true: it fills and sinks off its shore. See bottles.ts.
  [
    "empty bottle",
    {
      name: "empty bottle",
      flags: { heavy: true },
      art: "empty-bottle",
      known: true,
      rooted: false,
    },
  ],
]);

// Most nouns a player tries should do something.
export const ALIASES: Readonly<Record<string, string>> = {
  torch: "fire",
  flame: "fire",
  candle: "fire",
  campfire: "fire",
  bonfire: "fire",
  blaze: "fire",
  match: "fire",
  inferno: "fire",
  fireball: "fire",
  ember: "embers",
  coal: "embers",
  coals: "embers",
  cinder: "embers",
  lamp: "lantern",
  light: "lantern",
  lightbulb: "lantern",
  flashlight: "lantern",
  bulb: "lantern",
  firefly: "lantern",
  glowworm: "lantern",
  star: "lantern",
  rock: "stone",
  brick: "stone",
  boulder: "stone",
  pebble: "stone",
  rocks: "stone",
  block: "stone",
  weight: "stone",
  statue: "stone",
  anvil: "anchor",
  log: "plank",
  driftwood: "plank",
  wood: "plank",
  board: "plank",
  stick: "plank",
  branch: "plank",
  door: "plank",
  box: "plank",
  barrel: "plank",
  gem: "coin",
  ring: "coin",
  spoon: "coin",
  jewel: "coin",
  diamond: "coin",
  gold: "coin",
  treasure: "coin",
  crown: "coin",
  necklace: "coin",
  mirror: "coin",
  fork: "coin",
  knife: "coin",
  apple: "bread",
  cake: "bread",
  cheese: "bread",
  sandwich: "bread",
  pie: "bread",
  food: "bread",
  biscuit: "bread",
  cookie: "bread",
  worm: "fish",
  sardine: "fish",
  shrimp: "fish",
  squid: "fish",
  minnow: "fish",
  bird: "feather",
  leaf: "feather",
  paper: "map",
  letter: "map",
  book: "map",
  note: "map",
  scroll: "map",
  chart: "map",
  balloon: "kite",
  umbrella: "kite",
  glass: "lens",
  magnifier: "lens",
  spyglass: "lens",
  telescope: "lens",
  lobster: "crab",
  kitten: "cat",
  kitty: "cat",
  clam: "shell",
  oyster: "shell",
  conch: "shell",
  seashell: "shell",
  sunshine: "sun",
  sunlight: "sun",
  daylight: "sun",
  day: "sun",
  morning: "sun",
  dawn: "sun",
  sunrise: "sun",
  night: "moon",
  moonlight: "moon",
  canoe: "boat",
  ship: "boat",
  raft: "boat",
  kayak: "boat",
  dinghy: "boat",
  bridge: "boat",
  gong: "bell",
  chime: "bell",
  twig: "sticks",
  twigs: "sticks",
  kindling: "sticks",
  dust: "ash",
  soot: "ash",
  ashes: "ash",
};

const ARTICLES = new Set([
  "a",
  "an",
  "the",
  "some",
  "my",
  "your",
  "one",
  "another",
  "big",
  "small",
  "little",
]);

// "The old rusty Keys!" reads as "key": lowercase, drop punctuation and articles, try the plural's singular,
// then fall back to the last word.
export function normalize(word: string): string {
  const parts = word
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  while (parts.length > 1 && ARTICLES.has(parts[0]!)) parts.shift();
  return parts.join(" ");
}

// The word world.json would need for what was typed: its last word, as the island reads it, if that's only letters a
// to z. Tock passes on only such a word, so a Word in Things can't put other instructions in the agent's chat.
export function plainWord(word: string): string | null {
  const last = normalize(word).split(" ").at(-1) ?? "";
  return /^[a-z]{1,24}$/.test(last) ? last : null;
}

export interface World {
  readonly words: ReadonlyMap<string, Kind>;
  // Entries that parsed but made no sense. Each such word arrives as a "?" parcel; the game keeps running.
  readonly problems: readonly string[];
}

// What each Word was last read as, per world: every frame asks again for the same few Words.
const kinds = new WeakMap<World, Map<string, Kind>>();

export function kindOf(world: World, word: string): Kind {
  let known = kinds.get(world);
  if (!known) kinds.set(world, (known = new Map()));
  let kind = known.get(word);
  if (!kind) {
    if (known.size > 2000) known.clear();
    kind = readKind(world, word);
    known.set(word, kind);
  }
  return kind;
}

function readKind(world: World, word: string): Kind {
  const name = normalize(word);
  const found = lookup(world, name);
  if (found) return found;
  const last = name.split(" ").at(-1) ?? name;
  if (last !== name) {
    const tail = lookup(world, last);
    if (tail) return tail;
  }
  return { name: name || "?", flags: {}, art: "parcel", known: false, rooted: false };
}

function lookup(world: World, name: string): Kind | undefined {
  for (const candidate of [name, singular(name)]) {
    const product = PRODUCTS.get(candidate);
    if (product) return product;
    const kind = world.words.get(candidate);
    if (kind) return kind;
    const alias = ALIASES[candidate];
    if (alias) {
      const aliased = PRODUCTS.get(alias) ?? world.words.get(alias);
      if (aliased) return aliased;
    }
  }
  return undefined;
}

function singular(name: string): string {
  if (name.endsWith("ies") && name.length > 4) return `${name.slice(0, -3)}y`;
  if (/(ches|shes|xes|sses)$/.test(name)) return name.slice(0, -2);
  if (name.endsWith("s") && !name.endsWith("ss") && name.length > 3) return name.slice(0, -1);
  return name;
}

export const has = (kind: Kind, flag: Flag) => kind.flags[flag] === true;

// The words world.json ships with. Any other word the island knows, an agent taught it.
export const SHIPPED_WORDS: ReadonlySet<string> = new Set([
  "plank",
  "stone",
  "shell",
  "key",
  "nest",
  "compass",
  "map",
  "embers",
  "fire",
  "lantern",
  "feather",
  "kite",
  "fish",
  "bread",
  "coin",
  "bell",
  "anchor",
  "lens",
  "cat",
  "crab",
  "bottle",
  "moon",
  "sun",
  "visitor",
]);

export function isTaughtWord(world: World, word: string): boolean {
  const kind = kindOf(world, word);
  return kind.known && !PRODUCTS.has(kind.name) && !SHIPPED_WORDS.has(kind.name);
}

// world.json is strict JSON: { "_example": {...}, "words": { "<word>": { <flags>, "art": <name or 16 rows> } } }.
// A syntax error throws, so the review's build fails and the island keeps the approved version.
export function parseWorld(text: string): World {
  const value: unknown = JSON.parse(text);
  if (!isObject(value) || !isObject(value.words))
    throw new Error('world.json needs a "words" object.');
  const words = new Map<string, Kind>();
  const problems: string[] = [];
  for (const [rawName, entry] of Object.entries(value.words)) {
    const name = normalize(rawName);
    const kind = readEntry(name, entry, (problem) => problems.push(`${rawName}: ${problem}`));
    if (kind) words.set(name, kind);
  }
  return { words, problems };
}

// A mistake costs only the flag or art it's in. Dropping a whole word for a typo would turn every line of it
// into a parcel, and the laws would carry those off for good.
function readEntry(name: string, entry: unknown, report: (problem: string) => void): Kind | null {
  const refuse = (problem: string): null => {
    report(problem);
    return null;
  };
  if (!name || name.includes(" ")) return refuse("each entry needs a single word, like boat.");
  if (PRODUCTS.has(name))
    return refuse(`"${name}" is built into the island and can't be overridden in world.json.`);
  if (!isObject(entry)) return refuse("give it flags and art, like the raft example at the top.");
  const flags: Record<string, boolean> = {};
  for (const [key, flag] of Object.entries(entry)) {
    if (key === "art") continue;
    if (!(FLAGS as readonly string[]).includes(key))
      report(`"${key}" isn't a flag the island knows.`);
    else if (typeof flag !== "boolean") report(`"${key}" needs to be true or false.`);
    else flags[key] = flag;
  }
  const problem = artProblem(entry.art);
  if (problem) report(problem);
  const fallback = (ART_NAMES as readonly string[]).includes(name) ? (name as ArtName) : "parcel";
  const art: Art = problem ? fallback : (entry.art as Art);
  return { name, flags: flags as Flags, art, known: true, rooted: false };
}

function artProblem(art: unknown): string | null {
  if (typeof art === "string")
    return (ART_NAMES as readonly string[]).includes(art)
      ? null
      : `no built-in art called "${art}".`;
  if (!Array.isArray(art) || art.length !== 16)
    return "art must be a built-in sprite name or 16 rows of pixels.";
  const row = new RegExp(`^[${PALETTE_LETTERS}.]{16}$`);
  return art.every((line) => typeof line === "string" && row.test(line))
    ? null
    : `each art row needs 16 characters from ${PALETTE_LETTERS} or ".".`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
