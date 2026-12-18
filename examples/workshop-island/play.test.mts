// Minimal stand-in for Workshop Island's core gameplay smoke tests.
// The name ends in .test.mts so Create and play leaves this file out of the island it copies.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { ANSWERED, EMPTY, bottles, type Logged } from "./game/bottles.ts";
import { settle } from "./game/laws.ts";
import { Island } from "./game/progress.ts";
import { applyWrite, ON_LAND, type PlayerState, type Thing, type Write } from "./game/types.ts";
import { parseWorld, type World } from "./game/world.ts";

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

  write(word: string): this {
    const line = Math.max(...this.things.map((thing) => thing.line)) + 1;
    const shore = { south: "beach", yard: "north-shore", islet: "islet-shore" }[this.island.region];
    this.things = [...this.things, { line, word, where: shore, version: 1 }];
    return this.settled();
  }

  move(line: number, to: string, player: PlayerState = ON_LAND): this {
    const thing = this.things.find((candidate) => candidate.line === line)!;
    return this.commit(
      { kind: "move", line, version: thing.version, from: thing.where, to, law: "visitor" },
      player,
    );
  }

  rewrite(line: number, word: string, player: PlayerState = ON_LAND): this {
    const thing = this.things.find((candidate) => candidate.line === line)!;
    return this.commit(
      { kind: "rewrite", line, version: thing.version, word, law: "visitor" },
      player,
    );
  }
}
