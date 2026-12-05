import type { Island } from "./progress.ts";
import type { Thing, Write } from "./types.ts";
import { FLOORS, kindOf } from "./world.ts";

// After morning, bottles. A bottle is a line the player writes, and the sea fills it. Nothing here is stored: the open
// bottle, its message, and every count come from the rows, so a reload lands in the same place.
//   - The open bottle is the lowest line that reads as a bottle.
//   - Its message is the next one unread: one per empty bottle in the ledger.
//   - When the message holds on a settled island, the sea's law rewrites the bottle to "empty bottle".
//   - Lines are the lines written after the bottle. Rewrites are free. Par is a target, not a limit.

export const SEALED = "bottle";
export const EMPTY = "empty bottle";

export interface Message {
  readonly text: string;
  readonly par: number;
  readonly holds: (island: Island) => boolean;
}

const onRock = (island: Island, test: (thing: Thing) => boolean) =>
  [...island.at("ledge"), ...island.at("nest")].some(test);
const named = (island: Island, name: string) => (thing: Thing) =>
  kindOf(island.world, thing.word).name === name;
const fed = (island: Island) => island.at("ledge").some((thing) => island.is(thing, "tasty"));

export const MESSAGES: readonly Message[] = [
  {
    text: "Put a light on Gull Rock.",
    par: 1,
    holds: (island) => onRock(island, (t) => island.is(t, "glows") || island.is(t, "hot")),
  },
  {
    text: "Hide something shiny under the water. The gull mustn't get it.",
    par: 1,
    holds: (island) =>
      FLOORS.some((floor) => island.at(floor).some((thing) => island.is(thing, "shiny"))),
  },
  {
    text: "Ring a bell on Gull Rock.",
    par: 1,
    holds: (island) => onRock(island, named(island, "bell")),
  },
  {
    text: "Light a fire on Gull Rock. Keep the gull fed.",
    par: 2,
    holds: (island) => onRock(island, (t) => island.is(t, "hot")) && fed(island),
  },
  {
    text: "Send this bottle back to Gull Rock.",
    par: 0,
    holds: (island) => onRock(island, named(island, SEALED)),
  },
];

export interface Bottles {
  // Bottles begin at morning, and keep going once one is read, whatever the sky says after.
  readonly active: boolean;
  readonly read: number;
  readonly open: Thing | null;
  readonly message: Message | null;
  // Lines written since the open bottle.
  readonly lines: number;
  // For each read bottle, the lines written between it and the next bottle.
  readonly took: readonly number[];
}

// `kept` is a line the player saw as the open bottle and has since rewritten: the last message asks for exactly that.
export function bottles(island: Island, kept: number | null = null): Bottles {
  const lines = [...island.things].sort((a, b) => a.line - b.line);
  const sealed = named(island, SEALED);
  const empty = lines.filter(named(island, EMPTY));
  const read = Math.min(empty.length, MESSAGES.length);
  const active = read > 0 || island.light === "morning";
  const message = active ? (MESSAGES[read] ?? null) : null;
  const open = message
    ? (lines.find(sealed) ?? lines.find((thing) => thing.line === kept) ?? null)
    : null;
  const after = (line: number) => lines.filter((thing) => thing.line > line);
  const took = empty.slice(0, read).map((bottle) => {
    const later = after(bottle.line);
    const next = later.findIndex((thing) => sealed(thing) || named(island, EMPTY)(thing));
    return next === -1 ? later.length : next;
  });
  return { active, read, open, message, lines: open ? after(open.line).length : 0, took };
}

// The sea's law, after all the others: a bottle whose message came true is emptied.
export function seaReaction(island: Island): Write | null {
  const { open, message } = bottles(island);
  if (!open || !message?.holds(island)) return null;
  return { kind: "rewrite", line: open.line, version: open.version, word: EMPTY, law: "sea" };
}
