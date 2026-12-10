import type { WorkArrival } from "dohc/app";
import { nextReaction } from "./laws.ts";
import type { Island } from "./progress.ts";
import { ON_LAND, type Thing } from "./types.ts";
import { FLAGS, FLOORS, LAND, SHORES, kindOf, type Flag } from "./world.ts";

// After the bottles, crates: one puzzle each, made by hand. A crate washes up on the visitor's shore. Carried up onto
// land, it opens: its pieces land where it says, and its count starts. Once its goal holds on a settled island, the
// island keeps it, and its box and pieces go off the map for the next crate to reuse. The Crates table keeps a row for
// each crate that's come in.
//   - Changes count the way a bottle's do, from the moment it opens: the ledger's versions, less Since. Its own
//     pieces are written before Since is taken, so they aren't the person's. Moves are free, and so are the laws'
//     own rewrites, which operations.js checks against the table and adds to Since.
//   - The best mark is par or under, and only for a fair crate: a move no hand or law could make, or a world.json
//     edit, while it's open forfeits it.

export const CRATE = "crate";

export interface Crate {
  // The goal, as the lid says it.
  readonly text: string;
  readonly par: number;
  // What it brings, in line order, and the flags each piece must have for the crate to work as made. Keep in step
  // with PIECES in operations.js; the example's test checks both.
  readonly pieces: readonly (readonly [word: string, where: string, flags: readonly Flag[]])[];
  // What the gull has to be when it opens: fed, or it takes what the crate needs; hungry, or it won't take what the
  // crate gives it; or either.
  readonly gull: Gull;
  // What the goal asks of its pieces: which piece, what it must be called, and where it must be, if anywhere. Keep in
  // step with GOALS in operations.js, which checks it again when the crate is kept.
  readonly goal: readonly (readonly [piece: number, name: string, area: Area])[];
  // It waits for Gull Rock's fire to be lit, which its par counts on. Keep in step with LIT in operations.js.
  readonly lit?: boolean;
  // Pieces its lid doesn't tell apart: any of them fills another's goal entry. Keep in step with LOOSE in operations.js.
  readonly loose?: readonly number[];
  // Wren's helper repacks pieces as it opens, in order: the app writes each word on its piece through Pack, which adds
  // the change to Since, as a law's is. Keep in step with REPACKED in operations.js.
  readonly packed?: readonly (readonly [piece: number, word: string])[];
}

export type Gull = "fed" | "hungry" | "";
export const CHAPTER = 6;
export const chapterEnd = (kept: number) => kept > 0 && kept % CHAPTER === 0;

export type Area =
  | "shore"
  | "ledge"
  | "hearth"
  | "shelf"
  | "strait-floor"
  | "bay-floor"
  | "floor"
  | "";
export const AREAS: Readonly<Record<Area, readonly string[] | null>> = {
  shore: SHORES,
  ledge: ["ledge"],
  hearth: ["hearth"],
  shelf: ["shelf"],
  "strait-floor": FLOORS.filter((floor) => floor !== "bay-floor"),
  "bay-floor": ["bay-floor"],
  floor: FLOORS,
  "": null,
};

// Pieces packed alike are alike, and so are a crate's loose pieces: the goal holds if each of its entries fits a
// different piece alike with the entry's own, in any order. Keep in step with keep in operations.js.
export const alike = (crate: Crate, piece: number, index: number) =>
  crate.pieces[piece]![0] === crate.pieces[index]![0] ||
  (!!crate.loose?.includes(piece) && crate.loose.includes(index));
export function matches(
  crate: Crate,
  fits: (piece: number, name: string, area: Area) => boolean,
  used: readonly number[] = [],
): boolean {
  const entry = crate.goal[used.length];
  if (!entry) return true;
  const [index, name, area] = entry;
  return crate.pieces.some(
    (_, piece) =>
      alike(crate, piece, index) &&
      !used.includes(piece) &&
      fits(piece, name, area) &&
      matches(crate, fits, [...used, piece]),
  );
}

export function holds(island: Island, crate: Crate, pieces: readonly (Thing | undefined)[]) {
  return matches(crate, (piece, name, area) => {
    const thing = pieces[piece];
    const places = AREAS[area];
    return (
      !!thing &&
      kindOf(island.world, thing.word).name === name &&
      (!places || places.includes(thing.where))
    );
  });
}

export const CRATES: readonly Crate[] = [
  {
    text: "Get the map out of the nest.",
    par: 1,
    pieces: [
      ["nest", "nest", ["burns"]],
      ["map", "nest", ["burns"]],
    ],
    gull: "",
    goal: [[1, "map", "shore"]],
  },
  {
    text: "Bring the coin home from Gull Rock.",
    par: 2,
    pieces: [["coin", "ledge", ["shiny"]]],
    gull: "fed",
    goal: [[0, "coin", "shore"]],
  },
  {
    text: "Burn both maps and bring the coin home.",
    par: 1,
    pieces: [
      ["map", "nest", ["burns"]],
      ["map", "nest", ["burns"]],
      ["coin", "nest", ["shiny"]],
      ["nest", "nest", ["burns"]],
    ],
    gull: "fed",
    goal: [
      [0, "ash", ""],
      [1, "ash", ""],
      [2, "coin", "shore"],
    ],
  },
  {
    text: "Pay the gull by putting the coin on Gull Rock.",
    par: 1,
    pieces: [["coin", "beacon", ["shiny"]]],
    gull: "fed",
    goal: [[0, "coin", "ledge"]],
  },
  {
    text: "Leave embers in the hearth and keep the map safe.",
    par: 1,
    pieces: [
      ["plank", "hearth", ["floats", "burns"]],
      ["map", "shelf", ["burns"]],
    ],
    gull: "",
    goal: [
      [0, "embers", "hearth"],
      [1, "map", ""],
    ],
  },
  {
    text: "Burn the map, but save the letter.",
    par: 1,
    pieces: [
      ["letter", "nest", ["burns"]],
      ["nest", "nest", ["burns"]],
      ["map", "nest", ["burns"]],
    ],
    gull: "",
    goal: [
      [0, "map", "shore"],
      [2, "ash", ""],
    ],
  },
  // Chapter two: each crate's first idea is a law learned in chapter one, and here it costs one change over par.
  {
    text: "Get the letter out and keep the nest intact.",
    par: 2,
    pieces: [
      ["letter", "nest", ["burns"]],
      ["nest", "nest", ["burns"]],
    ],
    gull: "",
    goal: [
      [0, "map", "shore"],
      [1, "nest", ""],
    ],
  },
  {
    text: "Give the gull one coin and bring the other home.",
    par: 2,
    pieces: [
      ["coin", "nest", ["shiny"]],
      ["coin", "nest", ["shiny"]],
      ["fish", "nest", ["tasty"]],
      ["nest", "nest", ["burns"]],
    ],
    gull: "hungry",
    goal: [
      [0, "coin", "shore"],
      [1, "coin", "ledge"],
    ],
  },
  {
    text: "Once more: one coin for the gull, one coin home.",
    par: 2,
    pieces: [
      ["coin", "nest", ["shiny"]],
      ["coin", "nest", ["shiny"]],
      ["bread", "nest", ["burns", "tasty"]],
      ["nest", "nest", ["burns"]],
    ],
    gull: "hungry",
    goal: [
      [0, "coin", "shore"],
      [1, "coin", "ledge"],
    ],
  },
  {
    text: "Pay the gull with the coin.",
    par: 2,
    pieces: [
      ["coin", "nest", ["shiny"]],
      ["fish", "nest", ["tasty"]],
      ["nest", "nest", ["burns"]],
      ["fish", "ledge", ["tasty"]],
    ],
    gull: "hungry",
    goal: [[0, "coin", "ledge"]],
  },
  {
    text: "Turn the anchor into a lens and sink it in the strait.",
    par: 2,
    pieces: [["anchor", "bay-floor", ["heavy"]]],
    gull: "",
    goal: [[0, "lens", "strait-floor"]],
  },
  {
    text: "Get the signal torch onto Gull Rock.",
    par: 2,
    pieces: [
      ["torch", "barrel", ["hot"]],
      ["fish", "ledge", ["tasty"]],
    ],
    gull: "",
    // Lit on Gull Rock, for the west light to answer.
    goal: [[0, "fire", "ledge"]],
  },
  {
    text: "Bring the anchor ashore as a fish.",
    par: 2,
    pieces: [["anchor", "bay-floor", ["heavy"]]],
    gull: "",
    goal: [[0, "fish", "shore"]],
  },
  {
    text: "Sink the map in the strait as a lens.",
    par: 2,
    pieces: [
      ["map", "nest", ["burns"]],
      ["nest", "nest", ["burns"]],
    ],
    gull: "",
    goal: [[0, "lens", "strait-floor"]],
  },
  {
    text: "Pay the gull the coin and bring the compass home.",
    par: 2,
    pieces: [
      ["coin", "nest", ["shiny"]],
      ["bread", "nest", ["burns", "tasty"]],
      ["compass", "nest", ["shiny", "burns"]],
      ["nest", "nest", ["burns"]],
    ],
    gull: "hungry",
    goal: [
      [2, "compass", "shore"],
      [0, "coin", "ledge"],
    ],
    lit: true,
    loose: [1, 2],
  },
  {
    text: "Hang the crab on Gull Rock as a lantern.",
    par: 2,
    pieces: [["crab", "strait-floor-1", ["heavy"]]],
    gull: "",
    goal: [[0, "lantern", "ledge"]],
  },
  {
    text: "Put the bottle on the shelf as a map, and the nest in the hearth as embers.",
    par: 3,
    pieces: [
      ["bottle", "nest", []],
      ["nest", "nest", ["burns"]],
    ],
    gull: "",
    goal: [
      [0, "map", "shelf"],
      [1, "embers", "hearth"],
    ],
  },
  {
    text: "Leave the map on Gull Rock.",
    par: 3,
    pieces: [["map", "barrel", ["burns"]]],
    gull: "",
    // On Gull Rock for the boat to read. Its par counts on the fire it puts out: opened with the fire out, it's under.
    goal: [[0, "map", "ledge"]],
  },
  // Chapter four: the crossing. Each crate's trap is an earlier crate's answer.
  {
    text: "Raise the crab from the strait as a fish, cook it in the hearth, and keep the hearth lit.",
    par: 3,
    pieces: [
      ["crab", "strait-floor-1", ["heavy"]],
      ["embers", "hearth", ["hot", "brief"]],
    ],
    gull: "",
    goal: [
      [0, "fish", "hearth"],
      [1, "embers", "hearth"],
    ],
  },
  {
    text: "Swap them: sink the map as an anchor, bring the anchor ashore as a map, and keep the nest.",
    par: 3,
    pieces: [
      ["map", "nest", ["burns"]],
      ["nest", "nest", ["burns"]],
      ["anchor", "bay-floor", ["heavy"]],
    ],
    gull: "",
    goal: [
      [0, "anchor", "floor"],
      [2, "map", "shore"],
      [1, "nest", ""],
    ],
  },
  {
    text: "Sink the crab in the bay as an anchor.",
    par: 2,
    pieces: [["crab", "strait-floor-1", ["heavy"]]],
    gull: "",
    goal: [[0, "anchor", "bay-floor"]],
  },
  {
    text: "Keep a light for the boat's mast, and put everything else back as Wren packed it.",
    par: 2,
    pieces: [
      ["map", "nest", ["burns"]],
      ["nest", "nest", ["burns"]],
      ["bottle", "nest", []],
    ],
    gull: "",
    goal: [
      [2, "lantern", ""],
      [0, "map", "shore"],
      [1, "nest", ""],
    ],
    packed: [
      [2, "lantern"],
      [0, "lens"],
    ],
  },
  {
    text: "Raise all three: give the gull one lens as a coin and the crab as a fish, and bring the other lens home as a coin.",
    par: 3,
    pieces: [
      ["lens", "bay-floor", ["heavy", "shiny"]],
      ["crab", "bay-floor", ["heavy"]],
      ["lens", "bay-floor", ["heavy", "shiny"]],
    ],
    gull: "hungry",
    goal: [
      [0, "coin", "ledge"],
      [1, "fish", "ledge"],
      [2, "coin", "shore"],
    ],
  },
  {
    text: "Feed the gull the bottle as a fish, bring the coin home, sink the map as a lens, and keep the nest.",
    par: 3,
    pieces: [
      ["bottle", "nest", []],
      ["coin", "nest", ["shiny"]],
      ["map", "nest", ["burns"]],
      ["nest", "nest", ["burns"]],
    ],
    gull: "hungry",
    goal: [
      [0, "fish", "ledge"],
      [1, "coin", "shore"],
      [2, "lens", "floor"],
      [3, "nest", ""],
    ],
  },
];

// One row of the Crates table.
export interface Opened {
  readonly crate: number;
  readonly line: number;
  // The ledger's change count once its pieces landed, plus the laws' rewrites since; null while it's shut.
  readonly since: number | null;
  readonly pieces: readonly number[];
  // The changes it took, once kept.
  readonly lines: number | null;
  readonly fair: boolean;
  // world.json as it was when the crate opened.
  readonly world: string;
  // Whether Wren's helper repacked it. Pack sets it, and History's Undo leaves it, since the pack rows stay.
  readonly helped: boolean;
}

export type CrateCall =
  | { readonly op: "tide"; readonly crate: number }
  | { readonly op: "unpack"; readonly crate: number; readonly line: number; readonly world: string }
  | { readonly op: "keep"; readonly crate: number }
  | { readonly op: "forfeit"; readonly crate: number }
  | { readonly op: "stow"; readonly crate: number }
  | {
      readonly op: "pack";
      readonly crate: number;
      readonly id: number;
      readonly expectedVersion: number;
      readonly word: string;
    };

export interface Crates {
  readonly kept: readonly Opened[];
  // The crate that's in, shut or open, and what it asks.
  readonly out: Opened | null;
  readonly crate: Crate | null;
  readonly open: boolean;
  // The shut crate is in the visitor's hands.
  readonly carried: boolean;
  // What keeps a crate on land shut, in the keeper's words.
  readonly blocked: string | null;
  readonly next: CrateCall | null;
}

// A short fingerprint of world.json, so an edit while a crate is open shows.
export function digest(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++)
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

// The changes an open crate has taken: the ledger's versions less Since. Read both from the same ledger, not from a
// scene mid-chain, and a law's rewrite never shows as one.
export function changesSince(things: readonly Thing[], out: Opened | null): number {
  if (out?.since == null) return 0;
  return Math.max(things.reduce((sum, thing) => sum + thing.version, 0) - out.since, 0);
}

// A piece world.json no longer reads the way the crate was packed, if any.
function repacked(island: Island, crate: Crate): string | null {
  for (const [word, , flags] of crate.pieces) {
    const kind = kindOf(island.world, word);
    const now = FLAGS.filter((flag) => flag !== "glows" && kind.flags[flag]);
    if (now.join() !== FLAGS.filter((flag) => flags.includes(flag)).join()) return word;
  }
  return null;
}

export const DRAUGHT_LANDS =
  "This crate has embers for the hearth, and the open gate creates a draft! Take the key off the gate first.";
export function blocked(island: Island, crate: Crate, box?: Thing): string | null {
  if (box && kindOf(island.world, box.word).name !== CRATE)
    return "That's not a crate anymore! Change it back to crate to open it.";
  const word = repacked(island, crate);
  if (word)
    return `This crate needs ${word}'s original rules. Change ${word} back in world.json to open it.`;
  if (crate.pieces.some(([, where]) => where === "nest") && island.at("nest").length)
    return "This crate unpacks into the nest, so clear out whatever's in there first.";
  const fed = island.at("ledge").some((thing) => kindOf(island.world, thing.word).flags.tasty);
  if (crate.gull === "fed" && !fed)
    return "The gull's hungry and will snatch what's inside! Toss it some food first.";
  if (crate.gull === "hungry" && fed)
    return "The gull's already full, so it won't take what's in here. Change its food on Gull Rock to something else first.";
  const lit = island.at("ledge").some((thing) => kindOf(island.world, thing.word).flags.hot);
  if (crate.lit && !lit)
    return "This crate needs Gull Rock's fire lit. Light a fire up there first!";
  // Each crate lands settled: nothing where it unpacks may act on what it brings.
  const landed = crate.pieces.map(([word, where], index) => ({
    line: 100_000 + index,
    word,
    where,
    version: 1,
  }));
  const write = nextReaction([...island.things, ...landed], island.world, ON_LAND);
  if (write) {
    const where = landed.find((thing) => thing.line === write.line)?.where;
    const spot = where ?? island.line(write.line)?.where ?? "there";
    if (write.law === "draught") return DRAUGHT_LANDS;
    return `This crate unpacks at the ${spot}, and something there would react with it. Clear that spot first.`;
  }
  return null;
}

export function crates(
  island: Island,
  log: readonly Opened[],
  bottlesRead: boolean,
  world: string,
  // A phone's copy, which world.json is never changed from, and which may be behind the computer's.
  away: string | null = null,
): Crates {
  const rows = [...log].sort((a, b) => a.crate - b.crate);
  const kept = rows.filter((row) => row.lines !== null);
  const out = rows.find((row) => row.lines === null) ?? null;
  const crate = out ? (CRATES[out.crate - 1] ?? null) : null;
  const open = !!out && out.since !== null;
  let stop: string | null = null;
  let next: CrateCall | null = null;
  // The last kept crate's box waits off the map until its keep's beat has played. A deleted box doesn't wait.
  const done = kept.at(-1);
  if (out && crate && open) {
    // A phone's copy with other laws than the crate opened under leaves it for a copy that has them.
    if (away !== null && out.world !== world) stop = away;
    // world.json changed since it opened, or it was opened past a piece world.json reads another way.
    else if (out.fair && (out.world !== world || repacked(island, crate)))
      next = { op: "forfeit", crate: out.crate };
    else if (
      holds(
        island,
        crate,
        out.pieces.map((line) => island.line(line)),
      )
    )
      next = { op: "keep", crate: out.crate };
    // Wren's helper repacks a piece still as it landed, until the person writes a piece some other way. Its lens breaks
    // the nest, so a piece the person takes back has left it, and the helper leaves it be.
    else if (
      crate.packed?.length &&
      crate.pieces.every(([landed], piece) => {
        const word = kindOf(island.world, island.line(out.pieces[piece]!)?.word ?? landed).name;
        return word === landed || crate.packed!.some(([at, to]) => at === piece && to === word);
      })
    )
      for (const [piece, word] of crate.packed) {
        const thing = island.line(out.pieces[piece]!);
        const [was, where] = crate.pieces[piece]!;
        if (thing?.where !== where || kindOf(island.world, thing.word).name !== was) continue;
        next = {
          op: "pack",
          crate: out.crate,
          id: thing.line,
          expectedVersion: thing.version,
          word,
        };
        break;
      }
  } else if (out && crate) {
    const box = island.line(out.line);
    // An unpack's things can read back before its row. A nest holding just the crate's own pieces has unpacked: an
    // unpack needs the nest empty, so only the unpack fills it that way.
    const words = (pieces: readonly { readonly word: string }[]) =>
      pieces
        .map((piece) => piece.word)
        .sort()
        .join();
    const own = crate.pieces.filter(([, where]) => where === "nest").map(([word]) => ({ word }));
    const unpacked = own.length > 0 && words(island.at("nest")) === words(own);
    if (box && !unpacked && (LAND as readonly string[]).includes(box.where)) {
      stop = blocked(island, crate, box);
      if (!stop) next = { op: "unpack", crate: out.crate, line: out.line, world };
    }
  } else if (!out && done && island.line(done.line)?.where === "stowing")
    next = { op: "stow", crate: done.crate };
  else if (bottlesRead && rows.length < CRATES.length)
    next = { op: "tide", crate: rows.length + 1 };
  const carried = !!out && !open && island.line(out.line)?.where === "pack";
  return { kept, out, crate, open, carried, blocked: stop, next };
}

// What the work summary last said: nothing yet, off (and how many looks in a row), or on, with what's waiting.
export type Heard =
  | null
  | { readonly on: false; readonly looks: number }
  | { readonly on: true; readonly arrivals: readonly WorkArrival[] };

// Chapter one comes back to back. From crate 7, the next crate comes in only for an arrival, the oldest first: work
// decides when, never which. One off answer may be a tab in the middle of loading, so the switch waits for a second.
export type WorkTide =
  | { readonly do: "tide" }
  | { readonly do: "bring"; readonly crate: number; readonly arrival: WorkArrival }
  | { readonly do: "look" | "wait" | "switch"; readonly crate: number }
  | { readonly do: "in" | "done" };

// The island reads the work summary from morning, where its switch is offered, or chapter one's end, until every crate
// is brought.
export const looksForWork = (beat: number, brought: number) =>
  (beat >= 8 || brought >= CHAPTER) && brought < CRATES.length;

export function workTide(brought: number, crateIn: boolean, heard: Heard): WorkTide {
  if (brought < CHAPTER) return { do: "tide" };
  if (brought >= CRATES.length) return { do: "done" };
  if (crateIn) return { do: "in" };
  const crate = brought + 1;
  if (!heard || (!heard.on && heard.looks < 2)) return { do: "look", crate };
  if (!heard.on) return { do: "switch", crate };
  const arrival = heard.arrivals[0];
  return arrival ? { do: "bring", crate, arrival } : { do: "wait", crate };
}
