import type { Island } from "./progress.ts";
import type { Thing } from "./types.ts";
import { FLAGS, LAND, SHORES, kindOf, type Flag } from "./world.ts";

// After the bottles, crates: one puzzle each, made by hand. A crate washes up on the visitor's shore. Carried up onto
// land, it opens: its pieces land where it says, and its count starts. Once its goal holds on a settled island, the
// island keeps it. The Crates table keeps a row for each crate that's come in.
//   - Changes count the way a bottle's do, from the moment it opens: the ledger's versions, less Since. Its own
//     pieces are written before Since is taken, so they aren't the person's. Moves are free, and so are the laws'
//     own rewrites, which operations.js checks and adds to Since.
//   - The best mark is par or under, and only for a fair crate: a move made from the table, or a world.json edit,
//     while it's open forfeits it.

export const CRATE = "crate";

export interface Crate {
  // The goal, as the lid says it.
  readonly text: string;
  readonly par: number;
  // What it brings, in line order, and the flags each piece must have for the crate to work as made. Keep in step
  // with PIECES in operations.js; the example's test checks both.
  readonly pieces: readonly (readonly [word: string, where: string, flags: readonly Flag[]])[];
  // The gull has to be fed, or it takes what the crate needs.
  readonly fed: boolean;
  readonly holds: (island: Island, pieces: readonly (Thing | undefined)[]) => boolean;
}

const ashore = (island: Island, thing: Thing | undefined, name: string) =>
  !!thing &&
  kindOf(island.world, thing.word).name === name &&
  (SHORES as readonly string[]).includes(thing.where);
const ash = (island: Island, thing: Thing | undefined) =>
  !!thing && kindOf(island.world, thing.word).name === "ash";

export const CRATES: readonly Crate[] = [
  {
    text: "Get the map out of the nest.",
    par: 1,
    pieces: [
      ["nest", "nest", ["burns"]],
      ["map", "nest", ["burns"]],
    ],
    fed: false,
    holds: (island, [, map]) => ashore(island, map, "map"),
  },
  {
    text: "Bring the coin home from the ledge.",
    par: 2,
    pieces: [["coin", "ledge", ["shiny"]]],
    fed: true,
    holds: (island, [coin]) => ashore(island, coin, "coin"),
  },
  {
    text: "Burn both maps. Bring the coin home.",
    par: 1,
    pieces: [
      ["map", "nest", ["burns"]],
      ["map", "nest", ["burns"]],
      ["coin", "nest", ["shiny"]],
      ["nest", "nest", ["burns"]],
    ],
    fed: true,
    holds: (island, [first, second, coin]) =>
      ash(island, first) && ash(island, second) && ashore(island, coin, "coin"),
  },
  {
    text: "Bring the fish home. Not to the gull.",
    par: 2,
    pieces: [
      ["nest", "nest", ["burns"]],
      ["fish", "nest", ["tasty"]],
    ],
    fed: false,
    holds: (island, [, fish]) => ashore(island, fish, "fish"),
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
}

export type CrateCall =
  | { readonly op: "tide"; readonly crate: number }
  | { readonly op: "unpack"; readonly crate: number; readonly line: number; readonly world: string }
  | { readonly op: "keep"; readonly crate: number }
  | { readonly op: "forfeit"; readonly crate: number };

export interface Crates {
  readonly kept: readonly Opened[];
  // The crate that's in, shut or open, and what it asks.
  readonly out: Opened | null;
  readonly crate: Crate | null;
  readonly open: boolean;
  readonly changes: number;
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

export function blocked(island: Island, crate: Crate): string | null {
  for (const [word, , flags] of crate.pieces) {
    const kind = kindOf(island.world, word);
    const now = FLAGS.filter((flag) => flag !== "glows" && kind.flags[flag]);
    if (now.join() !== FLAGS.filter((flag) => flags.includes(flag)).join())
      return `This crate packed a ${word} the old way. world.json says otherwise now. Put it back, and it opens.`;
  }
  if (crate.pieces.some(([, where]) => where === "nest") && island.at("nest").length)
    return "The crate wants the nest. Something's in it.";
  if (crate.fed && !island.at("ledge").some((thing) => island.is(thing, "tasty")))
    return "The gull's hungry. It'd take what's in here. Feed it first.";
  return null;
}

export function crates(
  island: Island,
  log: readonly Opened[],
  bottlesRead: boolean,
  world: string,
): Crates {
  const rows = [...log].sort((a, b) => a.crate - b.crate);
  const kept = rows.filter((row) => row.lines !== null);
  const out = rows.find((row) => row.lines === null) ?? null;
  const crate = out ? (CRATES[out.crate - 1] ?? null) : null;
  const open = !!out && out.since !== null;
  const versions = island.things.reduce((sum, thing) => sum + thing.version, 0);
  const changes = open ? Math.max(versions - out.since!, 0) : 0;
  let stop: string | null = null;
  let next: CrateCall | null = null;
  if (out && crate && open) {
    if (out.fair && out.world !== world) next = { op: "forfeit", crate: out.crate };
    else if (
      crate.holds(
        island,
        out.pieces.map((line) => island.line(line)),
      )
    )
      next = { op: "keep", crate: out.crate };
  } else if (out && crate) {
    const box = island.line(out.line);
    if (box && (LAND as readonly string[]).includes(box.where)) {
      stop = blocked(island, crate);
      if (!stop) next = { op: "unpack", crate: out.crate, line: out.line, world };
    }
  } else if (bottlesRead && rows.length < CRATES.length)
    next = { op: "tide", crate: rows.length + 1 };
  return { kept, out, crate, open, changes, blocked: stop, next };
}
