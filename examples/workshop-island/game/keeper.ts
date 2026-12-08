import type { WorkArrival } from "dohc/app";
import { CHAPTER } from "./crates.ts";
import type { Tile } from "./map.ts";
import type { Island } from "./progress.ts";
import type { Motion } from "./scene.ts";
import type { Thing, Write } from "./types.ts";
import { LINES, STRAIT, has, isShore, kindOf, type World } from "./world.ts";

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
export interface CrateLines {
  // Said as it opens, of the island as it opens.
  readonly read: string | ((island: Island) => string);
  readonly hints: readonly string[];
  // Said once it's kept, with where its piece ended up, like "the beach".
  readonly solved: (where: string) => string | readonly string[];
  // What its piece of the chart shows.
  readonly chart: string;
  // A hint that reads the island, said ahead of the others while it applies.
  readonly stuck?: (pieces: readonly (Thing | undefined)[], island: Island) => string | null;
  // Why a tempting move went wrong, said once, as soon as the island shows it. H says stuck instead: how to come back.
  readonly wrong?: (pieces: readonly (Thing | undefined)[], island: Island) => string | null;
}

const PLACE_NAMES: Readonly<Record<string, string>> = {
  "north-shore": "the north shore",
  "islet-shore": "the islet shore",
};
export const placeName = (where: string) => PLACE_NAMES[where] ?? `the ${where}`;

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
export const chartRead = (pieces: number) =>
  pieces > CHAPTER
    ? pieces >= CRATE_LINES.length
      ? "Wren's second sheet, whole. A line runs from Gull Rock to the west light."
      : `Wren's second sheet, pinned over the first. ${pieces - CHAPTER} of ${CHAPTER} pieces.`
    : pieces >= CHAPTER
      ? "Wren's chart, whole. The last piece is west of the rock."
      : `Wren's chart. ${pieces} of ${CHAPTER} pieces.`;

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
// Anything hot on the ledge is Gull Rock's fire.
const rockLit = (island: Island) => island.at("ledge").some((thing) => island.is(thing, "hot"));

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
    hints: [
      "Look at what's beside the bread when it reaches the ledge.",
      "Bread burns up there, so it won't feed the gull. Get a coin home without the water lifting it.",
      "Embers light the nest. Whatever was the embers comes home as ash.",
    ],
    stuck: ([coin, other, bread], island) => {
      const coins = [coin, other];
      const fed = island.at("ledge").some((thing) => island.is(thing, "tasty"));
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
      const fed = island.at("ledge").some((thing) => island.is(thing, "tasty"));
      if (isShore(coin.where) || coin.where === "pack")
        return fed
          ? "It wants a hungry gull. Write over every fish on the ledge, then throw the coin in."
          : "It's hungry now. Throw the coin in.";
      return !fed && coin.where === "nest"
        ? "It's hungry now. Get the coin out of the nest."
        : null;
    },
    wrong: ([coin], island) =>
      coin &&
      isShore(coin.where) &&
      named(island, coin) === "coin" &&
      island.at("ledge").some((thing) => island.is(thing, "tasty"))
        ? "The coin's on the shore. The gull's fed, and a fed gull leaves shiny things."
        : null,
    solved: (where) => `Coin's on ${where}, with the gull. It paid in paper: a chart piece.`,
    chart: "The west island's near shore, and a landing Wren marked.",
  },
  {
    read: "An anchor in the bay. Wren's note: leave me a lens under the strait, by the wreck.",
    hints: [
      "Look down in the bay. The anchor is on the floor.",
      "Write it as a plank so it rises. Carry it to the strait, make it a lens, and throw it in from the bank.",
    ],
    stuck: ([piece], island) => {
      if (!piece) return null;
      const word = named(island, piece);
      if (piece.where.startsWith("strait-floor"))
        return word === "lens" ? null : `It's on the strait floor. Write the ${word} as a lens.`;
      if (piece.where === "bay-floor")
        return word === "anchor"
          ? null
          : "Write it as a plank so it rises. Carry it to the strait, make it a lens, and throw it in from the bank.";
      if (piece.where === "bay" || piece.where.startsWith("strait")) return null;
      if (piece.where === "ledge")
        return "Up on Gull Rock, out of reach. Write it heavy and it drops back in the bay.";
      return word === "lens"
        ? "Throw the lens into the strait from the bank."
        : "Take it to the strait. Make it a lens, and throw it in from the bank.";
    },
    wrong: ([piece], island) =>
      piece?.where === "bay-floor" && named(island, piece) === "lens"
        ? "Down on the bay floor. A lens shines, but it's heavy."
        : null,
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
  "gate-shut": "Shut. The gate opens for its own key.",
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
