// The island in play, for the island's tests: a stand-in for the app, the way to where each crate starts, and the
// par search. The name ends in .test.mts so Play Workshop Island leaves this file out of the island it copies.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANSWERED, EMPTY, bottles, type Logged } from "./game/bottles.ts";
import { AREAS, CRATES, alike, blocked, holds, matches, type Crate } from "./game/crates.ts";
import { settle } from "./game/laws.ts";
import { Island } from "./game/progress.ts";
import { applyWrite, ON_LAND, type PlayerState, type Thing, type Write } from "./game/types.ts";
import { FLAGS, LINES, canBurnAt, kindOf, parseWorld, type World } from "./game/world.ts";

export const here = import.meta.dirname;
export const world = parseWorld(readFileSync(join(here, "world.json"), "utf8"));

export function seeds(): Thing[] {
  const sql = readFileSync(join(here, "schema.sql"), "utf8");
  return [...sql.matchAll(/\((\d+), '([^']+)', '([^']+)'\)/g)].map(([, line, word, where]) => ({
    line: Number(line),
    word: word!,
    where: where!,
    version: 1,
  }));
}

const SINKS_TO: Readonly<Record<string, string>> = {
  beach: "bay-floor",
  "north-shore": "strait-floor-1",
  "islet-shore": "strait-floor-3",
};

// A small stand-in for the app: every write commits, then the island settles from the new snapshot, and the app
// opens or empties a bottle the way operations.js would, and moves take lines off the open bottle's Stood.
export class Play {
  things: Thing[];
  log: Logged[];
  lines: Write[] = [];
  readonly beats: number[] = [];

  readonly rules: World;

  constructor(things: Thing[] = seeds(), rules: World = world, log: Logged[] = []) {
    this.things = things;
    this.rules = rules;
    this.log = log;
  }

  get island(): Island {
    return new Island(this.things, this.rules);
  }

  thing(line: number): Thing {
    const thing = this.things.find((candidate) => candidate.line === line);
    if (!thing) throw new Error(`no line ${line}`);
    return thing;
  }

  commit(write: Write, player: PlayerState = ON_LAND): this {
    this.things = applyWrite(this.things, write);
    this.lines.push(write);
    this.brought([write]);
    return this.settled(player);
  }

  brought(writes: readonly Write[]): void {
    const moved = new Set(writes.flatMap((write) => (write.kind === "move" ? [write.line] : [])));
    this.log = this.log.map((row) =>
      row.lines === null ? { ...row, stood: row.stood.filter((line) => !moved.has(line)) } : row,
    );
  }

  settled(player: PlayerState = ON_LAND): this {
    const result = settle(this.things, this.rules, player);
    expect(result.settled).toBe(true);
    this.lines.push(...result.writes);
    this.brought(result.writes);
    // A law's rewrite isn't the person's change: operations.js adds it to the open bottle's Since.
    const laws = result.writes.filter((write) => write.kind === "rewrite").length;
    this.log = this.log.map((row) =>
      row.lines === null ? { ...row, since: row.since + laws } : row,
    );
    this.things = result.things;
    this.beats.push(this.island.current);
    const call = bottles(this.island, this.log).next;
    const versions = () => this.things.reduce((sum, thing) => sum + thing.version, 0);
    if (call?.op === "open") {
      const since = versions();
      const bottle = this.log.length + 1;
      const stood = this.things
        .filter((thing) => ANSWERED.includes(thing.where))
        .map((thing) => thing.line)
        .sort((a, b) => a - b);
      this.log = [...this.log, { bottle, line: call.line, since, stood, lines: null }];
      return this.settled(player);
    }
    if (call?.op === "empty") {
      const read = {
        kind: "rewrite",
        line: call.line,
        version: call.version,
        word: EMPTY,
      } as const;
      const since = this.log.find((row) => row.bottle === call.bottle)!.since;
      const lines = versions() - since;
      this.things = applyWrite(this.things, { ...read, law: "visitor" });
      // It sinks off its shore, as operations.js has it.
      this.things = this.things.map((thing) =>
        thing.line === call.line
          ? { ...thing, where: SINKS_TO[thing.where] ?? thing.where }
          : thing,
      );
      this.log = this.log.map((row) => (row.bottle === call.bottle ? { ...row, lines } : row));
      return this.settled(player);
    }
    return this;
  }

  get shelf() {
    return bottles(this.island, this.log);
  }

  write(word: string): this {
    const line = Math.max(...this.things.map((thing) => thing.line)) + 1;
    const shore = { south: "beach", yard: "north-shore", islet: "islet-shore" }[this.island.region];
    this.things = [...this.things, { line, word, where: shore, version: 1 }];
    return this.settled();
  }

  rewrite(line: number, word: string, player?: PlayerState): this {
    const thing = this.thing(line);
    return this.commit(
      { kind: "rewrite", line, version: thing.version, word, law: "visitor" },
      player,
    );
  }

  move(line: number, to: string, player?: PlayerState): this {
    const thing = this.thing(line);
    return this.commit(
      { kind: "move", line, version: thing.version, from: thing.where, to, law: "visitor" },
      player,
    );
  }
}

// Beat 5's two ways across the strait: stones that float, or a raft. world.json's own example is the raft.
export const FLOATING = { stone: { heavy: true, floats: true, art: "stone" } };
const RAFT = { raft: { floats: true, carries: true, art: "boat" } };

// The main route, quickly, to morning on the islet, across floating stones or by raft.
export function morning(raft = false): Play {
  const floating = withFlags(raft ? RAFT : FLOATING);
  const play = new Play();
  play.write("torch");
  const torch = play.things.at(-1)!.line;
  play.move(torch, "pack").move(torch, "lamp");
  play.rewrite(LINES.tree, "stone").move(LINES.tree, "pack").move(LINES.tree, "stream");
  play.move(LINES.visitor, "yard").rewrite(LINES.key, "stone").rewrite(LINES.key, "plank");
  play.rewrite(LINES.key, "key").move(LINES.key, "pack").move(LINES.key, "gate");
  play.rewrite(LINES.compass, "compass");
  const island = new Play(play.things, floating).settled();
  if (raft) {
    island.write("raft");
    island.move(island.things.at(-1)!.line, "islet-shore");
  }
  island.move(LINES.visitor, "islet");
  island.rewrite(LINES.lens, "plank").rewrite(LINES.lens, "lens");
  island.move(LINES.lens, "pack").move(LINES.lens, "beacon").move(LINES.visitor, "yard");
  island.move(LINES.compass, "pack").move(LINES.compass, "north-shore");
  island.rewrite(LINES.compass, "plank").move(LINES.compass, "pack");
  island.move(LINES.compass, "strait-1").move(LINES.visitor, "islet");
  island.rewrite(LINES.compass, "compass").move(LINES.compass, "pack");
  island.move(LINES.compass, "beacon").rewrite(LINES.sky, "sun");
  expect(island.island.light).toBe("morning");
  return island;
}

export function withFlags(extra: Record<string, Record<string, unknown>>): World {
  const json = JSON.parse(readFileSync(join(here, "world.json"), "utf8")) as {
    words: Record<string, unknown>;
  };
  return parseWorld(JSON.stringify({ ...json, words: { ...json.words, ...extra } }));
}

// The island the bottles leave behind at par, world.json edits and all: where every crate starts.
export function afterBottles(raft = false): Play {
  const play = morning(raft);
  const throwFrom = (on: Play, word: string) => {
    on.write(word);
    const line = on.things.at(-1)!.line;
    on.move(line, "pack").move(line, "strait-3");
    return line;
  };
  play.write("bottle");
  play.rewrite(throwFrom(play, "coin"), "lantern");
  play.write("bottle");
  throwFrom(play, "bell");
  play.write("bottle");
  const light = new Play(
    play.things,
    withFlags({ ...(raft ? RAFT : FLOATING), bell: { shiny: true, art: "bell" } }),
    play.log,
  ).settled();
  light.write("bottle");
  throwFrom(light, "fish");
  light.rewrite(throwFrom(light, "fish"), "fire");
  light.write("bottle");
  const bottle = light.things.at(-1)!.line;
  light.rewrite(bottle, "fish").move(bottle, "pack").move(bottle, "strait-3");
  light.rewrite(bottle, "bottle");
  expect(light.shelf.took).toEqual([2, 1, 0, 3, 2]);
  return light;
}

export const versions = (play: Play) => play.things.reduce((sum, thing) => sum + thing.version, 0);

// Crate `index` comes in the way operations.js brings it: it washes up on the visitor's shore, is carried onto
// land, and its pieces land. Changes then count as the ledger counts them: versions since, less the laws' rewrites.
export function unpack(
  play: Play,
  index: number,
  hungry = false,
  fireOut = false,
  crate: Crate = CRATES[index]!,
) {
  if (fireOut) play.rewrite(rockFire(play), "lantern");
  // A crate that gives the gull something waits for it to be hungry: take the fish off the ledge first. After chapter
  // one the gull is hungry anyway, so a crate that takes either is tried both ways.
  if (crate.gull === "hungry" || hungry) play.rewrite(gullsFish(play), "ash");
  const shore = { south: "beach", yard: "north-shore", islet: "islet-shore" }[play.island.region];
  const box = Math.max(...play.things.map((thing) => thing.line)) + 1;
  play.things = [...play.things, { line: box, word: "crate", where: shore, version: 1 }];
  // Embers packed for the hearth land with the key off the gate, or the draught would take them.
  if (crate.pieces.some(([word, at]) => at === "hearth" && kindOf(play.rules, word).flags.brief))
    play.move(LINES.key, "north-shore");
  play.settled().move(box, "pack").move(box, "beacon");
  expect(blocked(play.island, crate)).toBeNull();
  const pieces = crate.pieces.map((_, offset) => box + 1 + offset);
  const landed = crate.pieces.map(([word, where], offset) => ({
    line: pieces[offset]!,
    word,
    where,
    version: 1,
  }));
  // Each crate lands settled: nothing moves until the person does something.
  expect(settle([...play.things, ...landed], play.rules, ON_LAND).writes).toEqual([]);
  play.things = [...play.things, ...landed];
  // Wren's helper repacks its pieces before the person's count starts, as Pack in operations.js adds them to Since.
  for (const [piece, word] of crate.packed ?? []) play.rewrite(pieces[piece]!, word);
  const since = versions(play);
  const from = play.lines.length;
  const changes = () =>
    versions(play) -
    since -
    play.lines.slice(from).filter((write) => write.kind === "rewrite" && write.law !== "visitor")
      .length;
  const done = () =>
    holds(
      play.island,
      crate,
      pieces.map((line) => play.island.line(line)),
    );
  return { box, pieces, changes, holds: done };
}

// The par search. Strokes are the person's changes: rewriting a line to any word. Everything else is free and
// unbounded: walking, carrying and throwing, the laws, and fetching anything the island has to wherever it helps.
// Moves made from the table and world.json edits are not in it; they cost the mark.
//
// It over-approximates the island, so "nothing at par - 1" holds whatever else a player has lying around:
//   - The crate's pieces, line 4's key, and whatever is on Gull Rock are exact lines.
//   - Every other line is supply: as many of any word as a player could want, fetched to any spot hands reach,
//     at no cost, and gone the moment it isn't needed. Supply sent up to the ledge is what the water or the gull
//     takes there. A supply thing on the rock, rewritten, may or may not have had a twin.
//   - Hands reach every spot but the rock and the sea floors, from wherever the visitor is.
// Words stand for their flags: one word per set of flags, plus each named word that matters.
const SUPPLY = 1000;
const HANDS = new Set([
  "beach",
  "cove",
  "north-shore",
  "islet-shore",
  "barrel",
  "lamp",
  "bank",
  "gate",
  "shelf",
  "hearth",
  "board",
  "beacon",
  "stream",
  "bay",
  "strait-1",
  "strait-2",
  "strait-3",
]);
const SHORE = new Set(["beach", "cove", "north-shore", "islet-shore"]);
const PLAIN = ["barrel", "lamp", "bank", "board", "beacon"];
const DROPS = ["beach", "gate", "hearth", "shelf", "stream", "bay", "strait-1"];
// The workshop's walls: its spots are in reach only from inside, and the only way in is the open gate. Leaving is
// free, since the latch opens from inside. Line 0, on "in", marks the visitor inside.
const WORKSHOP = new Set(["hearth", "shelf", "board"]);
const INSIDE: Thing = { line: 0, word: "visitor", where: "in", version: 1 };

interface Found {
  readonly strokes: number;
  readonly path: readonly string[];
}

class ParSearch {
  readonly rules: World;
  readonly words: string[];
  private readonly cache = new Map<string, Thing[] | null>();

  // The goal's pieces stay exact wherever they go. Any other line hands can reach is as good as supply.
  readonly goal: ReadonlySet<number>;

  constructor(rules: World, pieces: readonly string[], goal: Iterable<number> = []) {
    this.rules = rules;
    this.goal = new Set(goal);
    const seen = new Map<string, string>();
    const named = new Set([
      "nest",
      "key",
      "tree",
      ...pieces.map((word) => kindOf(rules, word).name),
    ]);
    for (const word of [...pieces, "ash", "sticks", "tree", EMPTY, "zzz", ...rules.words.keys()]) {
      const kind = kindOf(rules, word);
      const flags = FLAGS.filter((flag) => kind.flags[flag] && flag !== "glows").join(",");
      const key = named.has(kind.name) ? `name:${kind.name}` : `${flags}|${kind.rooted}`;
      if (!seen.has(key)) seen.set(key, word);
    }
    this.words = [...seen.values()];
  }

  is(thing: Thing, flag: (typeof FLAGS)[number]) {
    return kindOf(this.rules, thing.word).flags[flag] === true;
  }

  fed(things: readonly Thing[]) {
    return things.some((thing) => thing.where === "ledge" && this.is(thing, "tasty"));
  }

  run(things: Thing[], openWater = false): Thing[] | null {
    const key =
      (openWater ? "o" : "") + things.map((t) => `${t.line}:${t.word}@${t.where}`).join(",");
    let out = this.cache.get(key);
    if (out === undefined) {
      const result = settle(things, this.rules, { onOpenWater: openWater });
      out = result.settled ? this.tidy(result.things) : null;
      if (this.cache.size > 500_000) this.cache.clear();
      this.cache.set(key, out);
    }
    return out;
  }

  // Supply that can't matter is dropped, and supply alike in one place counts once. One of ours alone on a plain spot
  // or any shore is as good as on the beach: hands bring it back for free.
  tidy(all: Thing[]): Thing[] {
    const things = this.goal.size
      ? all.filter(
          (t) =>
            t.line >= SUPPLY ||
            t.line === LINES.key ||
            this.goal.has(t.line) ||
            !HANDS.has(t.where),
        )
      : all;
    const own = new Set(things.filter((t) => t.line < SUPPLY).map((t) => t.where));
    const fedByOwn = things.some(
      (t) => t.line < SUPPLY && t.where === "ledge" && this.is(t, "tasty"),
    );
    const seen = new Set<string>();
    const kept = things.filter((t) => {
      if (t.line < SUPPLY) return true;
      if (HANDS.has(t.where) && !own.has(t.where)) return false;
      if (HANDS.has(t.where) && !this.is(t, "hot") && !this.is(t, "burns")) return false;
      if (!HANDS.has(t.where) && !this.is(t, "tasty") && !this.is(t, "hot") && !this.is(t, "burns"))
        return false;
      if (t.where === "ledge" && this.is(t, "tasty") && !this.is(t, "burns") && fedByOwn)
        return false;
      const key = `${this.is(t, "tasty") ? "tasty" : kindOf(this.rules, t.word).name}@${t.where}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const count = new Map<string, number>();
    for (const t of kept) count.set(t.where, (count.get(t.where) ?? 0) + 1);
    return kept.map((t) =>
      t.line < SUPPLY &&
      t.line !== LINES.key &&
      t.where !== "beach" &&
      (SHORE.has(t.where) || (PLAIN.includes(t.where) && count.get(t.where) === 1))
        ? { ...t, where: "beach" }
        : t,
    );
  }

  free(things: Thing[]): { step: string; things: Thing[] }[] {
    const out: { step: string; things: Thing[] }[] = [];
    const push = (step: string, next: Thing[] | null) => next && out.push({ step, things: next });
    const held = things.find((t) => t.where === "pack");
    const supply = Math.max(SUPPLY - 1, ...things.map((t) => t.line)) + 1;
    const set = (line: number, where: string) =>
      things.map((t) => (t.line === line ? { ...t, where } : t));
    const inside = things.some((t) => t.line === INSIDE.line);
    const open = things.some(
      (t) =>
        t.line === LINES.key && t.where === "gate" && kindOf(this.rules, t.word).name === "key",
    );
    // Where hands go, the visitor goes: into the workshop only through an open gate, out of it at will.
    const reach = (where: string, next: Thing[]): Thing[] | null => {
      const out = next.filter((t) => t.line !== INSIDE.line);
      if (!WORKSHOP.has(where)) return out;
      return inside || open ? [...out, INSIDE] : null;
    };
    const go = (where: string, next: Thing[]) => {
      const there = reach(where, next);
      return there && this.run(there);
    };
    if (held) {
      const empty = PLAIN.find((spot) => !things.some((t) => t.where === spot));
      const plain = PLAIN.filter((spot) => things.some((t) => t.where === spot));
      for (const to of [...DROPS, ...plain, ...(empty ? [empty] : [])])
        push(`put ${held.line}:${held.word} ${to}`, go(to, set(held.line, to)));
      if (this.is(held, "shiny") && !this.fed(things))
        push(`gull takes ${held.line}:${held.word}`, this.run(reach("bay", things)!, true));
    } else
      for (const t of things) {
        if (!HANDS.has(t.where)) continue;
        if (t.line >= SUPPLY) {
          push(`take ${t.word} away`, this.run(things.filter((x) => x.line !== t.line)));
          continue;
        }
        if (kindOf(this.rules, t.word).rooted || t.line === LINES.key) continue;
        push(`pick up ${t.line}:${t.word}`, go(t.where, set(t.line, "pack")));
      }
    // Line 4's key goes on the gate or off it. Anything else a key could do, a fetched thing does.
    const key = things.find((t) => t.line === LINES.key);
    if (key) {
      const to = key.where === "gate" ? "beach" : "gate";
      push(`key to ${to}`, this.run(set(LINES.key, to)));
    }
    // Fire, embers or fuel fetched to where one of ours is, or to the hearth or shelf. On land nothing else acts.
    const spots = new Set(
      things.filter((t) => t.line < SUPPLY && HANDS.has(t.where)).map((t) => t.where),
    );
    // On wet sand and in water, fire, embers and fuel do nothing.
    for (const spot of [...spots, "hearth", "shelf"].filter(canBurnAt))
      for (const word of ["fire", "embers", "plank"])
        push(
          `bring ${word} to ${spot}`,
          go(spot, [...things, { line: supply, word, where: spot, version: 1 }]),
        );
    // Thrown, food goes up to the ledge, and so does anything shiny while the gull is hungry.
    const hungry = !this.fed(things);
    for (const word of this.words) {
      const kind = kindOf(this.rules, word);
      if (kind.name === "key" || kind.name === "nest") continue;
      if ((kind.flags.tasty && !kind.flags.heavy) || (kind.flags.shiny && hungry))
        push(
          `send ${word} up`,
          go("bay", [...things, { line: supply, word, where: "ledge", version: 1 }]),
        );
    }
    return out;
  }

  strokes(things: Thing[]): { step: string; things: Thing[] }[] {
    const out: { step: string; things: Thing[] }[] = [];
    for (const t of things) {
      if (
        (t.line >= SUPPLY && HANDS.has(t.where)) ||
        t.line === LINES.key ||
        t.line === INSIDE.line
      )
        continue;
      const now = kindOf(this.rules, t.word).name;
      for (const word of this.words) {
        if (kindOf(this.rules, word).name === now) continue;
        const next = this.run(
          things.map((x) => (x.line === t.line ? { ...x, word, version: x.version + 1 } : x)),
        );
        if (next)
          out.push({ step: `rewrite ${t.line}:${t.word} at ${t.where} to ${word}`, things: next });
        if (t.line >= SUPPLY) {
          const line = Math.max(...things.map((x) => x.line)) + 1;
          const twin = this.run([...things, { ...t, line, word }]);
          if (twin) out.push({ step: `rewrite a twin ${t.word} to ${word}`, things: twin });
        }
      }
    }
    return out;
  }

  // Fewest strokes to the goal, up to `most`, with every free move between strokes. `need` is a floor on the strokes a
  // state still needs: free moves never lower it, so a state that needs more than are left is not expanded.
  solve(
    start: Thing[],
    goal: (things: Thing[]) => boolean,
    most: number,
    need: (things: Thing[]) => number = () => 0,
  ): Found | null {
    const first = this.run(start)!;
    let level: Found[] = [{ strokes: 0, path: [] }];
    let states: Thing[][] = [first];
    const seen = new Set([keyOf(first)]);
    for (let strokes = 0; strokes <= most; strokes++) {
      const queue = level.map((found, index) => ({ found, things: states[index]! }));
      for (let index = 0; index < queue.length; index++) {
        const { found, things } = queue[index]!;
        if (need(things) > most - strokes) continue;
        if (goal(things)) return found;
        for (const { step, things: next } of this.free(things)) {
          const key = keyOf(next);
          if (seen.has(key)) continue;
          seen.add(key);
          queue.push({ found: { strokes, path: [...found.path, step] }, things: next });
        }
        expect(seen.size).toBeLessThan(3_000_000);
      }
      if (strokes === most) break;
      level = [];
      states = [];
      for (const { found, things } of queue)
        for (const { step, things: next } of this.strokes(things)) {
          const key = keyOf(next);
          if (seen.has(key)) continue;
          seen.add(key);
          const made = { strokes: strokes + 1, path: [...found.path, `* ${step}`] };
          if (goal(next)) return made;
          level.push(made);
          states.push(next);
        }
    }
    return null;
  }
}

// Our lines by number; supply by word and place; plain spots named by first use, since they're alike.
function keyOf(things: readonly Thing[]): string {
  const own = things.filter((t) => t.line < SUPPLY).map((t) => `${t.line}:${t.word}@${t.where}`);
  const supply = things
    .filter((t) => t.line >= SUPPLY)
    .map((t) => `${t.word}@${t.where}`)
    .sort();
  const names = new Map<string, string>();
  return [...own, ...supply]
    .join(",")
    .replace(/@(barrel|lamp|bank|board|beacon)\b/g, (_, spot: string) => {
      if (!names.has(spot)) names.set(spot, `@plain${names.size}`);
      return names.get(spot)!;
    });
}

// Laws only ever write ash or sticks. Every other name the goal wants that no piece it could use has yet takes a stroke,
// each on a different piece.
function strokesNeeded(
  rules: World,
  crate: Crate,
  things: readonly Thing[],
  pieces: readonly number[],
) {
  const made = new Set(["ash", "sticks"].map((word) => kindOf(rules, word).name));
  return crate.goal.filter(
    ([index, name]) =>
      !made.has(name) &&
      !crate.pieces.some((_, piece) => {
        const thing = things.find((t) => t.line === pieces[piece]);
        return alike(crate, piece, index) && !!thing && kindOf(rules, thing.word).name === name;
      }),
  ).length;
}

// The par search from where a play has got to: a way to crate `index`'s goal in at most `most` strokes, or null.
export function search(play: Play, index: number, pieces: readonly number[], most: number) {
  const crate = CRATES[index]!;
  const start = play.things.filter(
    (t) =>
      t.line === LINES.key || t.where === "ledge" || t.where === "nest" || pieces.includes(t.line),
  );
  // A loose piece can fill a goal entry, so it stays exact too.
  const exact = [...crate.goal.map(([piece]) => piece), ...(crate.loose ?? [])];
  const found = new ParSearch(
    play.rules,
    [...crate.pieces.map(([word]) => word), ...crate.goal.map(([, name]) => name)],
    exact.map((piece) => pieces[piece]!),
  ).solve(
    start,
    (things) => reached(play.rules, crate, things, pieces),
    most,
    (things) => strokesNeeded(play.rules, crate, things, pieces),
  );
  return found?.path ?? null;
}

// The search's goal: as holds, except a piece of ours tidied to the beach is anywhere hands take it, the islet too.
function reached(rules: World, crate: Crate, things: readonly Thing[], pieces: readonly number[]) {
  return matches(crate, (index, name, area) => {
    const thing = things.find((t) => t.line === pieces[index]);
    const places = AREAS[area];
    return (
      !!thing &&
      kindOf(rules, thing.word).name === name &&
      (!places || places.includes(thing.where) || (thing.where === "beach" && area === "shore"))
    );
  });
}

// The fire on Gull Rock, lit in chapter one.
export function rockFire(play: Play): number {
  return play.island.at("ledge").find((thing) => play.island.is(thing, "hot"))!.line;
}

// The fish on Gull Rock that keeps the gull fed after the bottles.
export function gullsFish(play: Play): number {
  return play.things.find((thing) => thing.where === "ledge" && thing.word === "fish")!.line;
}

// Every island a crate can land on: either way across the strait, for a crate that takes the gull either way, fed
// or hungry, and for one that doesn't wait for Gull Rock's fire, with it lit or out.
export const islands = CRATES.flatMap((crate, index) =>
  [false, true].flatMap((raft) =>
    (crate.gull ? [false] : [false, true]).flatMap((hungry) =>
      (crate.lit ? [false] : [false, true]).map((fireOut) => ({
        index,
        crate,
        raft,
        hungry,
        fireOut,
      })),
    ),
  ),
);

// Crate 18 opened with Gull Rock's fire already out keeps a change under par: the change crate 15's way made, which
// the card marks under par.
export const parOf = (index: number, fireOut: boolean) =>
  CRATES[index]!.par - (index === 17 && fireOut ? 1 : 0);

// Nothing reaches a crate's goal below par. Each island's searches alternate between two parts, one file per part, so
// the four files run on separate workers and no one worker holds a whole island's search.
export function findsNothingUnderPar(raft: boolean, part: 1 | 2) {
  describe("Workshop Island crates", () => {
    it(
      `finds nothing under par ${raft ? "by raft" : "across floating stones"}, part ${part} of 2`,
      { timeout: 1_800_000 },
      () => {
        const mine = islands.filter((island) => island.raft === raft);
        for (const { index, hungry, fireOut } of mine.filter((_, at) => at % 2 === part - 1)) {
          const play = afterBottles(raft);
          const { pieces } = unpack(play, index, hungry, fireOut);
          const path = search(play, index, pieces, parOf(index, fireOut) - 1);
          expect({ crate: index + 1, raft, hungry, fireOut, path }).toEqual({
            crate: index + 1,
            raft,
            hungry,
            fireOut,
            path: null,
          });
        }
      },
    );
  });
}
