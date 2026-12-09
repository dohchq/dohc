import type { WorkArrival } from "dohc/app";
import { AREAS, CHAPTER, CRATES, alike, type Opened } from "./crates.ts";
import type { Tile } from "./map.ts";
import type { Island } from "./progress.ts";
import type { Motion } from "./scene.ts";
import type { Thing, Write } from "./types.ts";
import { FLOORS, LAND, LINES, STRAIT, has, isShore, kindOf, type World } from "./world.ts";

// The keeper: where they wait in each beat, what they say, and the hints H climbs through. Dry and warm, under
// 90 characters a line, and a dohc control is always named the way dohc names it.

export interface Pointer {
  // Where to look, in dohc's words.
  readonly label: string;
  readonly action: "open" | "history" | "request";
}

export interface Beat {
  readonly at: Tile;
  readonly intro: readonly string[];
  readonly hints: readonly string[];
  readonly again: string;
  readonly pointer?: Pointer;
  // B4's pointer and B7's first hint wait this long, in milliseconds, after the beat starts.
  readonly pointerAfter?: number;
  // The first hint H gives, when the island already shows an earlier step done.
  readonly hintFrom?: (island: Island) => number;
  readonly autoHintAfter?: number;
}

export const BEATS: Readonly<Record<number, Beat>> = {
  1: {
    at: { x: 14, y: 28 },
    intro: [
      "Ah. The ledger brought you. It brings everything.",
      "The lamp's out. Anything bright will do.",
    ],
    hints: [
      "Bright things. A torch, a lantern, a candle. Write one in Things.",
      "Things is in your sidebar. New record, a Word, Create record.",
      "It washes up on the beach. Carry it to the lamp, by the lighthouse door.",
    ],
    again: "The lamp's out again.",
    pointer: { label: "Things, in your sidebar", action: "open" },
  },
  2: {
    at: { x: 21, y: 20 },
    intro: ["That tree fell in the storm. It's in the ledger, same as you."],
    hints: [
      "Point at the tree to see its line. Press R to rewrite it.",
      "Rewrite it into anything. Then there's the stream.",
      "Something heavy stays put in a stream. You can stand on it.",
    ],
    again: "The way north is gone again.",
    hintFrom: (island) => (island.bankBlocked ? 0 : 2),
  },
  3: {
    at: { x: 34, y: 12 },
    intro: ["My key's in the gull's nest. Has been for years."],
    hints: [
      "You can't walk to Gull Rock. The ledger can.",
      "What falls out of a nest? What does the bay bring back?",
      "Make it heavy, then make it float. Make it a key once it's on the sand.",
    ],
    again: "The gate's shut again. It wants its key.",
  },
  4: {
    at: { x: 36, y: 16 },
    intro: ["My shelf! The compass was there. Was that you?"],
    hints: [
      "The ledger keeps a History. It knows who wrote what.",
      "Open History beside Things. Look for the island's own rewrites.",
      "Undo edit on the compass's line. Line 7, if you must know.",
    ],
    again: "My compass is ash again.",
    pointer: { label: "Things, then History", action: "history" },
    pointerAfter: 20_000,
  },
  5: {
    at: { x: 25, y: 11 },
    intro: [
      "There was a causeway once. It's down there. Stones don't float. Not under these laws.",
      "And the island's never heard of a boat.",
    ],
    hints: [
      "The laws are in world.json, in the island's folder. Change one, then sign it.",
      "Find stone. Set floats to true. Then approve the change above the island.",
      "Or teach a word that carries. The example at the top is a raft.",
    ],
    again: "The way across is gone again.",
    pointer: { label: "world.json, in the island's folder", action: "request" },
    // Time to walk out and see the strait first.
    pointerAfter: 15_000,
  },
  6: {
    at: { x: 25, y: 11 },
    intro: ["The beacon needs its lens and my compass. Then it shows the way home."],
    hints: [
      "The lens is on the strait floor, by the wreck. Glass sinks.",
      "The gull takes shiny things off open water. Even out of your hands.",
      "Make a thing dull for the crossing and change it back. Or feed the gull first.",
    ],
    hintFrom: (island) => (island.beacon.lit ? 1 : 0),
    again: "The beacon's lost something again.",
  },
  7: {
    at: { x: 31, y: 4 },
    intro: ["That's the way home. You'll see it at sunrise. Sunrise is hours off."],
    hints: [
      "The beacon wants daylight.",
      "The sky's in the ledger, same as everything.",
      "Line 6.",
    ],
    again: "",
    autoHintAfter: 20_000,
  },
  8: {
    at: { x: 31, y: 4 },
    intro: [
      "All of this is a folder on your computer. Nobody else holds it.",
      "Come back whenever you like. Every word you teach stays.",
    ],
    hints: ["It's yours now. Write anything. Rewrite me, if you like. Well. Not me."],
    again: "",
  },
};

// After morning, the bottles. Lines follow MESSAGES in bottles.ts, one entry per bottle.
export const BOTTLE_ARRIVES: readonly string[] = [
  "Something's bobbing past the rocks. A bottle.",
  "The sea brings what's written. Write bottle in Things.",
];

export interface BottleLines {
  readonly read: string;
  readonly hints: readonly string[];
  readonly solved: string;
}

export const BOTTLES: readonly BottleLines[] = [
  {
    read: "Gull Rock. Nobody's ever lit Gull Rock.",
    hints: [
      "You can't throw a light that far. The gull flies, though.",
      "Send the gull something it takes. Shiny, or tasty once it's fed. Then change what it is.",
    ],
    solved: "A light on the rock. The gull's never had it so good.",
  },
  {
    read: "Under the water. The gull doesn't dive.",
    hints: [
      "Shiny things float up to the gull. Heavy ones don't.",
      "Heavy and shiny. A bell. Or glass.",
    ],
    solved: "Sunk. The gull's looking for it. Good luck to the gull.",
  },
  {
    read: "A bell on that rock. Bells are heavy. Rocks are steep.",
    hints: [
      "Heavy things fall off the ledge. That's a law.",
      "Laws live in world.json. Take heavy off bell, then approve it.",
      "A fed gull won't fetch a bell. It still takes food. Make that the bell.",
    ],
    solved: "Hear that? Rings all the way to the workshop.",
  },
  {
    read: "Fire on the rock, and the gull fed. It'll be insufferable.",
    hints: [
      "Send something up, then light it.",
      "Bread burns. Not everything tasty does.",
      "A hungry gull takes shiny things. A fed one still takes food. Light whatever it took.",
    ],
    solved: "Fire and a fish. That gull lives better than me.",
  },
  {
    read: "Send it back? To who?",
    hints: [
      "The bottle's a line too. Like everything.",
      "Make it something the gull will take. It's fed, so not shiny.",
      "Once it's up there, make it a bottle again. Or Undo edit in History.",
    ],
    solved: "The gull. It was the gull all along. Writing to us.",
  },
];

export const BOTTLES_DONE = "That's all of them. The gull's out of paper.";
export const BOTTLE_STALE = "That one was there before the bottle. It wants one brought.";
export const BOTTLE_SELF = "The bottle was its own answer. Just glass now.";
export const BOTTLE_WAITING = "There's a bottle out there. Write bottle in Things.";

// After the bottles, crates, packed by Wren, who kept the light before the keeper. Each one kept leaves a piece of
// Wren's chart on the lighthouse, and the pieces tell why the maps burn and where Wren went. Lines follow CRATES in
// crates.ts, one entry per crate.
type Pieces = readonly (Thing | undefined)[];
// A chapter three crate's first hint speaks of it as it opened: once a piece has moved or changed, H skips it.
export function hintsFor(crate: number, pieces: Pieces, island: Island): readonly string[] {
  const { hints } = CRATE_LINES[crate - 1]!;
  const all = typeof hints === "function" ? hints(island, pieces) : hints;
  const packed = CRATES[crate - 1]!.pieces;
  const moved = pieces.some((piece, index) => !piece || !untouched(island, piece, packed[index]));
  // A crate its helper repacked has moved before anyone touched it.
  return crate > 2 * CHAPTER && moved && !CRATES[crate - 1]!.packed ? all.slice(1) : all;
}
// H in an open crate: what the table shows, then the next hint, skipping none but a first one a moved piece made stale.
// In chapter three a line already heard gives way. Steps are said in turn, and the last one again once all are heard.
// Chapter four's way back is a step too, so H never falls back to a plan for pieces that have moved on.
export function crateHint(open: Opened, island: Island, ui: { hint: number; told: Set<string> }) {
  const pieces = open.pieces.map((line) => island.line(line));
  const { stuck } = CRATE_LINES[open.crate - 1]!;
  const back = stuck?.(pieces, island);
  const said =
    meant(open.crate, pieces, island) ??
    (open.crate > 3 * CHAPTER && typeof back === "string" ? [back] : back);
  const steps = typeof said !== "string" && !!said;
  const shows =
    typeof said === "string" || !said
      ? said
      : (said.find((line) => !ui.told.has(line)) ?? said[said.length - 1]);
  const hints = hintsFor(open.crate, pieces, island);
  const skipped = hintsFor(open.crate, [], island).length - hints.length;
  const next = Math.max(ui.hint, skipped);
  const fresh = shows && (open.crate <= 2 * CHAPTER || steps || !ui.told.has(shows));
  if (!fresh) ui.hint = next + 1;
  const text = fresh ? shows : hints[Math.min(next - skipped, hints.length - 1)]!;
  ui.told.add(text);
  return text;
}
export interface CrateLines {
  // Said as it opens, of the island as it opens.
  readonly read: string | ((island: Island) => string);
  readonly hints: readonly string[] | ((island: Island, pieces: Pieces) => readonly string[]);
  // Said once it's kept, with where its piece ended up, like "the beach".
  readonly solved: (where: string) => string | readonly string[];
  // What its piece of the chart shows.
  readonly chart: string;
  // A hint that reads the island, said ahead of the others while it applies. As steps: where to look, the rule, the answer.
  readonly stuck?: (pieces: Pieces, island: Island) => string | readonly string[] | null;
  // Why a tempting move went wrong, said once, as soon as the island shows it. H says stuck instead: how to come back.
  // Laws are the ones that acted on its pieces since your last change.
  readonly wrong?: (pieces: Pieces, island: Island, laws?: ReadonlySet<string>) => string | null;
  // Its plan burns embers on purpose, so its embers go out without a warning.
  readonly embers?: boolean;
}

const PLACE_NAMES: Readonly<Record<string, string>> = {
  "north-shore": "the north shore",
  "islet-shore": "the islet's shore",
};
export const placeName = (where: string) => PLACE_NAMES[where] ?? `the ${where}`;
const lying = (where: string) => (where === "pack" ? "you're holding" : `on ${placeName(where)}`);

// A crate that came for work says so first.
export const crateArrives = (where: string, by = "Somebody packed that.") =>
  `A crate, on ${placeName(where)}. ${by} Carry it onto land and it'll open.`;
export const CRATE_LAND =
  "Set it down by the barrel, the lamp, the beacon or the workshop. The rings show where.";
export const CRATE_FORFEIT =
  "That moved where nothing could carry it, or the laws changed. No par for this one.";
// Said after each chapter's last keep, before the view turns west.
export const CHAPTER_DONE = [
  "That's the last crate. For now. West of the rock, Wren says.",
  "That's the second sheet. Look west. The light's doing something.",
  "That's the third sheet. Look west, past the rock.",
  "That's the fourth sheet, and the last. Look at the beacon.",
];
// H, once a chapter's crates are kept: Wren's last words, and the light they point at. Then Wren's reply.
export const WREN_LAST = [
  [
    `Wren's letter: "Found another island, west of the rock. Next tide I'll send what I find."`,
    "There. West of Gull Rock. A light.",
  ],
  [
    "The west light, answering Gull Rock. Short, long, long, then dark.",
    "That's a W. Wren's reply. And under it, a second light, low on the water, moving.",
  ],
  [
    "West of Gull Rock, the second light again. It's a lantern, on a mast.",
    "A boat, sighted west. Wren's map on Gull Rock shows it the course: round the rock, then in to the beacon.",
  ],
  [
    "A lantern on a mast, round the north of the island, slow, in to the beacon.",
    "Wren's coming ashore at the beacon, under its light. That's every crate.",
  ],
];
// From crate 7, crates come for work: the card and H say why none has come yet, and the keeper says what brought one.
export const workWaits = (crate: number, on: boolean): readonly string[] =>
  on
    ? [
        `Crate ${crate} comes the morning after you finish work in this workspace.`,
        "A paragraph or two on a page, or an app you approve.",
      ]
    : [
        "Work isn't reaching the island yet.",
        `Crate ${crate} comes the morning after you finish work here.`,
      ];
export const WORK_HANDOVER = [
  "Wren's next crate rides the morning tide.",
  "Write a paragraph or two in this workspace tonight, and it'll be on the beach tomorrow.",
];
// Work already waiting when chapter one ends.
export const WORK_READY = [
  "Your work here already brought Wren's next crate.",
  "Close the chart, and it's on the beach.",
];
export const WORK_ELSEWHERE = [
  "The switch is in the dohc window.",
  "Open the island in its own tab there, and turn on Work summary.",
];
export const broughtBy = ({ kind, by, first }: WorkArrival) =>
  `${kind === "page" ? (by === "agent" ? "A page your agent wrote" : "A page you wrote") : by === "agent" ? "An app your agent approved" : "An app you approved"} brought this one in.${first ? " That's a first." : ""}`;
export const CHART_EMPTY = "A bare board. Wren pinned charts here. Nothing on it now.";
const SHEETS = [
  ["first", "The last piece is west of the rock."],
  ["second", "A line runs from Gull Rock to the west light."],
  ["third", "A boat's course runs round Gull Rock to the beacon."],
  ["fourth", "Wren's boat is in, moored at the beacon."],
] as const;
export const chartRead = (pieces: number) => {
  const sheet = Math.max(Math.ceil(pieces / CHAPTER) - 1, 0);
  const name = sheet ? `Wren's ${SHEETS[sheet]![0]} sheet` : "Wren's chart";
  const on = pieces - sheet * CHAPTER;
  if (on >= CHAPTER) return `${name}, whole. ${SHEETS[sheet]![1]}`;
  return `${name}${sheet ? `, pinned over the ${SHEETS[sheet - 1]![0]}` : ""}. ${on} of ${CHAPTER} pieces.`;
};

// What H says first when a missing stone has cut the visitor off from home: the ledger can bring another.
export function cutOff(island: Island): string | null {
  const platforms = island.platforms;
  // Holding the stone, you only need to put it back; otherwise a new one washes up by you.
  const fix = island.at("pack").some((thing) => island.is(thing, "heavy"))
    ? "Put what you're holding back"
    : "Write a stone: it washes up by you. Put it";
  if (
    island.region === "islet" &&
    !STRAIT.every((spot) => platforms.has(spot)) &&
    !island.carrierExists
  )
    return `The causeway's lost a stone, and you're on the islet. ${fix} in the strait.`;
  if (island.region !== "south" && !platforms.has("stream"))
    return `The ford's lost its stone, and you're across the stream. ${fix} in the stream.`;
  return null;
}

const named = (island: Island, thing: Thing | undefined) =>
  thing ? kindOf(island.world, thing.word).name : "";
// Crate 1's map, out of the nest but written into something else, the way the key got out.
const mapChanged = (island: Island, map: Thing | undefined) =>
  !!map && map.where !== "nest" && named(island, map) !== "map";
// Anything hot on the ledge is Gull Rock's fire, and anything tasty there has fed the gull.
const rockLit = (island: Island) => island.at("ledge").some((thing) => island.is(thing, "hot"));
const gullFed = (island: Island) => island.at("ledge").some((thing) => island.is(thing, "tasty"));
// A piece still what it was packed as, where it was packed: the hints speak for it.
type Packed = readonly unknown[];
const untouched = (island: Island, piece: Thing, packed?: Packed) =>
  !!packed && piece.where === packed[1] && named(island, piece) === packed[0];
// Off Gull Rock, out of reach: past a lit fire it can only fall, and with the fire out it can fly.
// Where stones float, a stone off Gull Rock comes up in reach; elsewhere it takes an anchor and a plank.
const stoneFloats = (island: Island) => has(kindOf(island.world, "stone"), "floats");
const offRock = (island: Island, word: string) =>
  !rockLit(island)
    ? `The ${word}'s on Gull Rock, and the fire's out. Write it as a feather and it flies home.`
    : `The ${word}'s up on Gull Rock, out of reach. Write it as ${stoneFloats(island) ? "a stone and it drops in the bay, afloat" : "an anchor and it drops in the bay"}.`;

const afloat = (word: string) => `The ${word}'s afloat in the bay, in reach.`;
// A way home for a piece a trap left out of reach, in its crate's words: what it's called now, and what it
// should come home as. What the sea sends up to Gull Rock rises as a plank first.
function wayHome(island: Island, piece: Thing | undefined, want: string, packed?: Packed) {
  if (!piece || untouched(island, piece, packed)) return null;
  const word = named(island, piece);
  const kind = kindOf(island.world, want);
  const up = has(kind, "tasty") || (has(kind, "shiny") && !gullFed(island));
  const rise = up
    ? `a plank so it rises and floats home, then a ${want}`
    : `a ${want}: it rises and floats home`;
  if (piece.where === "ledge")
    return `${offRock(island, word)} Then ${!rockLit(island) ? `write it as a ${want}` : stoneFloats(island) ? `carry it to the shore and write it as a ${want}` : `write it as ${rise}`}.`;
  if (piece.where === "bay-floor") return `The ${word}'s on the bay floor. Write it as ${rise}.`;
  if (isShore(piece.where))
    return word !== want ? `It's home. Write the ${word} as a ${want}.` : null;
  const then = word === want ? "" : `, then write it as a ${want}`;
  if (piece.where === "bay") return `${afloat(word)} Pick it up, set it down on the sand${then}.`;
  if (piece.where === "pack") return `Set the ${word} down on the sand${then}.`;
  return (LAND as readonly string[]).includes(piece.where)
    ? `Home is the shore. Carry the ${word} down onto the sand${then}.`
    : null;
}

const OLD_ANCHOR = "the old anchor, on the bay floor, as a map: it rises and floats home.";
const BACK_TO_STRAIT =
  "Write it as a plank so it rises. Carry it to the strait, make it a lens, and throw it in from the north shore.";
function toStrait(island: Island, piece: Thing | undefined, packed?: Packed) {
  if (!piece || untouched(island, piece, packed)) return null;
  const word = named(island, piece);
  if (piece.where.startsWith("strait-floor"))
    return word === "lens" ? null : `It's on the strait floor. Write the ${word} as a lens.`;
  if (piece.where === "bay-floor") return BACK_TO_STRAIT;
  if (piece.where === "ledge") return offRock(island, word);
  if (piece.where === "nest" || piece.where.startsWith("strait")) return null;
  const take =
    word === "lens"
      ? "Throw the lens into the strait from the north shore."
      : "Take it to the strait. Make it a lens, and throw it in from the north shore.";
  return piece.where === "bay" ? `${afloat(word)} ${take}` : take;
}
// A lens written in the nest breaks it, and doesn't float.
const lensDown = (island: Island, lens: Thing | undefined, nest: Thing | undefined) =>
  lens?.where === "bay-floor" && named(island, lens) === "lens"
    ? named(island, nest) === "sticks"
      ? "Down on the bay floor, and the nest's in sticks. A lens is heavy: it broke the nest, and doesn't float."
      : "Down on the bay floor. A lens shines, but it's heavy."
    : null;

// Crate 23's gull ate before it was paid: a coin came home, and none is on Gull Rock.
function fedTooSoon(island: Island, [first, crab, second]: Pieces) {
  const coins = [first, second].filter((piece) => named(island, piece) === "coin");
  return (
    crab?.where === "ledge" &&
    named(island, crab) === "fish" &&
    !coins.some((coin) => coin!.where === "ledge") &&
    coins.some((coin) => isShore(coin!.where))
  );
}
// A chapter three goal entry met by a piece its lid doesn't mean: the keeper names the one it does, by its line.
export function meant(crate: number, pieces: Pieces, island: Island): string | null {
  const packed = CRATES[crate - 1]!;
  if (crate <= 2 * CHAPTER) return null;
  for (const [index, name, area] of packed.goal) {
    const places = AREAS[area];
    const fits = (thing: Thing | undefined) =>
      named(island, thing) === name && (!places || places.includes(thing!.where));
    if (pieces.some((thing, piece) => alike(packed, piece, index) && fits(thing))) continue;
    const other = pieces.findIndex(fits);
    // A piece still as it was packed is one the lid named itself.
    if (other < 0 || untouched(island, pieces[other]!, packed.pieces[other])) continue;
    const was = name === "embers" ? "Those embers were" : `That ${name} was`;
    return `${was} the ${packed.pieces[other]![0]}. The crate counts line ${pieces[index]?.line} as its ${name}.`;
  }
  return null;
}
// Why an open crate went wrong as a step leaves it: the piece its lid meant, its own line, or what the fire burned.
export function causeOf(out: Opened, island: Island, laws: Set<string>, write: Write, was: string) {
  const pieces = out.pieces.map((line) => island.line(line));
  const { wrong } = CRATE_LINES[out.crate - 1]!;
  const own = meant(out.crate, pieces, island) ?? wrong?.(pieces, island, laws) ?? null;
  if (write.law !== "fire" || pieces[out.pieces.indexOf(write.line)]?.where !== "ledge") return own;
  const word = kindOf(island.world, was).name;
  const packed = CRATES[out.crate - 1]!.pieces[out.pieces.indexOf(write.line)]![0];
  const burned = `The ${word} went up beside Gull Rock's fire. Up there, anything that burns does.`;
  return word !== packed ? burned : (own ?? burned);
}
export const CRATE_LINES: readonly CrateLines[] = [
  {
    read: "A map in a nest, right where my key was. Who packs a nest?",
    hints: [
      "Look at what the map's sitting in.",
      "Nothing leaves the nest while there's a nest.",
      "No nest, no perch. Make the nest something else.",
    ],
    stuck: ([, map], island) =>
      mapChanged(island, map) ? "Write it back to a map. Maps float home." : null,
    wrong: ([, map], island) =>
      mapChanged(island, map) ? "Out, but it's no map now. The nest was all that held it." : null,
    solved: (where) => `Map's on ${where}. Not a map: a corner of a chart. Signed W.`,
    chart: "A corner of a chart: this island, signed W.",
  },
  {
    read: "A coin on the ledge, a W on the lid. Wind won't shift a coin, and the gull's full.",
    hints: [
      "Look at what the wind does to things on the ledge.",
      "Wind on the ledge: what's heavy goes in the bay.",
      "Heavy now, a coin later.",
    ],
    stuck: ([coin], island) =>
      coin?.where === "bay-floor"
        ? "It's on the bay floor. What isn't heavy comes up."
        : coin?.where === "ledge" && named(island, coin) === "ash"
          ? "Write over the ash. The ledge drops heavy things in the bay."
          : null,
    wrong: ([coin], island) =>
      coin?.where === "ledge" && named(island, coin) === "ash" && rockLit(island)
        ? "Ash, by the fire. On the ledge, the fire gets there before the wind."
        : null,
    solved: (where) => [
      `Coin's on ${where}. A chart piece under it, in Wren's hand.`,
      "Wren kept this light before me.",
    ],
    chart: "The strait, sounded. Wren took the depths.",
  },
  {
    read: "Two maps and a coin in a nest, and a note: burn the maps.",
    embers: true,
    hints: [
      "Look at what the maps are lying in.",
      "Fire burns what burns beside it. Nests burn too.",
      "One line can light the lot. Embers, say.",
    ],
    solved: (where) => [
      `Ash, and the coin on ${where}. The note's other side:`,
      "Maps bring people who take islands apart. So Wren burns them.",
    ],
    chart: "The workshop end, and in the margin: maps bring people who take islands apart.",
  },
  {
    read: "A coin, and a note: pay the gull. On Gull Rock, Wren means. Hands don't reach it.",
    hints: [
      "Look at what the gull is eating.",
      "Water takes a shiny thing up to the gull, but only while it's hungry.",
      "It's eating off the rock. Make its fish something else, then throw the coin in.",
    ],
    solved: (where) => [
      `Coin's on ${where}. The gull paid in paper: a chart piece, the sea past the islet.`,
      "It'll be hungry a while now. Mind your shiny things.",
    ],
    chart: "The sea past the islet, and Wren's mark out east of it: here.",
  },
  {
    read: "A plank in the hearth and a map on the shelf. Wren's note: bank the hearth.",
    hints: [
      "Look at what a fire in the hearth could reach.",
      "Embers in the hearth. Then think about the gate.",
      "An open gate makes a draught. Take its key off before you light anything.",
    ],
    stuck: ([plank, map], island) =>
      named(island, map) === "ash" || plank?.where === "shelf"
        ? "The draught took them to the shelf. The gate's key holds it open."
        : null,
    solved: (where) =>
      `Banked in ${where}, the way Wren did it every night. The map's a chart piece: Gull Rock and the bay.`,
    chart: "Gull Rock and the bay, the way Wren sounded them.",
  },
  {
    read: "A letter, a nest and a map, in that order. The letter's sealed with a W.",
    hints: [
      "Look at their line numbers in the table.",
      "Fire takes the lowest line first. Which is lowest here?",
      "Get the letter out of the nest before anything's lit. The lamp's still burning.",
    ],
    stuck: ([letter], island) =>
      named(island, letter) === "ash" ? "The letter went first. Fire takes the lowest line." : null,
    solved: (where) => [
      `Letter's on ${where}. "Found another island, west of the rock.`,
      `Next tide I'll send what I find. W."`,
    ],
    chart: "West of the rock, a second island.",
  },
  // Chapter two: the second sheet, the passage west. Each first idea is a law that worked in chapter one.
  {
    read: "A letter in a nest, sealed W. Wren's note: the gull built that nest. Keep it whole.",
    hints: [
      "Look at what holds the letter in.",
      "A word you wrote over, you can write back. A nest too.",
    ],
    stuck: ([letter, nest], island) => {
      if (!nest || nest.where === "nest" || named(island, nest) === "nest") return null;
      const [made, sent] = [named(island, nest), named(island, letter)];
      if (sent === "map") return "Now write that back to a nest.";
      return made === sent
        ? `Write one ${made} back to a nest, and the other back to a letter. Letters float.`
        : `Write the ${made} back to a nest, and the ${sent} back to a letter. Letters float.`;
    },
    wrong: ([, nest], island) =>
      named(island, nest) === "sticks"
        ? "Sticks, not a nest. Something heavy in it cracks a nest."
        : nest && nest.where !== "nest" && named(island, nest) === "ash"
          ? "Ash, not a nest."
          : null,
    solved: (where) => [
      `Letter's on ${where}, and the nest's whole. Inside the letter, a chart piece.`,
      "A second sheet. Wren's charting further out.",
    ],
    chart: "Gull Rock from the west, its fire drawn lit.",
  },
  {
    read: "Two coins and a fish in a nest. Wren's note: one coin for the gull, one for me.",
    hints: [
      "Look at the line numbers. The lowest falls first.",
      "A hungry gull takes every shiny thing. Keep one coin down till the fish is up.",
    ],
    stuck: ([coin, other, fish]) =>
      fish?.where !== "ledge"
        ? null
        : coin?.where === "ledge" && other?.where === "ledge"
          ? "The gull's eaten now. Drop one coin in the bay as something heavy, then write it back."
          : [coin, other].some((each) => each?.where === "bay-floor")
            ? "The gull's eaten. Write the coin back, and it drifts home."
            : null,
    wrong: ([coin, other]) =>
      coin?.where === "ledge" && other?.where === "ledge"
        ? "Both coins on the ledge. The lowest fell first, while the gull was hungry."
        : null,
    solved: (where) => `One coin on ${where}, one with the gull. It paid in paper: a chart piece.`,
    chart: "Deep water west of the rock, where Wren's soundings run out.",
  },
  {
    read: "Two coins and bread in a nest. Wren's note: one coin for the gull, one for me. Bread for the gull.",
    embers: true,
    hints: [
      "Look at what's beside the bread when it reaches the ledge.",
      "Bread burns up there, so it won't feed the gull. Get a coin home without the water lifting it.",
      "Embers light the nest. Whatever was the embers comes home as ash.",
    ],
    stuck: ([coin, other, bread], island) => {
      const coins = [coin, other];
      const fed = gullFed(island);
      const away = coins.find(
        (each) => each && isShore(each.where) && named(island, each) !== "coin",
      );
      if (away && coins.some((each) => each?.where === "ledge"))
        return "It's home. Write it back to a coin.";
      if (fed || !coins.some((each) => each?.where === "ledge")) return null;
      const held = coins.find((each) => each?.where === "bay-floor");
      const food =
        bread?.where === "ledge"
          ? "Make the bread's ash up there a fish"
          : "Feed it something that won't burn";
      return held
        ? `The gull's still hungry. ${food}, then write the coin back.`
        : `Both coins are up, and the gull's still hungry. ${food}. Then drop a coin in the bay as something heavy, and write it back.`;
    },
    wrong: ([, , bread], island) =>
      bread?.where === "ledge" && named(island, bread) === "ash" && rockLit(island)
        ? "Ash on the ledge, beside Gull Rock's fire. Bread burns, and the gull's still hungry."
        : null,
    solved: (where) =>
      `One coin on ${where}, one with the gull. It paid in paper again: a chart piece.`,
    chart: "A reef, half under, and Wren's way past it.",
  },
  {
    read: "A coin and a fish in a nest, and a fish for the gull. Wren's note: pay the gull.",
    hints: [
      "Look at the gull. It's eating.",
      "A fed gull leaves shiny things. Make it hungry before the coin comes down.",
    ],
    stuck: ([coin], island) => {
      if (!coin || named(island, coin) !== "coin") return null;
      const fed = gullFed(island);
      if (isShore(coin.where) || coin.where === "pack")
        return fed
          ? "It wants a hungry gull. Write over every fish on the ledge, then throw the coin in."
          : "It's hungry now. Throw the coin in.";
      return !fed && coin.where === "nest"
        ? "It's hungry now. Get the coin out of the nest."
        : null;
    },
    wrong: ([coin], island) =>
      coin && isShore(coin.where) && named(island, coin) === "coin" && gullFed(island)
        ? "The coin's on the shore. The gull's fed, and a fed gull leaves shiny things."
        : null,
    solved: (where) => `Coin's on ${where}, with the gull. It paid in paper: a chart piece.`,
    chart: "The west island's near shore, and a landing Wren marked.",
  },
  {
    read: "An anchor in the bay. Wren's note: leave me a lens under the strait, by the wreck.",
    hints: ["Look down in the bay. The anchor is on the floor.", BACK_TO_STRAIT],
    stuck: ([piece], island) => toStrait(island, piece, ["anchor", "bay-floor"]),
    wrong: ([piece], island) => lensDown(island, piece, undefined),
    solved: () =>
      "Lens is down in the strait, winking up through the water. A chart piece was under the anchor.",
    chart: "The sea between, and a dotted line out from Gull Rock.",
  },
  {
    read: "A torch, and a fish for the gull. Wren's note: send up the signal torch. I'm watching.",
    hints: [
      "Look at the gull. It's fed.",
      "A fed gull won't take shiny things. The water still sends food up.",
    ],
    stuck: ([torch], island) =>
      torch?.where === "ledge" && named(island, torch) !== "fire"
        ? "It's up. Light it."
        : torch && isShore(torch.where) && named(island, torch) !== "fire"
          ? "The water still sends food up to a fed gull. Send it up as food, then light it."
          : null,
    wrong: ([torch], island) =>
      torch && isShore(torch.where) && island.is(torch, "shiny")
        ? "Back on the shore. The gull's fed, and a fed gull leaves shiny things."
        : null,
    solved: () => "The signal torch is lit on Gull Rock. The last piece was wrapped round it.",
    chart: "The west island's light, and Wren's line from it to Gull Rock.",
  },
  // Chapter three: the third sheet, a boat's way in, on one night's tide: what each crate leaves lasts that long.
  {
    read: "An anchor on the bay floor. Wren's note: a boat's coming, and its crew will want feeding. Bring me a fish.",
    hints: [
      "Look down in the bay. The anchor is on the floor.",
      "Think about where the sea sends food.",
      "Food that rises, the sea sends up to Gull Rock. Raise it as something else, and write the fish on the beach.",
    ],
    stuck: ([piece], island) => wayHome(island, piece, "fish", ["anchor", "bay-floor"]),
    wrong: ([piece], island) =>
      piece?.where === "ledge" && named(island, piece) === "fish"
        ? "Up on Gull Rock. It rose as a fish, and the sea sends food up to the gull."
        : null,
    solved: (where) => `A fish on ${where}, for the crew. A chart piece was tied to the anchor.`,
    chart: "The beacon's island from the sea, its west shore.",
  },
  {
    read: "A map in a nest. Wren's note: the boat will feel its way up the strait tonight. Sink the map there as a lens, to catch its lantern.",
    embers: true,
    hints: (_, [map]) => [
      "Look at what holds the map up, and what a heavy thing does to a nest.",
      "Heavy in a nest breaks it, and drops into the bay. Make the map a lens at the strait, not in the nest.",
      map?.where === "nest"
        ? "Make the nest something else, and the map falls out."
        : `A lens sinks wherever it's written. Bring line ${map?.line} to the north shore, write it as a lens in hand, and throw it into the strait.`,
    ],
    stuck: ([map], island) => toStrait(island, map, ["map", "nest"]),
    wrong: ([map, nest], island) => lensDown(island, map, nest),
    solved: () =>
      "The lens is down in the strait for tonight, where the boat will see it. A chart piece was folded in the map.",
    chart: "The course, drawn bold, running south of Gull Rock.",
  },
  {
    read: "A coin, bread and a compass in a nest. Wren's note: pay the gull, and keep the compass for the crew.",
    embers: true,
    hints: (island, [, bread, compass]) => [
      "Look at the order they fall in: coin, bread, compass. And at Gull Rock.",
      named(island, bread) === "ash"
        ? `The bread's ash now. Line ${bread?.line} will do as well as line ${compass?.line}: bring either home as a compass.`
        : "The bread would feed the gull between the coin and the compass, but bread burns beside a fire. Feed it something that doesn't.",
      "A hungry gull takes the coin. Fed after that, it leaves the compass, and the compass floats home.",
    ],
    stuck: ([coin, bread, compass], island) => {
      const home = [bread, compass].some(
        (piece) => piece && isShore(piece.where) && named(island, piece) === "compass",
      );
      // Either ash will do: H names a compass in reach first, then anything in reach, afloat, sunk, then up.
      const far = (piece?: Thing) =>
        ["bay", "bay-floor", "ledge", "nest", undefined].indexOf(piece?.where) + 1 ||
        (named(island, piece) === "compass" ? -1 : 0);
      const near = far(bread) < far(compass) ? bread : compass;
      if (!home)
        return wayHome(island, near, "compass", [near === bread ? "bread" : "compass", "nest"]);
      if (!coin || coin.where === "ledge") return null;
      if (!isShore(coin.where) && coin.where !== "pack")
        return wayHome(island, coin, "coin", ["coin", "nest"]);
      return gullFed(island)
        ? "The compass is home. The gull's fed, so it leaves shiny things. Write over its food on Gull Rock, then throw the coin in."
        : "The compass is home. Throw the coin in: a hungry gull takes shiny things off the water.";
    },
    wrong: ([coin, bread, compass], island) =>
      coin?.where === "ledge" &&
      [bread, compass].every(
        (piece) => piece?.where === "ledge" && named(island, piece) === "ash",
      ) &&
      rockLit(island)
        ? "The coin's with the gull, and the bread and the compass are ash beside the fire. Bread feeds the gull only until the fire takes it, and the compass falls after the bread."
        : null,
    solved: () =>
      "The coin's with the gull, and the compass is home. A chart piece was in the lid.",
    chart: "The beacon, marked in red, where the course comes in.",
  },
  {
    read: "A crab on the strait floor. Wren's note: the boat steers by Gull Rock tonight. Hang the crab up there as a second lantern, so it sees the rock in time.",
    hints: [
      "Look down in the strait. The crab is on the floor.",
      "What rises in the strait washes up on the islet. The sea sends some things somewhere else.",
      "The sea sends food up to Gull Rock, and shiny things too while the gull's hungry. Raise the crab as one, then write it as a lantern.",
    ],
    stuck: ([piece], island) => {
      if (!piece) return null;
      const word = named(island, piece);
      if (piece.where === "ledge")
        return word === "lantern" ? null : "It's up. Write it as a lantern.";
      const food = island.is(piece, "tasty");
      if (piece.where === "pack")
        return `${food ? `Throw the ${word} in` : `Write the ${word} as a fish and throw it in`}: the sea sends food up. Once it's up, write it as a lantern.`;
      if (!isShore(piece.where)) return null;
      const from = piece.where === "islet-shore" ? "the strait from the islet" : "the water";
      return `The ${word}'s on ${placeName(piece.where)}. Pick it up there${food ? "" : ", write it as a fish,"} and throw it into ${from}: the sea sends food up to Gull Rock. Once it's up, write it as a lantern.`;
    },
    wrong: ([piece], island) =>
      piece && isShore(piece.where) && named(island, piece) === "lantern"
        ? `The lantern washed up on ${placeName(piece.where)}. The sea sends food up to Gull Rock, not lanterns.`
        : null,
    solved: () =>
      "The crab hangs on Gull Rock as a lantern for tonight. The rock shows now. A chart piece was in its shell.",
    chart: "Gull Rock and its lantern, and the course bending round it.",
  },
  {
    read: "A bottle in a nest. Wren's note: the crew will come in cold. Bank the hearth with the nest, and leave the bottle on the shelf as a map to read by it.",
    embers: true,
    hints: (island, [, nest]) => [
      "Look at the nest. Nothing leaves it while it's a nest.",
      island.gateOpen
        ? "With the key on the gate, the draught takes embers from the hearth to the shelf. Take the key off the gate and keep hold of it while you write the embers."
        : `The gate's shut, so there's no draught. ${nest?.where === "hearth" ? `Write line ${nest.line} as embers.` : `Once line ${nest?.line} is in the hearth, write it as embers.`}`,
      "The key on the gate opens it. Carry both in, then take the key off and keep hold of it before the embers.",
    ],
    stuck: ([bottle, nest], island) => {
      if (!bottle || !nest) return null;
      const ash = [bottle, nest].every((piece) => named(island, piece) === "ash");
      if (bottle.where === "shelf" && nest.where === "shelf" && ash)
        return `Both are ash on the shelf. Carry line ${nest.line} to the hearth${island.gateOpen ? ", then take the key off the gate and keep hold of it" : ""}. Write line ${nest.line} as embers, and line ${bottle.line} as a map.`;
      const down = [bottle, nest].find((piece) => piece.where === "bay-floor");
      return down ? wayHome(island, down, "plank") : null;
    },
    wrong: (_, island, laws) =>
      laws?.has("draught") && island.gateOpen
        ? "The draught. With the key on the gate, it pulls embers from the hearth to the shelf, and anything there that burns goes up."
        : null,
    solved: () =>
      "Embers in the hearth, and the map on the shelf to read by them. A chart piece was in the bottle.",
    chart: "Open sea south of the boat. Nothing in its way.",
  },
  {
    read: (island) =>
      `A map by the barrel. Wren's note: Gull Rock's fire tells a boat there's a harbour. There isn't one. Leave the map up there instead.${rockLit(island) ? "" : " You put that fire out already."}`,
    hints: (island) => [
      "Look at what's on Gull Rock.",
      rockLit(island)
        ? "Paper burns beside a fire. Up there, the map needs the fire out."
        : "Gull Rock's fire is out, so paper keeps up there.",
      "The sea sends food up to Gull Rock. With the fire out, send the map up as food, then write it back as a map.",
    ],
    stuck: ([map], island) =>
      map?.where !== "ledge" || named(island, map) === "map"
        ? null
        : rockLit(island)
          ? "It's up, beside the fire. Write Gull Rock's fire as something else first."
          : "It's up, and the fire's out. Write it as a map.",
    wrong: ([map], island) =>
      !(map?.where === "ledge" && named(island, map) === "map") &&
      island.at("ledge").some((thing) => thing.line !== map?.line && named(island, thing) === "map")
        ? `That map wasn't the crate's. The crate counts its own map, line ${map?.line}.`
        : map?.where === "ledge" && named(island, map) === "ash" && rockLit(island)
          ? "Ash beside Gull Rock's fire, where the map went up. Paper burns."
          : null,
    solved: () =>
      "The map on Gull Rock, and the false fire out. The last piece was rolled inside it.",
    chart: "A boat with a lantern on its mast, west of Gull Rock, setting out.",
  },
  // Chapter four: the crossing, on the boat's own night. Each crate's first idea is an earlier crate's answer.
  // After a trap, H says where to look, then the rule, then the answer.
  {
    read: "A crab on the strait floor, and embers in the hearth. Wren's note: the crew come in cold and hungry. Raise the crab as a fish, and cook it in the hearth. Keep the hearth lit.",
    hints: [
      "Look at the gate. The way into the workshop is the way the draught comes in.",
      "With the key on the gate, the draught takes embers from the hearth to the shelf, where they go out. And the sea sends food up to Gull Rock.",
      "Raise the crab as a plank: it drifts to the islet. Carry it in, and write it as a fish. Carry the ash back to the hearth, take the key off the gate, and write the ash as embers.",
    ],
    stuck: ([crab, embers], island) => {
      if (crab?.where === "ledge")
        return [
          "Look at Gull Rock. The crab went up there as food.",
          rockLit(island)
            ? "Only heavy things fall off Gull Rock, into the bay. What floats comes home from there."
            : "With Gull Rock's fire out, a thing that flies leaves the rock and comes home.",
          `${wayHome(island, crab, "fish")} Then carry it in to the hearth.`,
        ];
      const word = named(island, crab);
      // Down from Gull Rock, or raised and drifted ashore: the rest of the way is a carry.
      if (crab && (isShore(crab.where) || crab.where === "pack"))
        return `${word === "fish" ? "" : `Write the ${word} as a fish. `}Carry it in to the hearth. The key on the gate opens the way.`;
      if (crab?.where !== "hearth" || !embers) return null;
      if (word !== "fish") return `Write the ${word} as a fish.`;
      if (embers.where === "hearth" && named(island, embers) === "embers") return null;
      return [
        `Look at the ${named(island, embers)} ${embers.where === "hearth" ? "in the hearth" : lying(embers.where)}. The embers went out.`,
        "Embers keep only in the hearth, and the draught blows them out of it while the key's on the gate.",
        `${embers.where === "hearth" ? "" : "Carry the ash to the hearth. "}${island.gateOpen ? "Take the key off the gate, then w" : "W"}rite the ash as embers.`,
      ];
    },
    wrong: ([crab, embers], island, laws) =>
      crab?.where === "ledge" && laws?.has("water")
        ? "Up to Gull Rock. The sea sends food there, not home."
        : laws?.has("draught")
          ? "The draught took the embers to the shelf, and they went out."
          : laws?.has("out") && embers && embers.where !== "hearth"
            ? "Embers keep only in the hearth. Anywhere else, they go out."
            : null,
    solved: () =>
      "Supper in the hearth, and the hearth lit for the crew. A chart piece was in the crab's shell.",
    chart: "The north strait, sounded, and a mark where the boat turns in.",
  },
  {
    read: "A map in a nest, an anchor on the bay floor. Wren's note: the boat needs a mooring, and I want my map back. Trade them.",
    hints: [
      "Look at the nest, and think what something heavy does to one.",
      "Heavy in a nest breaks it, and all of it falls. Sticks float home, and a nest is a nest anywhere.",
      "Write the map as an anchor where it sits. Then the sticks as a nest, and the old anchor as a map.",
    ],
    stuck: ([map, nest, anchor], island) => {
      // The nest broken, the rest said in turn, so H never repeats a step already taken.
      if (named(island, nest) !== "nest") {
        const old = untouched(island, anchor!, ["anchor", "bay-floor"])
          ? `Then write ${OLD_ANCHOR}`
          : wayHome(island, anchor, "map");
        return [wayHome(island, nest, "nest", ["nest", "nest"]), old].filter(
          (step) => !!step,
        ) as string[];
      }
      // Out of the nest some other way, as crate 1's map came out.
      if (map && map.where !== "nest" && !(FLOORS as readonly string[]).includes(map.where))
        return [
          `Look at the ${named(island, map)}. The crate wants it down on the sea floor.`,
          "Anything heavy sinks where it goes in the water.",
          named(island, map) === "anchor"
            ? "Throw the anchor in the bay: it sinks."
            : `Write the ${named(island, map)} as an anchor, and throw it in the bay.`,
        ];
      // Once the map has sunk and the nest is back, the old anchor is the last step, though it hasn't moved.
      if (map?.where !== "nest" && untouched(island, anchor!, ["anchor", "bay-floor"]))
        return `Write ${OLD_ANCHOR}`;
      return wayHome(island, anchor, "map", ["anchor", "bay-floor"]);
    },
    wrong: ([map, nest], island, laws) =>
      map && isShore(map.where) && named(island, map) === "map" && named(island, nest) !== "nest"
        ? "The map floated home, but this crate wants it on the sea floor as an anchor, and the nest kept."
        : laws?.has("nest") && named(island, nest) === "sticks"
          ? "Heavy in the nest: it broke, and the sticks floated home."
          : null,
    solved: () =>
      "The mooring's down for the boat, and the map's home. A chart piece was tied to the ring.",
    chart: "Soundings off the beacon, and an anchor marked where it holds.",
  },
  {
    read: "A crab on the strait floor. Wren's note: the boat rides light. Sink the crab in the bay as an anchor, for ballast.",
    hints: [
      "Look at where the crab is. The strait floor isn't the bay's.",
      "The sea sends food up to Gull Rock from any water, and anything heavy falls off the rock into the bay.",
      "Write the crab as a fish: it goes up to Gull Rock. Then write it as an anchor: it falls in the bay and sinks.",
    ],
    // From anywhere the crab can be, the fewest changes to the bay floor.
    stuck: ([crab], island) => {
      if (!crab || untouched(island, crab, ["crab", "strait-floor-1"])) return null;
      const word = named(island, crab);
      const anchor = word === "anchor" ? "" : `Write the ${word} as an anchor. `;
      if (crab.where.startsWith("strait-floor"))
        return [
          `Look down. The ${word}'s still on the strait floor.`,
          "The sea sends food up to Gull Rock from any water, and anything heavy falls off the rock into the bay.",
          `Write the ${word} as a fish so it goes up to Gull Rock. Once it's there, write it as an anchor.`,
        ];
      if (crab.where === "bay-floor") return anchor || null;
      if (crab.where === "ledge")
        return `${anchor}Heavy, it falls off Gull Rock into the bay and sinks.`;
      if (crab.where === "bay") return `${anchor}It sinks where it floats.`;
      return [
        `Look at the ${word} ${lying(crab.where)}. It's out of the water.`,
        "Anything heavy sinks where it goes in the water.",
        `${anchor}Carry it to the beach, and throw it in the bay.`,
      ];
    },
    wrong: ([crab], island) =>
      crab?.where.startsWith("strait-floor") && named(island, crab) === "anchor"
        ? "An anchor sinks where it's written. That's the strait floor, not the bay's."
        : null,
    solved: () => "Ballast on the bay floor, for the boat. A chart piece came up with it.",
    chart: "Gull Rock, dark but for its lantern, and the course passing south of it.",
  },
  {
    read: "A map, a nest and a bottle. Wren's note: my helper packs the crates after me. I asked it for a light for the mast, nothing else. What it changed is in History.",
    hints: [
      "Look in History. Each row opens with a click, and shows the word a line had before.",
      "The helper's rows are Repack a crate's piece, and both made a light. A mast's light has to float. Undo edit puts the other back, and counts as a change.",
      "Undo edit on the Repack whose word was map: it rises and floats home. Then the nest: Undo edit on the Rewrite a thing's word whose word was nest, or write the sticks as a nest.",
    ],
    stuck: ([map, , bottle], island) =>
      bottle && bottle.where !== "nest" && named(island, bottle) === "bottle"
        ? [
            "Look at the bottle. It was the helper's lantern.",
            "A lantern floats, so it can ride a mast. A lens is heavy: it sinks. Undo the lens's Repack.",
            "Write the bottle as a lantern again.",
          ]
        : wayHome(island, map, "map", ["lens", "bay-floor"]),
    wrong: ([map, , bottle], island) =>
      bottle && bottle.where !== "nest" && named(island, bottle) === "bottle"
        ? "That Undo took back the lantern, the light that floats. The bottle's a bottle again."
        : map?.where === "bay-floor" && named(island, map) === "lens"
          ? "Down on the bay floor. The lens broke the nest."
          : null,
    solved: () =>
      "A lantern for the mast, the map home, and the nest kept. A chart piece was folded in the map.",
    chart: "A note in the margin, in another hand, crossed out.",
  },
  {
    read: "Two lenses and a crab, all on the bay floor. Wren's note: the crew's fare. A coin and a fish for the gull, and a coin for us.",
    hints: [
      "Look at the order. What the gull takes depends on whether it's eaten.",
      "A hungry gull takes the first shiny thing off the water. Fed, it leaves the next.",
      "Raise one lens as a coin while the gull's hungry. Then the crab as a fish, then the other lens as a coin.",
    ],
    stuck: ([first, crab, second], island) => {
      const rule = "A fed gull leaves shiny things. Hungry, it takes the first one off the water.";
      if (fedTooSoon(island, [first, crab, second]))
        return [
          "Look at Gull Rock. The gull's fed, and no coin is up there.",
          rule,
          "Write the gull's fish as a lantern, and it's hungry. Get a coin in the water, then write the lantern as a fish.",
        ];
      // Halfway back: the gull's hungry again, and wants a coin before its fish.
      if (crab?.where !== "ledge" || named(island, crab) === "fish") return null;
      const coins = [first, second].filter((piece) => named(island, piece) === "coin");
      if (coins.some((coin) => coin!.where === "ledge"))
        return [rule, `A coin's up. Write line ${crab.line}, on Gull Rock, as a fish.`];
      return coins.some((coin) => !(FLOORS as readonly string[]).includes(coin!.where))
        ? [rule, `Throw a coin in the bay for the gull, then write line ${crab.line} as a fish.`]
        : null;
    },
    wrong: (pieces, island) =>
      fedTooSoon(island, pieces)
        ? "A coin came home. The gull ate first, and a fed gull leaves shiny things."
        : null,
    solved: () =>
      "The gull's paid, coin and fish, and the crew's coin is home. A chart piece was in the crab's claw.",
    chart: "Soundings where the course turns north, past the island.",
  },
  {
    read: "A bottle, a coin and a map in a nest. Wren's note: the boat's in sight. Feed the gull, bring the coin ashore, and sink the map as a lens.",
    hints: [
      "Look at the order they'd fall in: bottle, coin, map. And at the gull.",
      "A lens breaks the nest, and all of it falls, lowest line first. What falls before the coin can feed the gull.",
      "Write the bottle as a fish where it sits. Then the map as a lens. Then the sticks, at home, as a nest.",
    ],
    stuck: ([bottle, coin, , nest], island) => {
      const word = named(island, bottle);
      if (bottle && bottle.where !== "nest" && !gullFed(island))
        return [
          "Look at the gull. Nothing's fed it.",
          "The sea sends food up to Gull Rock, and a fed gull leaves the coin alone.",
          bottle.where === "ledge"
            ? `It's up. Write the ${word} as a fish.`
            : `${word === "fish" ? "Throw the fish in" : `Write the ${word} as a fish and throw it in`}: the sea sends food up.`,
        ];
      if (coin?.where !== "nest") {
        const home = wayHome(island, coin, "coin", ["coin", "nest"]);
        if (home)
          return coin?.where === "ledge"
            ? [
                "Look at Gull Rock. The coin's up there.",
                "Off Gull Rock, heavy things fall in the bay. With the fire out, things that fly come home.",
                home,
              ]
            : home;
      }
      return named(island, nest) === "nest"
        ? null
        : wayHome(island, nest, "nest", ["nest", "nest"]);
    },
    wrong: ([, coin], island, laws) =>
      coin?.where === "ledge" &&
      named(island, coin) === "coin" &&
      laws?.has("water") &&
      !gullFed(island)
        ? "The coin went up to Gull Rock. It fell before anything fed the gull."
        : null,
    solved: () =>
      "Fish for the gull, the coin ashore, and the lens down to light the mooring. The last piece was in the bottle.",
    chart: "Wren's boat, moored at the beacon, its lantern lit.",
  },
];

export interface Caption {
  readonly text: string;
  // The beat a line belongs to, or null for a reaction to something that just happened.
  readonly beat: number | null;
}

// The keeper's queue after new lines. A beat's lines wait only while that beat is current. A reaction waits ahead of
// a beat's lines that arrive after it, and a newer reaction replaces any older one still waiting.
export function enqueue(
  queue: readonly Caption[],
  lines: readonly Caption[],
  current: number,
  urgent: boolean,
): Caption[] {
  const reacting = lines.some((line) => line.beat === null);
  const kept = queue.filter(
    (line) =>
      (line.beat === null ? !reacting : line.beat === current) &&
      !lines.some((next) => next.text === line.text),
  );
  return urgent ? [...lines, ...kept] : [...kept, ...lines];
}

// One-off reactions, keyed by what happened.
const REACTIONS: Readonly<Record<string, string>> = {
  nowhere: "Put it down by something. The barrel, the lamp, a shore.",
  rooted: "That won't lift. It's a tree.",
  "standing-on": "That's what you're standing on.",
  "gate-shut": "The gate's shut. The key opens it.",
  tree: "The tree's in the way. It's in the ledger, though.",
  swim: "Splash. Back to the shore with you.",
  "tree-fire": "Still soaked from the storm. Fire won't take. Change what it is.",
  "embers-out": "Embers go out on wet sand. Something that stays lit.",
  doused: "Water puts fire out. Light it once it's there.",
  "toy-sun": "Bright. Small, though. It'll do.",
  "first-light": "There. Now I can see you.",
  drift: "Stream's quick. Floating things go where it goes.",
  "light-home": "Lights wash home. The current won't take one out to the rock.",
  "gull-took": "Gulls. Anything shiny on the water is theirs.",
  "gull-fed": "Fed. It'll leave the shiny things alone for a while.",
  empty: "Nothing there to pick up.",
  far: "Out of reach from here.",
  moved: "That moved without anyone carrying it. Somebody wrote it there.",
  "nest-broke": "The nest's just sticks now. The gull won't like it.",
  "compass-back": "My compass! History keeps everything, you know. I mostly don't.",
  "not-own": "A copy. Looks right. The island knows its own.",
  "map-back": "The map. Look. The old causeway, under the strait.",
  "map-pretending": "That's my map's ash, pretending. History knows which was which.",
  "embers-pretending": "That's my embers' ash, pretending. History knows which was which.",
  "embers-back": "Not the embers. Please.",
  "embers-early": "History says it was you, line 9. Saved my compass.",
  "stones-float": "Stones, floating. You signed that?",
  boat: "A boat. The island's never had one.",
  "boat-bay": "The bay's the gull's. Boats cross the strait.",
  "lens-lit": "Light. Going nowhere, but light.",
  "compass-aimed": "It's pointing. Nothing to point with yet.",
  "grey-dawn": "Sun's up. Fog isn't.",
  "gull-warn": "The gull's watching that.",
  refused: "The ledger changed under me. Try that again.",
  "page-turn": "Things moved while you were away. The island's caught up.",
};

// The board in the workshop: the laws, as the keeper chalked them up.
export const BOARD: readonly string[] = [
  "The board says: heavy things sink, unless they float. Floating things follow the current.",
  "The stream keeps heavy things. Everything else goes to the cove.",
  "Fire burns what burns beside it. Water puts it out. Embers keep only at the hearth.",
  "The gull takes food and shiny things off open water. Once fed, it leaves the shiny ones.",
  "Wind on the ledge: what flies goes to the beach, what's heavy goes in the bay.",
];

export function reaction(topic: string, detail?: string): string | null {
  if (topic === "parcel") return `The island doesn't know "${detail ?? "that"}". Yet.`;
  if (topic === "toy") return `That's a toy ${detail ?? "one"}. Cute. The island knows its own.`;
  if (topic === "sky") return skyLine(detail ?? "");
  return REACTIONS[topic] ?? null;
}

function skyLine(name: string): string {
  if (name === "sun") return "Sun's up.";
  if (name === "moon") return "Moon's back. Fine by me.";
  return `A ${name} in the sky. Doesn't clear the fog.`;
}

// What the keeper says about one step of a chain, when it's worth a word. The thing is as the step leaves it.
// What moved is judged by the word it had as it moved, not one written over it since.
export function stepReaction(
  write: Write,
  motion: Motion,
  took: string,
  thing: Thing | undefined,
  world: World,
) {
  const kind = thing && kindOf(world, thing.word);
  const moved = kindOf(world, took);
  // Food feeds the gull only if it's still food once it's up: bread burns beside Gull Rock's fire.
  if (motion === "carried")
    return has(moved, "shiny") ? "gull-took" : kind && has(kind, "tasty") ? "gull-fed" : null;
  if (write.kind === "move" && motion === "drift" && write.from === "stream") return "drift";
  const home = write.kind === "move" && motion === "drift" && isShore(write.to) && !!thing;
  if (home && has(moved, "glows")) return "light-home";
  // Shiny things drift home only past a fed gull (laws.ts, water).
  if (home && has(moved, "shiny")) return "gull-fed";
  if (write.kind === "move" && write.to === "bay" && kind && has(kind, "carries"))
    return "boat-bay";
  const shore = thing && isShore(thing.where);
  if (write.kind === "rewrite" && write.law === "out" && shore) return "embers-out";
  if (write.kind === "rewrite" && write.law === "doused") return "doused";
  // Embers written back on the shelf catch it again before the next settled look, so the write itself tells.
  if (
    write.kind === "rewrite" &&
    write.line === LINES.embers &&
    thing?.where === "shelf" &&
    kindOf(world, write.word).name === "embers"
  )
    return "embers-back";
  return null;
}

const OWN: Readonly<Record<string, number>> = {
  key: LINES.key,
  compass: LINES.compass,
  lens: LINES.lens,
};

// The keeper says something when a later snapshot shows the island did something worth a word.
export function noticeChange(before: Island, after: Island): string | null {
  const word = (island: Island, line: number) => {
    const thing = island.line(line);
    return thing ? kindOf(island.world, thing.word).name : "";
  };
  if (!before.lampLit && after.lampLit)
    return after.at("lamp").some((thing) => word(after, thing.line) === "sun")
      ? "toy-sun"
      : "first-light";
  if (!before.carrierExists && after.carrierExists) return "boat";
  // A key, compass or lens written fresh looks the part, but the gate and beacon want the keeper's own line.
  const copies = (island: Island) =>
    (["gate", "beacon"] as const).flatMap((spot) =>
      island.at(spot).filter((thing) => {
        const own = OWN[word(island, thing.line)];
        return own !== undefined && own !== thing.line;
      }),
    ).length;
  if (copies(after) > copies(before)) return "not-own";
  const fireAtBank = (island: Island) => island.at("bank").some((thing) => island.is(thing, "hot"));
  if (after.bankBlocked && fireAtBank(after) && !fireAtBank(before)) return "tree-fire";
  if (
    !before.gateOpen &&
    after.gateOpen &&
    word(after, LINES.embers) !== "embers" &&
    word(after, LINES.compass) === "compass"
  )
    return "embers-early";
  if (word(before, LINES.compass) === "ash" && word(after, LINES.compass) === "compass")
    return "compass-back";
  if (word(before, LINES.map) === "ash" && word(after, LINES.map) === "map") return "map-back";
  // A guess at the piles: the wrong one rewritten into a compass.
  for (const [line, topic] of [
    [LINES.map, "map-pretending"],
    [LINES.embers, "embers-pretending"],
  ] as const)
    if (word(before, line) === "ash" && word(after, line) === "compass") return topic;
  if (word(before, LINES.nest) === "nest" && word(after, LINES.nest) === "sticks")
    return "nest-broke";
  const taken = after
    .at("ledge")
    .some((thing) => after.is(thing, "shiny") && before.line(thing.line)?.where !== "ledge");
  if (taken) return "gull-took";
  if (!before.beacon.lit && after.beacon.lit && !after.beacon.aimed) return "lens-lit";
  if (!before.beacon.aimed && after.beacon.aimed && !after.beacon.lit) return "compass-aimed";
  if (after.light === "grey" && before.light !== "grey") return "grey-dawn";
  const sky = word(after, LINES.sky);
  if (sky !== word(before, LINES.sky) && sky !== "sun") return `sky:${sky}`;
  return null;
}
