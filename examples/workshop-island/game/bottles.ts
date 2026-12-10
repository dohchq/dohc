import type { Island } from "./progress.ts";
import type { Thing } from "./types.ts";
import { FLOORS, kindOf } from "./world.ts";

// After morning, bottles. A bottle is a line the player writes. The island opens it, and empties it once its message
// comes true. The ledger's Bottles table keeps a row for each bottle opened, so which line is open, which bottles are
// read, and what each took outlast a reload or a rewrite.
//   - The open bottle is the row with no Lines yet, whatever its line reads now.
//   - Its message is the next one unread: one per read row.
//   - Changes are the lines written or rewritten since the bottle opened: the ledger's versions, less Since. Moves
//     are free, and so are the laws' own rewrites (operations.js adds each to Since). Par is a target, not a limit.
//   - An answer has to be brought: what already sat on Gull Rock or a sea floor when the bottle opened doesn't count
//     until it moves. The row keeps those lines as Stood, and the move operation takes each one off as it goes.

export const SEALED = "bottle";
export const EMPTY = "empty bottle";

// One row of the Bottles table. Lines is null until the bottle is read.
export interface Logged {
  readonly bottle: number;
  readonly line: number;
  // The ledger's change count when the bottle opened, plus the laws' rewrites since.
  readonly since: number;
  readonly stood: readonly number[];
  // The changes it took, once read.
  readonly lines: number | null;
}

export interface Message {
  readonly text: string;
  readonly par: number;
  // The answer is on Gull Rock, where the view goes when the bottle empties.
  readonly rock: boolean;
  // Brought is false for a line that was already in place when the bottle opened and hasn't moved since.
  readonly holds: (island: Island, open: Thing, brought: (thing: Thing) => boolean) => boolean;
}

// Where an answer is brought to. Keep in step with ANSWERED in operations.js.
export const ANSWERED: readonly string[] = ["ledge", "nest", ...FLOORS];

const onRock = (island: Island, test: (thing: Thing) => boolean) =>
  [...island.at("ledge"), ...island.at("nest")].some(test);
const named = (island: Island, name: string) => (thing: Thing) =>
  kindOf(island.world, thing.word).name === name;
const fed = (island: Island) => island.at("ledge").some((thing) => island.is(thing, "tasty"));

export const MESSAGES: readonly Message[] = [
  {
    text: "Bring a light to Gull Rock.",
    rock: true,
    par: 2,
    holds: (island, _open, brought) =>
      onRock(island, (t) => brought(t) && (island.is(t, "glows") || island.is(t, "hot"))),
  },
  {
    text: "Sink something shiny without the gull grabbing it.",
    rock: false,
    par: 1,
    holds: (island, _open, brought) =>
      FLOORS.some((floor) => island.at(floor).some((t) => brought(t) && island.is(t, "shiny"))),
  },
  {
    text: "Bring a bell to Gull Rock.",
    rock: true,
    par: 1,
    holds: (island, _open, brought) =>
      onRock(island, (t) => brought(t) && named(island, "bell")(t)),
  },
  {
    text: "Bring fire to Gull Rock, and keep the gull fed.",
    rock: true,
    par: 3,
    holds: (island, _open, brought) =>
      onRock(island, (t) => brought(t) && island.is(t, "hot")) && fed(island),
  },
  {
    text: "Send this bottle back to Gull Rock.",
    rock: true,
    par: 2,
    holds: (island, open) =>
      onRock(island, (t) => t.line === open.line && named(island, SEALED)(t)),
  },
];

// What the island asks the ledger for next.
export type BottleCall =
  | { readonly op: "open"; readonly line: number }
  | {
      readonly op: "empty";
      readonly bottle: number;
      readonly line: number;
      readonly version: number;
    };

export interface Bottles {
  // Bottles begin at morning, and keep going once one is open, whatever the sky says after.
  readonly active: boolean;
  readonly read: number;
  readonly open: Thing | null;
  readonly message: Message | null;
  // Changes made since the open bottle opened.
  readonly changes: number;
  // What each read bottle took, in order.
  readonly took: readonly number[];
  // The message would hold if what was already there counted.
  readonly stale: boolean;
  // Open the lowest sealed bottle, or empty the open one once its message holds on a settled island.
  readonly next: BottleCall | null;
}

export function bottles(island: Island, log: readonly Logged[]): Bottles {
  const rows = [...log].sort((a, b) => a.bottle - b.bottle);
  const took = rows.flatMap((row) => (row.lines === null ? [] : [row.lines]));
  const unread = rows.find((row) => row.lines === null);
  const active = rows.length > 0 || island.light === "morning";
  const message = active ? (MESSAGES[took.length] ?? null) : null;
  const open = (message && unread && island.line(unread.line)) || null;
  const versions = island.things.reduce((sum, thing) => sum + thing.version, 0);
  const changes = unread ? Math.max(versions - unread.since, 0) : 0;
  const stood = new Set(unread?.stood);
  const holds = !!(open && message?.holds(island, open, (thing) => !stood.has(thing.line)));
  const stale = !!(open && message && !holds && message.holds(island, open, () => true));
  let next: BottleCall | null = null;
  if (open && unread && holds)
    next = { op: "empty", bottle: unread.bottle, line: open.line, version: open.version };
  else if (message && !unread) {
    const opened = new Set(rows.map((row) => row.line));
    const sealed = [...island.things]
      .sort((a, b) => a.line - b.line)
      .find((thing) => !opened.has(thing.line) && named(island, SEALED)(thing));
    if (sealed) next = { op: "open", line: sealed.line };
  }
  return { active, read: took.length, open, message, changes, took, stale, next };
}
