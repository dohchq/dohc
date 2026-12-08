import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ANSWERED, EMPTY, MESSAGES, bottles, type Logged } from "./game/bottles.ts";
import {
  AREAS,
  CHAPTER,
  CRATES,
  blocked,
  crates,
  holds,
  matches,
  workTide,
  type Crate,
  type Heard,
  type Opened,
} from "./game/crates.ts";
import { Game } from "./game/game.ts";
import {
  CRATE_LINES,
  WORK_ELSEWHERE,
  WORK_HANDOVER,
  broughtBy,
  enqueue,
  noticeChange,
  stepReaction,
  workWaits,
} from "./game/keeper.ts";
import { nextReaction, settle } from "./game/laws.ts";
import { OPENING, openingScene } from "./game/opening.ts";
import { worldPoint } from "./game/render.ts";
import { islandView } from "../../apps/desktop/src/renderer/islandView.ts";
import { LANDINGS, SPOT_TILES, findPath, regionAt, type Ground, type Tile } from "./game/map.ts";
import { Island } from "./game/progress.ts";
import { Scene } from "./game/scene.ts";
import { applyWrite, ON_LAND, type PlayerState, type Thing, type Write } from "./game/types.ts";
import {
  ALIASES,
  FLAGS,
  LINES,
  SPOTS,
  canBurnAt,
  kindOf,
  parseWorld,
  type Flags,
  type Kind,
  type Spot,
  type World,
} from "./game/world.ts";

const here = import.meta.dirname;
const world = parseWorld(readFileSync(join(here, "world.json"), "utf8"));

function seeds(): Thing[] {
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
class Play {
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

describe("Workshop Island laws", () => {
  it("lists the same spots as operations.js", () => {
    const source = readFileSync(join(here, "operations.js"), "utf8");
    const list = source.match(/const SPOTS = new Set\(\[([^\]]+)\]\)/)![1]!;
    expect([...list.matchAll(/"([^"]+)"/g)].map((match) => match[1])).toEqual([...SPOTS]);
  });

  it("ships a settled night with every word known", () => {
    expect(world.problems).toEqual([]);
    expect(nextReaction(seeds(), world, ON_LAND)).toBeNull();
    const island = new Island(seeds(), world);
    expect(island.current).toBe(1);
    expect(island.light).toBe("night");
    for (const thing of seeds()) expect(kindOf(world, thing.word).known).toBe(true);
  });

  it("keeps the islet out of reach until a law or a word changes", () => {
    for (const kind of world.words.values()) {
      expect(kind.flags.heavy && kind.flags.floats, kind.name).not.toBe(true);
      expect(kind.flags.carries, kind.name).not.toBe(true);
    }
  });

  // Where each shipped word ends up alone at each place, and whether it survives a fire beside it.
  it("pins every shipped word's outcome", () => {
    const places = ["bay", "strait-2", "stream", "ledge", "bay-floor", "pack"] as const;
    const table: Record<string, string> = {};
    for (const name of [...world.words.keys(), "ash", "sticks", "tree"]) {
      const ends = places.map((where) => {
        const [thing] = settle([{ line: 20, word: name, where, version: 1 }], world, {
          onOpenWater: where === "pack",
        }).things;
        return thing!.word === name ? thing!.where : `${thing!.word}@${thing!.where}`;
      });
      const fire = settle(
        [
          { line: 20, word: name, where: "lamp", version: 1 },
          { line: 21, word: "fire", where: "lamp", version: 1 },
        ],
        world,
        ON_LAND,
      ).things[0]!.word;
      table[name] = [...ends, fire].join(" ");
    }
    expect(table).toEqual({
      plank: "beach islet-shore cove ledge beach pack ash",
      stone: "bay-floor strait-floor-2 stream bay-floor bay-floor pack stone",
      shell: "bay-floor strait-floor-2 stream bay-floor bay-floor pack shell",
      key: "ledge ledge cove ledge ledge ledge key",
      nest: "beach islet-shore cove ledge beach pack ash",
      compass: "ledge ledge cove ledge ledge ledge ash",
      map: "beach islet-shore cove ledge beach pack ash",
      embers: "ash@beach ash@islet-shore ash@cove ash@ledge ash@beach ash@pack ash",
      fire: "ash@beach ash@islet-shore ash@cove ledge ash@beach pack fire",
      lantern: "beach islet-shore cove ledge beach pack lantern",
      feather: "beach islet-shore cove beach beach pack ash",
      kite: "beach islet-shore cove beach beach pack ash",
      fish: "ledge ledge cove ledge ledge pack fish",
      bread: "ledge ledge cove ledge ledge pack ash",
      coin: "ledge ledge cove ledge ledge ledge coin",
      bell: "bay-floor strait-floor-2 stream bay-floor bay-floor bay-floor bell",
      anchor: "bay-floor strait-floor-2 stream bay-floor bay-floor pack anchor",
      lens: "bay-floor strait-floor-2 stream bay-floor bay-floor bay-floor lens",
      cat: "beach islet-shore cove ledge beach pack cat",
      crab: "bay-floor strait-floor-2 stream bay-floor bay-floor pack crab",
      bottle: "beach islet-shore cove ledge beach pack bottle",
      moon: "beach islet-shore cove ledge beach pack moon",
      sun: "beach islet-shore cove ledge beach pack sun",
      visitor: "beach islet-shore cove ledge beach pack visitor",
      ash: "beach islet-shore cove ledge beach pack ash",
      sticks: "beach islet-shore cove ledge beach pack ash",
      tree: "beach islet-shore cove ledge beach pack tree",
    });
  });

  it("settles any ledger under any flags, and never rewrites a Word to itself", () => {
    const random = seeded(7);
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
    const names = [
      "alpha",
      "beta",
      "gamma",
      "delta",
      "nest",
      "key",
      "sky",
      "ash",
      "sticks",
      "tree",
    ];
    for (let round = 0; round < 400; round++) {
      const words = new Map<string, Kind>();
      for (const name of names.slice(0, 6)) {
        const flags: Record<string, boolean> = {};
        for (const flag of FLAGS) if (random() < 0.3) flags[flag] = true;
        words.set(name, { name, flags: flags as Flags, art: "parcel", known: true, rooted: false });
      }
      const rules: World = { words, problems: [] };
      const count = 2 + Math.floor(random() * 14);
      let things: Thing[] = Array.from({ length: count }, (_, index) => ({
        line: index + 2,
        word: pick(names),
        where: pick(SPOTS.filter((spot) => spot !== "pack")),
        version: 1,
      }));
      if (random() < 0.5) things[0] = { ...things[0]!, where: "pack" };
      const player = { onOpenWater: random() < 0.5 };
      let steps = 0;
      for (
        let write = nextReaction(things, rules, player);
        write;
        write = nextReaction(things, rules, player)
      ) {
        const target = things.find((thing) => thing.line === write!.line)!;
        expect(write.version).toBe(target.version);
        if (write.kind === "move") {
          expect(write.from).toBe(target.where);
          expect(write.to).not.toBe(target.where);
          expect(write.to).not.toBe("sky");
        } else {
          expect(kindOf(rules, write.word).name).not.toBe(kindOf(rules, target.word).name);
        }
        things = applyWrite(things, write);
        steps++;
        expect(steps).toBeLessThanOrEqual(4 * count);
      }
    }
  });
});

describe("Workshop Island beats", () => {
  it("plays the main route without the beat ever going backwards", () => {
    const play = new Play();
    // B1: anything bright, carried to the lamp.
    play.write("torch");
    const torch = play.things.at(-1)!.line;
    expect(play.thing(torch).where).toBe("beach");
    play.move(torch, "pack").move(torch, "lamp");
    expect(play.island.lampLit).toBe(true);
    // B2: the fallen tree becomes a stone, which fords the stream.
    play.rewrite(LINES.tree, "stone").move(LINES.tree, "pack").move(LINES.tree, "stream");
    expect(play.thing(LINES.tree).where).toBe("stream");
    play.move(LINES.visitor, "yard");
    // B3: key to stone, the nest breaks, stone to plank, ashore, plank to key.
    play.rewrite(LINES.key, "stone");
    expect(play.thing(LINES.nest).word).toBe("sticks");
    expect(play.thing(LINES.key).where).toBe("bay-floor");
    play.rewrite(LINES.key, "plank");
    expect(play.thing(LINES.key).where).toBe("beach");
    play.rewrite(LINES.key, "key").move(LINES.key, "pack").move(LINES.key, "gate");
    expect(play.island.gateOpen).toBe(true);
    // B4: the draught burns compass, map, then the embers, in that order.
    const burns = play.lines.filter((write) => write.kind === "rewrite" && write.law !== "visitor");
    expect(burns.map((write) => write.line).slice(-3)).toEqual([
      LINES.compass,
      LINES.map,
      LINES.embers,
    ]);
    expect(play.island.current).toBe(4);
    play.rewrite(LINES.compass, "compass");
    expect(play.island.current).toBe(5);
    // B5: a law change floats the stones.
    const floating = withFlags({ stone: { heavy: true, floats: true, art: "stone" } });
    play.things = settle(play.things, floating, ON_LAND).things;
    expect(new Island(play.things, floating).current).toBe(6);
    // B6: the lens rises disguised, drifts to the islet, and becomes a lens again; the compass crosses as a plank.
    const b6 = new Play(play.things, floating);
    b6.move(LINES.visitor, "islet");
    b6.rewrite(LINES.lens, "plank");
    expect(b6.thing(LINES.lens).where).toBe("islet-shore");
    b6.rewrite(LINES.lens, "lens").move(LINES.lens, "pack").move(LINES.lens, "beacon");
    expect(b6.island.beacon).toEqual({ lit: true, aimed: false, guiding: false });
    b6.move(LINES.visitor, "yard").move(LINES.compass, "pack").move(LINES.compass, "north-shore");
    b6.rewrite(LINES.compass, "plank").move(LINES.compass, "pack").move(LINES.compass, "strait-1");
    expect(b6.thing(LINES.compass).where).toBe("islet-shore");
    expect(b6.island.current).toBe(6);
    b6.move(LINES.visitor, "islet").rewrite(LINES.compass, "compass").move(LINES.compass, "pack");
    b6.move(LINES.compass, "beacon");
    expect(b6.island.beacon.guiding).toBe(true);
    // B7: moon to sun.
    b6.rewrite(LINES.sky, "sun");
    expect(b6.island.light).toBe("morning");
    expect(b6.island.current).toBe(8);
    const beats = [...play.beats, ...b6.beats];
    for (let index = 1; index < beats.length; index++)
      expect(beats[index]).toBeGreaterThanOrEqual(beats[index - 1]!);
  });

  it("frees the key by fire, and by rewriting the nest", () => {
    const fire = new Play().rewrite(LINES.key, "fire");
    expect(fire.thing(LINES.key)).toMatchObject({ word: "ash", where: "beach" });
    expect(fire.thing(LINES.nest)).toMatchObject({ word: "ash", where: "beach" });

    const nest = new Play().rewrite(LINES.nest, "stone");
    expect(nest.thing(LINES.key).where).toBe("ledge");
    // The nest holds against the wind; the ledge doesn't.
    nest.rewrite(LINES.key, "feather");
    expect(nest.thing(LINES.key).where).toBe("beach");
    expect(new Play().rewrite(LINES.key, "feather").thing(LINES.key).where).toBe("nest");
  });

  it("lets the gull take shiny things off open water unless it's fed", () => {
    const play = new Play().move(LINES.visitor, "yard");
    play.move(LINES.compass, "pack").settled({ onOpenWater: true });
    expect(play.thing(LINES.compass).where).toBe("ledge");

    const fed = new Play().write("fish");
    const fish = fed.things.at(-1)!.line;
    fed.move(fish, "pack").move(fish, "bay");
    expect(fed.thing(fish).where).toBe("ledge");
    fed.move(LINES.compass, "pack").settled({ onOpenWater: true });
    expect(fed.thing(LINES.compass).where).toBe("pack");
  });

  it("reburns the shelf when the embers are undone, and skips the burn when they were changed first", () => {
    const opened = new Play().move(LINES.key, "gate");
    expect(opened.thing(LINES.compass).word).toBe("ash");
    opened.rewrite(LINES.compass, "compass").rewrite(LINES.embers, "embers");
    expect(opened.thing(LINES.compass).word).toBe("ash");

    const early = new Play().rewrite(LINES.embers, "stone").move(LINES.key, "gate");
    expect(early.thing(LINES.compass).word).toBe("compass");
    expect(early.island.beats[3]).toBe(true);
  });

  it("doesn't count a ford while the tree still blocks the bank", () => {
    const play = new Play().write("stone");
    const stone = play.things.at(-1)!.line;
    play.move(stone, "pack").move(stone, "stream");
    expect(play.island.beats[1]).toBe(false);
    play.rewrite(LINES.tree, "plank");
    expect(play.island.beats[1]).toBe(true);
  });

  it("puts embers out on wet sand", () => {
    const play = new Play().write("embers");
    expect(play.things.at(-1)!.word).toBe("ash");
  });
});

// Beat 5's two ways across the strait: stones that float, or a raft. world.json's own example is the raft.
const FLOATING = { stone: { heavy: true, floats: true, art: "stone" } };
const RAFT = { raft: { floats: true, carries: true, art: "boat" } };

// The main route, quickly, to morning on the islet, across floating stones or by raft.
function morning(raft = false): Play {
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

describe("Workshop Island bottles", () => {
  // What a reload reads: the same rows from the ledger, and nothing the app held in memory.
  const reload = (play: Play) =>
    bottles(
      new Island(
        play.things.map((thing) => ({ ...thing })),
        play.rules,
      ),
      play.log.map((row) => ({ ...row })),
    );
  // Writes a bottle, checks the sea leaves it sealed, and returns its line.
  const arrive = (play: Play, index: number) => {
    play.write("bottle");
    const line = play.things.at(-1)!.line;
    const now = play.shelf;
    expect(now).toMatchObject({ read: index, changes: 0 });
    expect(now.open?.line).toBe(line);
    expect(now.message).toBe(MESSAGES[index]);
    expect(play.thing(line).word).toBe("bottle");
    // A reload reads the same rows and lands on the same bottle.
    expect(reload(play)).toEqual(now);
    return line;
  };
  const solved = (play: Play, line: number, index: number) => {
    expect(play.thing(line).word).toBe(EMPTY);
    const now = play.shelf;
    expect(now.read).toBe(index + 1);
    expect(now.took[index]).toBeLessThanOrEqual(MESSAGES[index]!.par);
  };
  const throwFrom = (play: Play, word: string) => {
    play.write(word);
    const line = play.things.at(-1)!.line;
    play.move(line, "pack").move(line, "strait-3");
    return line;
  };

  it("waits for morning", () => {
    const night = new Play().write("bottle");
    expect(night.shelf).toMatchObject({ active: false, open: null, message: null, next: null });
    expect(night.things.at(-1)!.word).toBe("bottle");
  });

  it("plays all five within par, each answer setting up the next", () => {
    const play = morning();
    expect(play.shelf).toMatchObject({ active: true, read: 0, open: null });

    // 1. A light on Gull Rock: a thrown lantern drifts back, a coin the gull carries up becomes one.
    let bottle = arrive(play, 0);
    const lantern = throwFrom(play, "lantern");
    expect(play.thing(lantern).where).toBe("islet-shore");
    expect(play.thing(bottle).word).toBe("bottle");
    const coin = throwFrom(play, "coin");
    expect(play.thing(coin).where).toBe("ledge");
    play.rewrite(coin, "lantern");
    expect(play.shelf.took).toEqual([3]);
    // Par is a target: the same answer without the wrong try is two changes, a write and a rewrite.
    const par = morning();
    const first = arrive(par, 0);
    par.rewrite(throwFrom(par, "coin"), "lantern");
    solved(par, first, 0);

    // 2. Hide something shiny: a coin is the gull's, a bell sinks first.
    bottle = arrive(play, 1);
    const bell = throwFrom(play, "bell");
    expect(play.thing(bell).where).toBe("strait-floor-3");
    solved(play, bottle, 1);

    // 3. Ring a bell on Gull Rock: take heavy off bell, and the sunken one rises to the gull.
    bottle = arrive(play, 2);
    const light = new Play(
      play.things,
      withFlags({
        stone: { heavy: true, floats: true, art: "stone" },
        bell: { shiny: true, art: "bell" },
      }),
      play.log,
    ).settled();
    expect(light.thing(bell).where).toBe("ledge");
    solved(light, bottle, 2);

    // 4. Fire brought to the rock and the gull fed.
    bottle = arrive(light, 3);
    const fish = throwFrom(light, "fish");
    expect(light.thing(fish)).toMatchObject({ word: "fish", where: "ledge" });
    expect(light.shelf).toMatchObject({ changes: 1, next: null });
    // The fed gull ignores a coin now, but still fetches a fish, and a fish up there can be fire.
    light.rewrite(throwFrom(light, "fish"), "fire");
    solved(light, bottle, 3);

    // 5. Send this bottle back: a thrown bottle drifts home; disguised as a fish, the gull takes it.
    bottle = arrive(light, 4);
    light.move(bottle, "pack").move(bottle, "strait-3");
    expect(light.thing(bottle).where).toBe("islet-shore");
    light.rewrite(bottle, "fish").move(bottle, "pack").move(bottle, "strait-3");
    expect(light.thing(bottle).where).toBe("ledge");
    // Disguised, it's still the open bottle, after a reload too, and not a call for a new one.
    expect(light.shelf).toMatchObject({
      read: 4,
      open: { line: bottle, word: "fish" },
      next: null,
    });
    expect(reload(light)).toEqual(light.shelf);
    light.rewrite(bottle, "bottle");
    solved(light, bottle, 4);
    expect(light.shelf).toMatchObject({ read: 5, open: null, message: null, next: null });
    expect(light.shelf.took).toEqual([3, 1, 0, 3, 2]);
    // A score is kept when the bottle is read: changes made afterwards don't change it.
    light.write("plank").write("bottle");
    expect(reload(light).took).toEqual([3, 1, 0, 3, 2]);
  });

  it("counts only bottles the island read, not a word that says empty bottle", () => {
    const play = morning();
    const bottle = arrive(play, 0);
    play.rewrite(LINES.compass, EMPTY).rewrite(bottle, EMPTY);
    expect(play.shelf).toMatchObject({ read: 0, open: { line: bottle }, next: null });
    // Written back, it is the same open bottle.
    play.rewrite(bottle, "bottle");
    expect(play.shelf).toMatchObject({ read: 0, open: { line: bottle } });
  });

  it("keeps the Bottles table in step with operations.js", () => {
    const source = readFileSync(join(here, "operations.js"), "utf8");
    expect(source).toContain(`const BOTTLES = ${MESSAGES.length};`);
    expect(source).toContain(`const EMPTY = "${EMPTY}";`);
  });

  it("wants its answer brought, not found already in place", () => {
    const play = morning();
    const coin = throwFrom(play, "coin");
    play.rewrite(coin, "lantern");
    // A light already on the rock when the bottle lands: the bottle stays sealed, and says so.
    const bottle = arrive(play, 0);
    expect(play.log[0]!.stood).toContain(coin);
    expect(play.shelf).toMatchObject({ stale: true, next: null });
    expect(reload(play)).toEqual(play.shelf);
    // One brought up there answers it.
    play.rewrite(throwFrom(play, "coin"), "lantern");
    solved(play, bottle, 0);
    expect(play.shelf.took).toEqual([2]);
  });

  it("counts what the person writes and rewrites, not a move or a law's rewrite", () => {
    const play = morning();
    arrive(play, 0);
    play.write("bread").write("fire");
    const [bread, fire] = play.things.slice(-2).map((thing) => thing.line);
    play.move(bread, "pack").move(bread, "lamp").move(fire, "pack").move(fire, "lamp");
    // The fire burns the bread to ash: the island's rewrite, not the person's. Moves are free.
    expect(play.thing(bread).word).toBe("ash");
    expect(play.shelf.changes).toBe(2);
    play.rewrite(bread, "plank");
    expect(play.thing(bread).word).toBe("ash");
    expect(play.shelf.changes).toBe(3);
    expect(reload(play)).toEqual(play.shelf);
  });
});

describe("Workshop Island map", () => {
  it("reaches every spot on foot as the beats allow, and crosses the rock wall only at the bank", () => {
    const waters: Spot[] = ["stream", "bay", "strait-1", "strait-2", "strait-3"];
    const open: Ground = { gateOpen: true, bankBlocked: false, platforms: new Set(waters) };
    const without = (spot: Spot): Ground => ({
      ...open,
      platforms: new Set(waters.filter((water) => water !== spot)),
    });
    const reaches = (from: Tile, to: Tile, ground: Ground) => findPath(from, to, ground) !== null;
    const beside = (t: Tile) => [
      t,
      ...[-1, 1].flatMap((d) => [
        { x: t.x + d, y: t.y },
        { x: t.x, y: t.y + d },
      ]),
    ];
    // Standing on a spot, or next to it when it is furniture. Gull Rock's spots are out in the bay.
    for (const [spot, tile] of Object.entries(SPOT_TILES)) {
      const landing = LANDINGS[regionAt(tile.y)];
      const atHand = beside(tile).some((t) => reaches(landing, t, open));
      expect(atHand, spot).toBe(spot !== "nest" && spot !== "ledge");
    }
    expect(reaches(LANDINGS.south, LANDINGS.yard, open)).toBe(true);
    expect(reaches(LANDINGS.south, LANDINGS.islet, open)).toBe(true);

    // The tree at the bank is the only thing between the south and the ford.
    const bank = SPOT_TILES.bank;
    const blocked = { ...open, bankBlocked: true };
    expect(findPath(LANDINGS.south, { x: bank.x, y: bank.y - 1 }, open)).toContainEqual(bank);
    expect(reaches(LANDINGS.south, { x: bank.x, y: bank.y - 1 }, blocked)).toBe(false);
    expect(reaches(LANDINGS.south, LANDINGS.yard, blocked)).toBe(false);
    // The stream needs its ford, the strait all three stepping stones, the workshop its gate.
    expect(reaches(LANDINGS.south, LANDINGS.yard, without("stream"))).toBe(false);
    for (const step of ["strait-1", "strait-2", "strait-3"] as const)
      expect(reaches(LANDINGS.yard, LANDINGS.islet, without(step)), step).toBe(false);
    const inside = { x: SPOT_TILES.hearth.x - 1, y: SPOT_TILES.hearth.y };
    expect(reaches(LANDINGS.yard, inside, { ...open, gateOpen: false })).toBe(false);
  });
});

describe("Workshop Island words", () => {
  it("reads what a player types generously", () => {
    expect(kindOf(world, "The old rusty Keys!").name).toBe("key");
    expect(kindOf(world, "a burning torch").name).toBe("fire");
    expect(kindOf(world, "Ashes").name).toBe("ash");
    expect(kindOf(world, "boat").known).toBe(false);
    expect(kindOf(withFlags({ boat: { carries: true, art: "boat" } }), "a raft").name).toBe("boat");
  });

  it("drops only the part of an entry that's wrong", () => {
    const rules = parseWorld(
      JSON.stringify({
        words: {
          boat: { carries: true, art: "boat" },
          ash: { hot: true, art: "ash" },
          rope: { sticky: true, art: "plank" },
          sail: { flies: "yes", art: "kite" },
          star: { glows: true, art: ["kk"] },
        },
      }),
    );
    expect([...rules.words.keys()]).toEqual(["boat", "rope", "sail", "star"]);
    expect(rules.words.get("sail")).toMatchObject({ flags: {}, art: "kite" });
    expect(rules.words.get("star")).toMatchObject({ flags: { glows: true }, art: "parcel" });
    expect(rules.problems).toHaveLength(4);
    expect(() => parseWorld("{ words: }")).toThrow();
    // A typo in the stones' flags leaves the causeway on the strait floor.
    const typo = withFlags({ stone: { heavy: true, floats: "yes", art: "stone" } });
    const stones = settle(seeds(), typo, ON_LAND).things.filter((thing) => thing.word === "stone");
    expect(stones.map((thing) => thing.where)).toEqual([
      "strait-floor-1",
      "strait-floor-2",
      "strait-floor-3",
    ]);
  });
});

describe("Workshop Island scene", () => {
  it("shows a rewrite of the sky or the visitor without a place on the map", () => {
    const scene = new Scene(seeds());
    scene.reconcile(
      seeds().map((thing) =>
        thing.line === LINES.sky
          ? { ...thing, word: "sun" }
          : thing.line === LINES.visitor
            ? { ...thing, word: "cat" }
            : thing,
      ),
    );
    expect(() => scene.update(0, 16)).not.toThrow();
    expect(scene.settled).toBe(true);
    expect(scene.things.find((thing) => thing.line === LINES.sky)?.word).toBe("sun");
  });

  it("follows record versions that one read moved on further than its words show", () => {
    const scene = new Scene(seeds());
    const read = seeds().map((thing) =>
      // A rewrite and its Undo in one read; three rewrites in one read.
      thing.line === LINES.sky
        ? { ...thing, version: thing.version + 2 }
        : thing.line === LINES.visitor
          ? { ...thing, word: "cat", version: thing.version + 3 }
          : thing,
    );
    scene.reconcile(read);
    for (let now = 0; !scene.settled && now < 60_000; now += 16) scene.update(now, 16);
    expect(scene.things.map((thing) => [thing.line, thing.word, thing.version])).toEqual(
      read.map((thing) => [thing.line, thing.word, thing.version]),
    );
  });
});

function withFlags(extra: Record<string, Record<string, unknown>>): World {
  const json = JSON.parse(readFileSync(join(here, "world.json"), "utf8")) as {
    words: Record<string, unknown>;
  };
  return parseWorld(JSON.stringify({ ...json, words: { ...json.words, ...extra } }));
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

describe("Workshop Island visitor", () => {
  it("boards a raft with something in hand, rather than throwing it into the strait", () => {
    const raft = 99;
    const things = seeds().map((thing) =>
      thing.line === LINES.visitor
        ? { ...thing, where: "yard" }
        : thing.line === LINES.map
          ? { ...thing, where: "pack" }
          : thing,
    );
    things.push({ line: raft, word: "raft", where: "north-shore", version: 1 });
    const rules = withFlags({ raft: { floats: true, carries: true, art: "plank" } });
    const game = new Game(things, rules, { send: async () => {}, read: async () => things });
    game.update(0, 16);
    game.visitor.facing = "up";
    game.interact(raft);
    expect(game.visitor.crossing?.boat).toBe(raft);
    expect(game.thing(raft)?.where).toBe("islet-shore");
    expect(game.thing(LINES.map)?.where).toBe("pack");
  });

  it("warns once before boarding with something shiny", () => {
    const raft = 99;
    const things = seeds().map((thing) =>
      thing.line === LINES.visitor
        ? { ...thing, where: "yard" }
        : thing.line === LINES.compass
          ? { ...thing, where: "pack" }
          : thing,
    );
    things.push({ line: raft, word: "raft", where: "north-shore", version: 1 });
    const rules = withFlags({ raft: { floats: true, carries: true, art: "plank" } });
    // The gull takes the compass once the crossing starts, so the ledger has to keep its writes.
    let ledger: Thing[] = things;
    const game = new Game(things, rules, {
      send: async (write) => void (ledger = applyWrite(ledger, write)),
      read: async () => ledger,
    });
    const said: string[] = [];
    game.emit = (event) => void (event.kind === "say" && said.push(event.topic));
    game.update(0, 16);
    game.visitor.facing = "up";
    game.interact(raft);
    expect(game.visitor.crossing).toBeNull();
    expect(said).toEqual(["gull-warn"]);
    game.interact(raft);
    expect(game.visitor.crossing?.boat).toBe(raft);
  });

  it("throws toward a click far out on the water, from the nearest edge", () => {
    const things = seeds().map((thing) => (thing.line === 2 ? { ...thing, where: "pack" } : thing));
    let ledger: Thing[] = things;
    const game = new Game(things, world, {
      send: async (write) => void (ledger = applyWrite(ledger, write)),
      read: async () => ledger,
    });
    expect(game.throwToward({ x: 7, y: 30 })).toBe(true);
    for (let now = 0; now < 8000 && game.heldThing(); now += 16) game.update(now, 16);
    expect(game.heldThing()).toBeUndefined();
  });

  it("notices a move the island didn't make, and lets it stand", () => {
    const things = seeds();
    const game = new Game(things, world, { send: async () => {}, read: async () => things });
    const said: string[] = [];
    game.emit = (event) => void (event.kind === "say" && said.push(event.topic));
    game.read(things);
    expect(said).toEqual([]);
    game.read(things.map((thing) => (thing.line === 2 ? { ...thing, where: "lamp" } : thing)));
    expect(said).toEqual(["moved"]);
    expect(game.thing(2)?.where).toBe("lamp");
  });

  it("walks onto a stepping stone with a click, rather than dropping what it carries", () => {
    const things = seeds().map((thing) =>
      thing.line === LINES.tree ? { ...thing, word: "stone", where: "stream" } : thing,
    );
    const game = new Game(things, world, { send: async () => {}, read: async () => things });
    expect(game.placesAt(SPOT_TILES.stream)).toBe(false);
    expect(game.placesAt({ x: SPOT_TILES.stream.x + 1, y: SPOT_TILES.stream.y })).toBe(true);
  });

  it("picks up only what's within reach, whatever is pointed at", () => {
    const things = seeds();
    const game = new Game(things, world, { send: async () => {}, read: async () => things });
    const said: string[] = [];
    game.emit = (event) => void (event.kind === "say" && said.push(event.topic));
    game.update(0, 16);
    // From the beach, the key in the gull's nest is pointed at but out of reach, by E or by a click.
    game.hover = LINES.key;
    game.interact(LINES.key);
    expect(game.thing(LINES.key)?.where).toBe("nest");
    expect(said).toEqual(["far"]);
    game.interact();
    expect(game.thing(LINES.key)?.where).toBe("nest");
    expect(game.heldThing()?.where).toBe("pack");
  });
});

describe("Workshop Island keeper", () => {
  it("keeps a reaction ahead of the beat that follows it, and lets a newer reaction replace it", () => {
    const line = (text: string, beat: number | null = null) => ({ text, beat });
    // The lamp lights and the beat changes on one tick: "first-light", then beat 2's intro.
    let queue = enqueue([line("old intro", 1)], [line("first-light")], 1, false);
    queue = enqueue(queue, [line("intro", 2)], 2, false);
    expect(queue.map((each) => each.text)).toEqual(["first-light", "intro"]);
    queue = enqueue(queue, [line("swim")], 2, false);
    expect(queue.map((each) => each.text)).toEqual(["intro", "swim"]);
  });

  it("answers moves off the main route", () => {
    const notice = (play: Play, change: (play: Play) => void) => {
      const before = play.island;
      change(play);
      return noticeChange(before, play.island);
    };
    const toy = new Play().write("sun");
    const sun = toy.things.at(-1)!.line;
    expect(notice(toy, (play) => play.move(sun, "pack").move(sun, "lamp"))).toBe("toy-sun");
    const fire = new Play().write("fire");
    const flame = fire.things.at(-1)!.line;
    expect(notice(fire, (play) => play.move(flame, "pack").move(flame, "bank"))).toBe("tree-fire");
    const early = new Play().rewrite(LINES.embers, "stone");
    expect(notice(early, (play) => play.move(LINES.key, "gate"))).toBe("embers-early");
    // Embers gone and the compass burnt too: nothing was saved, so the keeper doesn't say it was.
    const burned = new Play().rewrite(LINES.compass, "ash").rewrite(LINES.embers, "ash");
    expect(notice(burned, (play) => play.move(LINES.key, "gate"))).not.toBe("embers-early");
    const rules = withFlags({ raft: { floats: true, carries: true, art: "boat" } });
    expect(notice(new Play(seeds(), rules), (play) => play.write("raft"))).toBe("boat");
    const copy = new Play().write("key");
    const key = copy.things.at(-1)!.line;
    expect(notice(copy, (play) => play.move(key, "pack").move(key, "gate"))).toBe("not-own");
    expect(copy.island.gateOpen).toBe(false);
    const burnt = new Play().move(LINES.key, "gate");
    expect(notice(burnt, (play) => play.rewrite(LINES.map, "compass"))).toBe("map-pretending");
    const gull = new Play().move(LINES.visitor, "yard").move(LINES.compass, "pack");
    expect(notice(gull, (play) => play.settled({ onOpenWater: true }))).toBe("gull-took");

    // The gull is judged by what it took, even when the line is rewritten while it flies.
    const carried = (took: string, word = took) =>
      stepReaction(
        { kind: "move", line: 20, version: 1, from: "strait-1", to: "ledge", law: "gull" },
        "carried",
        took,
        { line: 20, word, where: "ledge", version: 1 },
        world,
      );
    // Bread carried up beside Gull Rock's fire lands as ash, and the gull's still hungry.
    expect([
      carried("key"),
      carried("fish"),
      carried("coin", "lantern"),
      carried("bread", "ash"),
    ]).toEqual(["gull-took", "gull-fed", "gull-took", null]);
    // So is what washes home: ash rewritten to a coin as it drifts didn't come home past a fed gull.
    const washed = (took: string, from: string, to: string, word = took) =>
      stepReaction(
        { kind: "move", line: 20, version: 1, from, to, law: "water" },
        "drift",
        took,
        { line: 20, word, where: to, version: 1 },
        world,
      );
    expect([
      washed("lantern", "bay", "beach"),
      washed("plank", "bay", "beach"),
      washed("lantern", "strait-3", "islet-shore"),
      washed("coin", "bay", "beach"),
      washed("ash", "bay", "beach", "coin"),
    ]).toEqual(["light-home", null, "light-home", "gull-fed", null]);
    const ash = (law: "out" | "doused", where: string) =>
      stepReaction(
        { kind: "rewrite", line: 20, version: 2, word: "ash", law },
        "burn",
        "embers",
        { line: 20, word: "ash", where, version: 2 },
        world,
      );
    expect([ash("out", "beach"), ash("out", "shelf"), ash("doused", "bay")]).toEqual([
      "embers-out",
      null,
      "doused",
    ]);
    // Undo edit on the embers: the shelf burns again and settles back to ash, so only the write shows it.
    const undo = {
      kind: "rewrite",
      line: LINES.embers,
      version: 5,
      word: "embers",
      law: "visitor",
    } as const;
    const back = { line: LINES.embers, word: "ash", where: "shelf", version: 6 };
    expect(stepReaction(undo, "morph", "ash", back, world)).toBe("embers-back");
  });
});

// Crates ---------------------------------------------------------------------------------------------------------

// The island the bottles leave behind at par, world.json edits and all: where every crate starts.
function afterBottles(raft = false): Play {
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

const versions = (play: Play) => play.things.reduce((sum, thing) => sum + thing.version, 0);

// Crate `index` comes in the way operations.js brings it: it washes up on the visitor's shore, is carried onto
// land, and its pieces land. Changes then count as the ledger counts them: versions since, less the laws' rewrites.
function unpack(play: Play, index: number, hungry = false) {
  const crate = CRATES[index]!;
  // A crate that gives the gull something waits for it to be hungry: take the fish off the ledge first. After chapter
  // one the gull is hungry anyway, so a crate that takes either is tried both ways.
  if (crate.gull === "hungry" || hungry) play.rewrite(gullsFish(play), "ash");
  const shore = { south: "beach", yard: "north-shore", islet: "islet-shore" }[play.island.region];
  const box = Math.max(...play.things.map((thing) => thing.line)) + 1;
  play.things = [...play.things, { line: box, word: "crate", where: shore, version: 1 }];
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
    if (held) {
      const empty = PLAIN.find((spot) => !things.some((t) => t.where === spot));
      const plain = PLAIN.filter((spot) => things.some((t) => t.where === spot));
      for (const to of [...DROPS, ...plain, ...(empty ? [empty] : [])])
        push(`put ${held.line}:${held.word} ${to}`, this.run(set(held.line, to)));
      if (this.is(held, "shiny") && !this.fed(things))
        push(`gull takes ${held.line}:${held.word}`, this.run(things, true));
    } else
      for (const t of things) {
        if (!HANDS.has(t.where)) continue;
        if (t.line >= SUPPLY) {
          push(`take ${t.word} away`, this.run(things.filter((x) => x.line !== t.line)));
          continue;
        }
        if (kindOf(this.rules, t.word).rooted || t.line === LINES.key) continue;
        push(`pick up ${t.line}:${t.word}`, this.run(set(t.line, "pack")));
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
          this.run([...things, { line: supply, word, where: spot, version: 1 }]),
        );
    // Thrown, food goes up to the ledge, and so does anything shiny while the gull is hungry.
    const hungry = !this.fed(things);
    for (const word of this.words) {
      const kind = kindOf(this.rules, word);
      if (kind.name === "key" || kind.name === "nest") continue;
      if ((kind.flags.tasty && !kind.flags.heavy) || (kind.flags.shiny && hungry))
        push(
          `send ${word} up`,
          this.run([...things, { line: supply, word, where: "ledge", version: 1 }]),
        );
    }
    return out;
  }

  strokes(things: Thing[]): { step: string; things: Thing[] }[] {
    const out: { step: string; things: Thing[] }[] = [];
    for (const t of things) {
      if ((t.line >= SUPPLY && HANDS.has(t.where)) || t.line === LINES.key) continue;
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

  // Fewest strokes to the goal, up to `most`, with every free move between strokes.
  solve(start: Thing[], goal: (things: Thing[]) => boolean, most: number): Found | null {
    const first = this.run(start)!;
    let level: Found[] = [{ strokes: 0, path: [] }];
    let states: Thing[][] = [first];
    const seen = new Set([keyOf(first)]);
    for (let strokes = 0; strokes <= most; strokes++) {
      const queue = level.map((found, index) => ({ found, things: states[index]! }));
      for (let index = 0; index < queue.length; index++) {
        const { found, things } = queue[index]!;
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

describe("Workshop Island crates", () => {
  // Each crate at par from the island the bottles leave, by walking, carrying, throwing and rewriting.
  const routes: readonly ((play: Play, pieces: readonly number[]) => void)[] = [
    // No nest, no perch: the map falls to the bay and floats home.
    (play, [nest]) => play.rewrite(nest!, "plank"),
    // Heavy, it falls off the ledge and sinks; a coin again, it rises, and a fed gull lets it float home.
    (play, [coin]) => play.rewrite(coin!, "anchor").rewrite(coin!, "coin"),
    // Embers light both maps and the nest; with no nest, all of it falls, the embers go out in the bay, and the coin
    // floats home.
    (play, [map]) => play.rewrite(map!, "embers"),
    // With nothing to eat on Gull Rock, the gull takes the coin out of the strait.
    (play, [coin]) =>
      play.rewrite(gullsFish(play), "ash").move(coin!, "pack").move(coin!, "strait-3"),
    // With the key off the gate there's no draught, so the embers stay in the hearth and the map on the shelf.
    (play, [plank]) =>
      play.move(LINES.key, "pack").move(LINES.key, "north-shore").rewrite(plank!, "embers"),
    // A plank floats the letter and the map down to the beach; the torch at the lamp burns the map.
    (play, [, nest, map]) => play.rewrite(nest!, "plank").move(map!, "pack").move(map!, "lamp"),
    // Chapter two.
    // No nest, no perch: the letter floats home with the plank that was the nest, written back to a nest there.
    (play, [, nest]) => play.rewrite(nest!, "plank").rewrite(nest!, "nest"),
    // Heavy, the coin cracks the nest and waits on the bay floor while the other coin goes up and the fish feeds the gull;
    // a coin again, it rises and floats home.
    (play, [coin]) => play.rewrite(coin!, "anchor").rewrite(coin!, "coin"),
    // Embers, the coin lights the bread and the nest. It goes out in the bay and its ash floats home while the other
    // coin goes up to the gull.
    (play, [coin]) => play.rewrite(coin!, "embers").rewrite(coin!, "coin"),
    // The crate's own fish has fed the gull: written over, the gull is hungry when the coin falls first, and the fish after it
    // feeds the gull again.
    (play, [, , nest, fish]) => play.rewrite(fish!, "ash").rewrite(nest!, "plank"),
    // Lift the anchor out of the bay, then sink it as a lens in the strait.
    (play, [anchor]) =>
      play
        .rewrite(anchor!, "plank")
        .move(anchor!, "pack")
        .rewrite(anchor!, "lens")
        .move(anchor!, "strait-1"),
    // The gull is fed, so it's food the sea sends up to the ledge.
    (play, [torch]) =>
      play
        .rewrite(torch!, "fish")
        .move(torch!, "pack")
        .move(torch!, "bay")
        .rewrite(torch!, "torch"),
  ];

  it("keeps each crate's pieces and goal in step with operations.js", () => {
    const source = readFileSync(join(here, "operations.js"), "utf8");
    const listed = (name: string) =>
      new Function(
        `return ${source.match(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]);\\n`))![1]}`,
      )();
    expect(listed("PIECES")).toEqual(
      CRATES.map((crate) => crate.pieces.map(([word, where]) => [word, where])),
    );
    expect(listed("GOALS")).toEqual(CRATES.map((crate) => crate.goal));
    expect(listed("GULL")).toEqual(CRATES.map((crate) => crate.gull));
    expect(listed("STAYS")).toEqual(CRATES.map((crate) => crate.stays ?? null));
    const areas = new Function(
      "SHORES",
      `return ${source.match(/const AREAS = (\{[\s\S]*?\});/)![1]}`,
    )(listed("SHORES"));
    expect(areas).toEqual(Object.fromEntries(Object.entries(AREAS).filter(([area]) => area)));
  });

  it("names words in operations.js the way world.ts does", () => {
    const source = readFileSync(join(here, "operations.js"), "utf8");
    const kinds: Record<string, string> = new Function(
      `return ${source.match(/const KINDS = (\{[\s\S]*?\});\n/)![1]}`,
    )();
    const aliases: Record<string, string> = new Function(
      `return ${source.match(/const ALIASES = (Object\.fromEntries\([\s\S]*?\n {2}\));\n/)![1]}`,
    )();
    expect(aliases).toEqual(ALIASES);
    expect(Object.keys(kinds)).toEqual(expect.arrayContaining([...world.words.keys()]));
    for (const [name, letters] of Object.entries(kinds)) {
      const kind = kindOf(world, name);
      expect({ name, known: kind.known }).toEqual({ name: kind.name, known: true });
      const want = (["heavy", "burns", "hot", "brief", "tasty"] as const)
        .filter((flag) => kind.flags[flag])
        .map((flag) => ({ heavy: "h", burns: "b", hot: "t", brief: "r", tasty: "f" })[flag])
        .join("");
      expect({ name, letters }).toEqual({ name, letters: want });
    }
  });

  // Other routes at par that must keep the crate too.
  const others: readonly (readonly [
    crate: number,
    (play: Play, pieces: readonly number[]) => void,
  ])[] = [
    // Either coin can be the one held down or lit: the other goes to the gull.
    [8, (play, [, coin]) => play.rewrite(coin!, "anchor").rewrite(coin!, "coin")],
    [9, (play, [, coin]) => play.rewrite(coin!, "embers").rewrite(coin!, "coin")],
  ];
  // Every island a crate can land on: either way across the strait, and for a crate that takes the gull either way,
  // fed or hungry.
  const islands = CRATES.flatMap((crate, index) =>
    [false, true].flatMap((raft) =>
      (crate.gull ? [false] : [false, true]).map((hungry) => ({ index, crate, raft, hungry })),
    ),
  );

  it("solves each crate at par from the island the bottles leave", () => {
    for (const { index, crate, raft, hungry } of islands)
      for (const [other, route] of [
        routes[index]!,
        ...others.filter(([n]) => n === index + 1).map(([, r]) => r),
      ].entries()) {
        const play = afterBottles(raft);
        const { pieces, changes, holds } = unpack(play, index, hungry);
        expect(holds()).toBe(false);
        route(play, pieces);
        expect({
          crate: index + 1,
          other,
          raft,
          hungry,
          holds: holds(),
          changes: changes(),
        }).toEqual({
          crate: index + 1,
          other,
          raft,
          hungry,
          holds: true,
          changes: crate.par,
        });
      }
  });

  it("finds nothing under par", { timeout: 600_000 }, () => {
    for (const { index, crate, raft, hungry } of islands) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, index, hungry);
      const start = play.things.filter(
        (t) =>
          t.line === LINES.key ||
          t.where === "ledge" ||
          t.where === "nest" ||
          pieces.includes(t.line),
      );
      const search = new ParSearch(
        play.rules,
        [...crate.pieces.map(([word]) => word), ...crate.goal.map(([, name]) => name)],
        crate.goal.map(([piece]) => pieces[piece]!),
      );
      const found = search.solve(
        start,
        (things) => reached(play.rules, crate, things, pieces),
        crate.par,
      );
      expect({ crate: index + 1, raft, hungry, strokes: found?.strokes }).toEqual({
        crate: index + 1,
        raft,
        hungry,
        strokes: crate.par,
      });
    }
  });

  it("names the tempting wrong move on the first two crates, and recovers from it", () => {
    const said = (play: Play, index: number, pieces: readonly number[]) => {
      const things = pieces.map((line) => play.island.line(line));
      const lines = CRATE_LINES[index]!;
      return {
        wrong: lines.wrong?.(things, play.island) ?? null,
        h: lines.stuck?.(things, play.island) ?? null,
      };
    };
    const wrong = (play: Play, index: number, pieces: readonly number[]) =>
      said(play, index, pieces).wrong;
    // The key's way out of the nest: a stone cracks it, but stones float now, so it sits in the bay as no map.
    const nest = afterBottles();
    const one = unpack(nest, 0);
    const [sticks, map] = one.pieces;
    expect(wrong(nest, 0, one.pieces)).toBeNull();
    nest.rewrite(map!, "stone");
    expect([nest.thing(sticks!), nest.thing(map!)]).toMatchObject([
      { word: "sticks", where: "beach" },
      { word: "stone", where: "bay" },
    ]);
    expect(wrong(nest, 0, one.pieces)).toMatch(/no map now/);
    nest.rewrite(map!, "map");
    expect({ holds: one.holds(), changes: one.changes() }).toEqual({ holds: true, changes: 2 });
    // Light enough for the wind is light enough to burn: the fire on the ledge gets there first.
    const ledge = afterBottles();
    const two = unpack(ledge, 1);
    const [coin] = two.pieces;
    ledge.rewrite(coin!, "kite");
    expect(ledge.thing(coin!)).toMatchObject({ word: "ash", where: "ledge" });
    expect(wrong(ledge, 1, two.pieces)).toMatch(/fire gets there before the wind/);
    // H, after the keeper has said why, leads back.
    expect(said(ledge, 1, two.pieces).h).toMatch(/Write over the ash/);
    ledge.rewrite(coin!, "anchor");
    // The par route's first step is no wrong move.
    expect(wrong(ledge, 1, two.pieces)).toBeNull();
    ledge.rewrite(coin!, "coin");
    expect({ holds: two.holds(), changes: two.changes() }).toEqual({ holds: true, changes: 3 });
    // Ash written by hand with the fire gone from the ledge didn't burn, so the keeper doesn't say it did.
    const cold = afterBottles();
    const unlit = unpack(cold, 1);
    const fire = cold.things.find((thing) => thing.where === "ledge" && thing.word === "fire")!;
    cold.rewrite(fire.line, "stone").rewrite(unlit.pieces[0]!, "ash");
    expect(cold.thing(unlit.pieces[0]!)).toMatchObject({ word: "ash", where: "ledge" });
    expect(said(cold, 1, unlit.pieces)).toEqual({
      wrong: null,
      h: expect.stringMatching(/Write over the ash/),
    });
    // Ash written by hand beside the fire didn't burn either: the keeper says what's there, not that it burned.
    const hot = afterBottles();
    const lit = unpack(hot, 1);
    hot.rewrite(lit.pieces[0]!, "ash");
    expect(wrong(hot, 1, lit.pieces)).not.toMatch(/burned/);
  });

  it("goes over par the obvious way on the later crates", () => {
    // With the gull fed, a coin thrown into the strait drifts back. Disguised as a fish it goes up, and costs two.
    const fed = afterBottles();
    const four = unpack(fed, 3);
    const [coin] = four.pieces;
    fed.move(coin!, "pack").move(coin!, "strait-3");
    expect(fed.thing(coin!).where).toBe("islet-shore");
    fed.rewrite(coin!, "fish").move(coin!, "pack").move(coin!, "strait-3").rewrite(coin!, "coin");
    expect({ holds: four.holds(), changes: four.changes() }).toEqual({ holds: true, changes: 2 });
    // With the gate open, the draught blows the embers onto the shelf, and the map burns with them.
    const hearth = afterBottles();
    const five = unpack(hearth, 4);
    hearth.rewrite(five.pieces[0]!, "embers");
    expect(five.pieces.map((line) => hearth.thing(line).word)).toEqual(["ash", "ash"]);
    expect(five.holds()).toBe(false);
    // Embers on the map burn the whole nest, letter and all.
    const nest = afterBottles();
    const six = unpack(nest, 5);
    nest.rewrite(six.pieces[2]!, "embers");
    expect(six.pieces.map((line) => nest.thing(line).word)).toEqual(["ash", "ash", "ash"]);
    expect(six.holds()).toBe(false);
  });

  // Chapter two: each crate's first idea is a chapter one law, and it costs one change over par on either island.
  it("costs one over par for each chapter two crate's first idea", () => {
    const first = (
      index: number,
      idea: (play: Play, pieces: readonly number[]) => void,
      shows: (raft: boolean) => readonly string[],
      recover: (play: Play, pieces: readonly number[]) => void,
    ) => {
      for (const raft of [false, true]) {
        const play = afterBottles(raft);
        const crate = unpack(play, index);
        idea(play, crate.pieces);
        const things = crate.pieces.map((line) => play.island.line(line));
        expect({
          crate: index + 1,
          raft,
          shows: crate.pieces.map((line) => `${play.thing(line).word}@${play.thing(line).where}`),
          holds: crate.holds(),
          // The keeper says why as soon as the island shows it, and H then says how to come back from it.
          said: !!CRATE_LINES[index]!.wrong?.(things, play.island),
          recovery: !!CRATE_LINES[index]!.stuck?.(things, play.island),
        }).toEqual({
          crate: index + 1,
          raft,
          shows: shows(raft),
          holds: false,
          said: true,
          recovery: true,
        });
        recover(play, crate.pieces);
        expect({ crate: index + 1, raft, holds: crate.holds(), changes: crate.changes() }).toEqual({
          crate: index + 1,
          raft,
          holds: true,
          changes: CRATES[index]!.par + 1,
        });
      }
    };
    // The key's way out of a nest: a stone cracks it, and the nest goes with the letter.
    first(
      6,
      (play, [letter]) => play.rewrite(letter!, "stone"),
      (raft) => [raft ? "stone@bay-floor" : "stone@bay", "sticks@beach"],
      (play, [letter, nest]) => play.rewrite(nest!, "nest").rewrite(letter!, "letter"),
    );
    // Out of the nest like crate 1's map, the coin falls first, and the hungry gull takes it.
    first(
      7,
      (play, [, , , nest]) => play.rewrite(nest!, "plank"),
      () => ["coin@ledge", "coin@ledge", "fish@ledge", "plank@beach"],
      (play, [coin]) => play.rewrite(coin!, "anchor").rewrite(coin!, "coin"),
    );
    // Held down like crate 8's coin, but the bread burns beside Gull Rock's fire, and the gull stays hungry.
    first(
      8,
      (play, [coin]) => play.rewrite(coin!, "anchor"),
      () => ["anchor@bay-floor", "coin@ledge", "ash@ledge", "sticks@beach"],
      (play, [coin, , bread]) => play.rewrite(bread!, "fish").rewrite(coin!, "coin"),
    );
    // Out of the nest like crate 1's map, the coin drifts past a fed gull, and the fish goes up to it.
    first(
      9,
      (play, [, , nest]) => play.rewrite(nest!, "plank"),
      () => ["coin@beach", "fish@ledge", "plank@beach", "fish@ledge"],
      (play, [coin, fish, , fed]) =>
        play.rewrite(fed!, "ash").rewrite(fish!, "ash").move(coin!, "pack").move(coin!, "strait-3"),
    );
    // Shiny like crate 4's coin, the key drifts home: the crate's fish has fed the gull.
    first(
      11,
      (play, [torch]) => play.rewrite(torch!, "key").move(torch!, "pack").move(torch!, "bay"),
      () => ["key@beach", "fish@ledge"],
      (play, [torch]) =>
        play
          .rewrite(torch!, "fish")
          .move(torch!, "pack")
          .move(torch!, "bay")
          .rewrite(torch!, "torch"),
    );
  });

  it("says what a chapter two crate's pieces show, not how they got that way", () => {
    // Ash typed over a piece by hand looks like ash a law made. A line that names a cause would be guessing.
    for (let index = CHAPTER; index < CRATES.length; index++)
      for (const piece of CRATES[index]!.pieces.keys()) {
        const play = afterBottles();
        const { pieces } = unpack(play, index);
        play.rewrite(pieces[piece]!, "ash");
        const things = pieces.map((line) => play.island.line(line));
        const lines = CRATE_LINES[index]!;
        for (const said of [lines.wrong?.(things, play.island), lines.stuck?.(things, play.island)])
          expect(`crate ${index + 1}, piece ${piece}: ${said}`).not.toMatch(
            /\b(sank|sunk|burned|burnt|doused|drowned)\b/i,
          );
      }
  });

  it("has crate 10's H read the gull while the coin's out of the nest, on the shore or in hand", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const crate = unpack(play, 9);
      const [coin, fish, nest, fed] = crate.pieces;
      const h = () =>
        CRATE_LINES[9]!.stuck!(
          crate.pieces.map((line) => play.island.line(line)),
          play.island,
        );
      // The first idea: the coin washes home past the fed gull, and the second fish goes up.
      play.rewrite(nest!, "plank");
      expect(h()).toBe(
        "It wants a hungry gull. Write over every fish on the ledge, then throw the coin in.",
      );
      play.move(coin!, "pack");
      expect(h()).toBe(
        "It wants a hungry gull. Write over every fish on the ledge, then throw the coin in.",
      );
      play.rewrite(fed!, "ash").rewrite(fish!, "ash");
      expect(h()).toBe("It's hungry now. Throw the coin in.");
    }
  });

  it("has crate 11's keeper read the island as it is, at every step of every route", () => {
    // [the keeper's line, H's line ahead of the hints] before each step. Null H means the hints are heard: where to
    // look, then the rule.
    const back =
      "Write it as a plank so it rises. Carry it to the strait, make it a lens, and throw it in from the bank.";
    const [start, down, carry, toss, up] = [
      [null, null],
      ["Down on the bay floor. A lens shines, but it's heavy.", back],
      [null, "Take it to the strait. Make it a lens, and throw it in from the bank."],
      [null, "Throw the lens into the strait from the bank."],
      [null, "Up on Gull Rock, out of reach. Write it heavy and it drops back in the bay."],
    ];
    type Step = (play: Play, line: number) => unknown;
    const write =
      (word: string): Step =>
      (play, line) =>
        play.rewrite(line, word);
    const [plank, lens] = [write("plank"), write("lens")];
    const pick: Step = (play, line) => play.move(line, "pack");
    const sink: Step = (play, line) => play.move(line, "strait-1");
    // Out on the causeway or the raft with the lens in hand: a hungry gull takes it, and Gull Rock drops it in the bay.
    const out: Step = (play) => play.settled({ onOpenWater: true });
    const par = [plank, pick, lens, sink];
    for (const raft of [false, true])
      for (const hungry of [false, true]) {
        const routes: readonly (readonly [
          readonly Step[],
          readonly (readonly (string | null)[])[],
          number,
        ])[] = [
          [par, [start, carry, carry, toss], 2],
          // The first idea, and its way back.
          [[lens, ...par], [start, down, carry, carry, toss], 3],
          // Food rises to Gull Rock, out of reach; written heavy, it falls back to the bay floor.
          [[write("fish"), write("anchor"), ...par], [start, up, start, carry, carry, toss], 4],
          [
            [plank, pick, lens, out, ...(hungry ? par : [sink])],
            [start, carry, carry, toss, ...(hungry ? [down, carry, carry, toss] : [toss])],
            hungry ? 4 : 2,
          ],
        ];
        for (const [steps, heard, changes] of routes) {
          const play = afterBottles(raft);
          const crate = unpack(play, 10, hungry);
          const [line] = crate.pieces;
          const said = steps.map((step) => {
            const things = [play.island.line(line!)];
            const lines = CRATE_LINES[10]!;
            const now = [lines.wrong!(things, play.island), lines.stuck!(things, play.island)];
            step(play, line!);
            return now;
          });
          expect({ raft, hungry, said, holds: crate.holds(), changes: crate.changes() }).toEqual({
            raft,
            hungry,
            said: heard,
            holds: true,
            changes,
          });
          // Gull Rock's fire stays lit for crate 12.
          expect(play.island.at("ledge").some((thing) => play.island.is(thing, "hot"))).toBe(true);
        }
      }
  });

  it("stays shut while the gull is hungry, world.json changed a piece, or the landing would act", () => {
    const play = afterBottles();
    const hungry = new Island(
      play.things.filter((thing) => thing.where !== "ledge"),
      play.rules,
    );
    expect(blocked(hungry, CRATES[1]!)).toMatch(/hungry/);
    expect(blocked(hungry, CRATES[0]!)).toBeNull();
    const heavyCoin = new Island(play.things, withFlags({ coin: { heavy: true, art: "coin" } }));
    expect(blocked(heavyCoin, CRATES[1]!)).toMatch(/world\.json/);
    // Fire on the shelf would burn the map as it lands: the crate says where, and waits.
    const fire = { line: 99, word: "fire", where: "shelf", version: 1 };
    expect(blocked(new Island([...play.things, fire], play.rules), CRATES[4]!)).toBe(
      "The crate unpacks onto the shelf, and something there would act on it. Clear it first.",
    );
    expect(blocked(play.island, CRATES[4]!)).toBeNull();
    // A crate that gives the gull something waits for it to be hungry; one that lands its own fish feeds it.
    expect(blocked(play.island, CRATES[7]!)).toMatch(/gull's fed/);
    expect(blocked(hungry, CRATES[7]!)).toBeNull();
    // A shut crate on land asks for nothing until it can open.
    const row: Opened = {
      crate: 2,
      line: 99,
      since: null,
      pieces: [],
      lines: null,
      fair: true,
      world: "w",
    };
    const box = { line: 99, word: "crate", where: "beacon", version: 1 };
    const shut = crates(new Island([...hungry.things, box], play.rules), [row], true, "w");
    expect(shut).toMatchObject({
      next: null,
      carried: false,
      blocked: expect.stringMatching(/hungry/),
    });
    // In hand, the card says where it opens, as the keeper does.
    const held = crates(new Island([{ ...box, where: "pack" }], play.rules), [row], true, "w");
    expect(held).toMatchObject({ next: null, carried: true });
    // Opened, a changed world.json forfeits its mark before anything else.
    const open = { ...row, since: 0, pieces: [100] };
    expect(crates(new Island([box], play.rules), [open], true, "x").next).toEqual({
      op: "forfeit",
      crate: 2,
    });
    // Kept, its pieces wait on the map for the keep's beat, then go, and only then does the next crate come. A line
    // deleted from the table doesn't hold it up.
    const kept = { ...open, lines: 1 };
    const piece = { line: 100, word: "map", where: "beach", version: 2 };
    const after = (things: (typeof piece)[]) =>
      crates(new Island(things, play.rules), [kept], true, "w").next;
    expect(after([piece])).toEqual({ op: "stow", crate: 2 });
    expect(after([{ ...piece, where: "kept" }])).toEqual({ op: "tide", crate: 2 });
    expect(after([])).toEqual({ op: "tide", crate: 2 });
    // The last crate's fish goes like any piece, so a load that finds it out plays the ending it missed. Its torch
    // stays lit on Gull Rock, for the west light to answer.
    const season = CRATES.map((_, index) => ({
      ...kept,
      crate: index + 1,
      pieces: index === CRATES.length - 1 ? [100, 101] : [],
    }));
    const torch = { ...piece, word: "fire", where: "ledge" };
    const fish = { ...piece, line: 101, word: "fish", where: "ledge" };
    const ending = (things: (typeof piece)[]) =>
      crates(new Island(things, play.rules), season, true, "w").next;
    expect(ending([torch, fish])).toEqual({ op: "stow", crate: CRATES.length });
    expect(ending([torch, { ...fish, where: "kept" }])).toBeNull();
    expect(blocked(play.island, CRATES[10]!)).toBeNull();
    expect(blocked(hungry, CRATES[10]!)).toBeNull();
  });
});

describe("Workshop Island crates from work", () => {
  const page = (id: number, first = false) => ({ id, kind: "page", by: "person", first }) as const;
  const on = (...ids: number[]): Heard => ({ on: true, arrivals: ids.map((id) => page(id)) });

  // The host's work summary as app-kit describes it: a read marks seen every id up to after, but never past the
  // highest it has handed out, and returns the rest.
  function summary(ids: number[]) {
    let waiting = [...ids];
    let handed = 0;
    return {
      read(after: number): Heard {
        const seen = Math.min(after, handed);
        waiting = waiting.filter((id) => id > seen);
        const arrivals = waiting.filter((id) => id > after);
        handed = Math.max(handed, ...arrivals);
        return on(...arrivals);
      },
      get waiting() {
        return waiting;
      },
    };
  }

  // The island's loop between keeps: look, then bring a crate for the oldest arrival and mark it seen, unless it
  // stops between the tide and the mark.
  function morning(brought: number, host: ReturnType<typeof summary>, crash = false) {
    const tide = workTide(brought, false, host.read(0));
    if (tide.do !== "bring") return { brought, tide };
    if (!crash) host.read(tide.arrival.id);
    return { brought: brought + 1, tide };
  }

  it("brings chapter one back to back, and asks nothing of work", () => {
    for (let brought = 0; brought < CHAPTER; brought++)
      expect(workTide(brought, false, null)).toEqual({ do: "tide" });
  });

  it("waits for a second off before it offers the switch", () => {
    expect(workTide(6, false, null)).toEqual({ do: "look", crate: 7 });
    expect(workTide(6, false, { on: false, looks: 1 })).toEqual({ do: "look", crate: 7 });
    expect(workTide(6, false, { on: false, looks: 2 })).toEqual({ do: "switch", crate: 7 });
    // Off once, then on: no switch, and the crate waits for work.
    expect(workTide(6, false, on())).toEqual({ do: "wait", crate: 7 });
  });

  it("brings one crate for each arrival, in season order, oldest arrival first", () => {
    expect(workTide(6, false, on(4))).toEqual({ do: "bring", crate: 7, arrival: page(4) });
    const host = summary([1, 2, 3]);
    let brought = 6;
    for (const crate of [7, 8, 9]) {
      const next = morning(brought, host);
      expect(next.tide).toMatchObject({ do: "bring", crate, arrival: { id: crate - 6 } });
      brought = next.brought;
      // While the crate is in, the rest wait offshore and nothing more comes.
      expect(workTide(brought, true, host.read(0))).toEqual({ do: "in" });
    }
    expect(host.waiting).toEqual([]);
    expect(morning(brought, host).tide).toEqual({ do: "wait", crate: 10 });
  });

  it("leaves arrivals alone for a crate the table brought", () => {
    const host = summary([1]);
    // The table's tide brings crate 7 with no arrival: the island sees a crate in, and marks nothing seen.
    expect(workTide(7, true, host.read(0))).toEqual({ do: "in" });
    expect(host.waiting).toEqual([1]);
    expect(morning(7, host).tide).toMatchObject({ do: "bring", crate: 8, arrival: { id: 1 } });
  });

  it("loses nothing when it stops between the tide and marking the arrival seen", () => {
    const host = summary([1, 2]);
    const crashed = morning(6, host, true);
    expect(crashed.brought).toBe(7);
    expect(host.waiting).toEqual([1, 2]);
    // The arrival that brought crate 7 brings crate 8 too: one crate more, and the second arrival still waits.
    expect(morning(7, host).tide).toMatchObject({ do: "bring", crate: 8, arrival: { id: 1 } });
    expect(host.waiting).toEqual([2]);
  });

  it("brings the last crate, marks its arrival seen, and stops", () => {
    const host = summary([7, 8]);
    const last = morning(CRATES.length - 1, host);
    expect(last.tide).toMatchObject({ do: "bring", crate: CRATES.length, arrival: { id: 7 } });
    expect(host.waiting).toEqual([8]);
    expect(workTide(CRATES.length, false, host.read(0))).toEqual({ do: "done" });
  });

  it("says what brought a crate, and why one hasn't come, in the keeper's short lines", () => {
    expect(broughtBy(page(1))).toBe("A page you wrote brought this one in.");
    expect(broughtBy({ id: 2, kind: "app", by: "agent", first: true })).toBe(
      "An app your agent approved brought this one in. That's a first.",
    );
    const lines = [
      ...workWaits(7, true),
      ...workWaits(12, false),
      ...WORK_HANDOVER,
      ...WORK_ELSEWHERE,
      ...(["page", "app"] as const).flatMap((kind) =>
        (["person", "agent"] as const).map((by) => broughtBy({ id: 1, kind, by, first: true })),
      ),
    ];
    for (const line of lines) expect(line.length).toBeLessThan(90);
    expect(workWaits(7, true).join(" ")).toContain("this workspace");
  });
});

// The fish on Gull Rock that keeps the gull fed after the bottles.
function gullsFish(play: Play): number {
  return play.things.find((thing) => thing.where === "ledge" && thing.word === "fish")!.line;
}

// operations.js on a real SQLite ledger, the way the host runs it for the app and for Things. Edit changes the source
// first, for a test that needs more crates than ship.
function ledger(edit: (source: string) => string = (source) => source) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(here, "schema.sql"), "utf8"));
  const sandbox: { operations?: Record<string, (ctx: unknown, input: unknown) => unknown> } = {};
  runInNewContext(edit(readFileSync(join(here, "operations.js"), "utf8")), sandbox);
  const ctx = {
    caller: { kind: "owner" },
    requestId: "request",
    files: { attach() {} },
    db: {
      query: (sql: string, params: unknown[]) => db.prepare(sql).all(...(params as never[])),
      execute: (sql: string, params: unknown[]) => db.prepare(sql).run(...(params as never[])),
    },
    refuse(code: string, message: string): never {
      throw Object.assign(new Error(message), { code });
    },
  };
  const call = (op: string, input: unknown) => sandbox.operations![op]!(ctx, input);
  const one = (sql: string) => db.prepare(sql).get() as Record<string, number>;
  // Every bottle read, and by then the key and the nest are long gone from Gull Rock, the embers have left the
  // hearth, and a fish on the rock feeds the gull.
  const readBottles = () => {
    const read = db.prepare(
      'INSERT INTO "bottles" ("bottle","line","since","stood","lines") VALUES (?,?,?,?,?)',
    );
    for (let bottle = 1; bottle <= 5; bottle++) read.run(bottle, 100 + bottle, 0, "", 2);
    db.exec(`UPDATE "things" SET "place"='shelf' WHERE "place"='nest'`);
    db.exec(`UPDATE "things" SET "place"='beach' WHERE "line"=9`);
    db.exec(`UPDATE "things" SET "word"='fish', "place"='ledge' WHERE "line"=3`);
  };
  // The crates before `crate`, kept, so the next tide brings it.
  const skipTo = (crate: number) => {
    for (let each = 1; each < crate; each++)
      db.prepare('INSERT INTO "crates" ("crate","line","since","lines") VALUES (?,?,0,0)').run(
        each,
        900 + each,
      );
  };
  const changes = () =>
    one(
      'SELECT SUM("_record_version") - (SELECT "since" FROM "crates" WHERE "lines" IS NULL) AS n FROM "things"',
    ).n;
  const fair = () => one('SELECT "fair" FROM "crates" WHERE "lines" IS NULL').fair;
  const version = (line: number) =>
    one(`SELECT "_record_version" AS v FROM "things" WHERE "line"=${line}`).v!;
  const place = (line: number) =>
    (db.prepare('SELECT "place" FROM "things" WHERE "line"=?').get(line) as { place: string })
      .place;
  const move = (line: number, to: string) =>
    call("move", { line, version: version(line), from: place(line), to });
  // A shore crate carried up onto the barrel and opened.
  const open = (crate: number) => {
    const { line } = call("tide", { crate }) as { line: number };
    move(line, "pack");
    move(line, "barrel");
    const { pieces } = call("unpack", { crate, line, world: "w" }) as { pieces: string };
    return pieces.split(" ").map(Number);
  };
  return { db, call, one, readBottles, skipTo, changes, fair, version, place, move, open };
}

describe("Workshop Island crates in the ledger", () => {
  const WORD_FIELD = "2257a409-09a6-54f4-88a0-74069dae9a13";
  const refused = (run: () => unknown, code: string) =>
    expect(run).toThrow(expect.objectContaining({ code }));
  const rewriter =
    (call: (op: string, input: unknown) => unknown, version: (line: number) => number) =>
    (id: number, word: string, law?: unknown) =>
      call("rewrite", {
        id,
        expectedVersion: version(id),
        values: { [WORD_FIELD]: word },
        ...(law !== undefined ? { law } : {}),
      });

  it("comes after the bottles, counts from its own pieces, and leaves the bottles alone", () => {
    const { db, call, readBottles, changes, move } = ledger();
    refused(() => call("tide", { crate: 1 }), "bottles_unread");
    readBottles();
    const bottles = () => db.prepare('SELECT * FROM "bottles"').all();
    const before = bottles();
    refused(() => call("empty", { bottle: 5, line: 105, version: 1 }), "stale_record");
    refused(() => call("tide", { crate: 2 }), "stale_record");
    expect(call("tide", { crate: 1 })).toEqual({ crate: 1, line: 15 });
    refused(() => call("tide", { crate: 2 }), "crate_out");
    refused(() => call("unpack", { crate: 1, line: 15, world: "w" }), "invalid_input");
    move(15, "pack");
    move(15, "hearth");
    expect(call("unpack", { crate: 1, line: 15, world: "w" })).toEqual({
      crate: 1,
      pieces: "16 17",
    });
    expect(changes()).toBe(0);
    expect(bottles()).toEqual(before);
  });

  it("keeps a crate only when its whole goal holds, words and places", () => {
    const { call, readBottles, version, move, open } = ledger();
    readBottles();
    const rewrite = rewriter(call, version);
    const [, map] = open(1);
    // Fallen into the bay, the map isn't home yet.
    move(map!, "bay");
    refused(() => call("keep", { crate: 1 }), "invalid_input");
    // On the beach but no longer a map.
    move(map!, "beach");
    rewrite(map!, "coin");
    refused(() => call("keep", { crate: 1 }), "invalid_input");
    // Any way of writing map that the island reads as one.
    rewrite(map!, "The old chart!");
    expect(call("keep", { crate: 1 })).toEqual({ crate: 1, lines: 2 });
  });

  it("keeps crate 8 with either coin home and the other with the gull", () => {
    const { db, call, one, readBottles, skipTo, open } = ledger();
    readBottles();
    skipTo(8);
    const food = one(`SELECT "line" FROM "things" WHERE "place"='ledge' AND "word"='fish'`).line;
    db.exec(`UPDATE "things" SET "word"='ash' WHERE "line"=${food}`);
    const [first, second] = open(8);
    // Where the laws leave them when the second coin is the one held down.
    db.exec(`UPDATE "things" SET "place"='ledge' WHERE "line"=${first}`);
    db.exec(`UPDATE "things" SET "place"='beach' WHERE "line"=${second}`);
    expect(call("keep", { crate: 8 })).toMatchObject({ crate: 8 });
  });

  it("frees a law's rewrite only where that law would make it", () => {
    const { db, call, readBottles, changes, version, move, open } = ledger();
    readBottles();
    const rewrite = rewriter(call, version);
    const [nest, map] = open(1);
    // Nothing hot in the nest: fire wouldn't burn the map, so ash there is the person's change.
    rewrite(map!, "ash", "fire");
    expect(changes()).toBe(1);
    // A name that isn't a law, or one that writes another word, counts the same.
    rewrite(map!, "map", "visitor");
    rewrite(map!, "coin", "fire");
    expect(changes()).toBe(3);
    refused(() => rewrite(map!, "map", 7), "invalid_input");
    // With embers beside them, fire takes the lowest-numbered thing that burns first: the nest, not the map.
    rewrite(map!, "map");
    db.exec(`UPDATE "things" SET "place"='nest' WHERE "line"=9`);
    rewrite(map!, "ash", "fire");
    expect(changes()).toBe(5);
    rewrite(nest!, "ash", "fire");
    expect(changes()).toBe(5);
    // With no nest left, the nest law drops what's there before fire takes anything more.
    rewrite(map!, "map");
    rewrite(map!, "ash", "fire");
    expect(changes()).toBe(7);
    // Embers go out by themselves only where nothing is left to burn: not in the hearth.
    db.exec(`UPDATE "things" SET "place"='beach' WHERE "line"=9`);
    rewrite(9, "ash", "out");
    expect(changes()).toBe(7);
    rewrite(9, "embers");
    move(9, "pack");
    move(9, "hearth");
    rewrite(9, "ash", "out");
    expect(changes()).toBe(9);
    // Doused only in water, and the nest breaks only under something heavy.
    rewrite(9, "embers");
    move(9, "pack");
    move(9, "bay");
    rewrite(9, "ash", "doused");
    expect(changes()).toBe(10);
    db.exec(`UPDATE "things" SET "word"='nest' WHERE "line"=${nest}`);
    rewrite(nest!, "sticks", "high");
    expect(changes()).toBe(11);
  });

  it("frees fire only on the thing it would take next, not the nest under crate 6's letter", () => {
    const { call, readBottles, skipTo, changes, version, open } = ledger();
    readBottles();
    skipTo(6);
    const rewrite = rewriter(call, version);
    const [letter, nest, map] = open(6);
    rewrite(map!, "embers");
    // Fire would take the letter first: the nest to ash is the person's change.
    rewrite(nest!, "ash", "fire");
    expect(changes()).toBe(2);
    // Written back, the fire takes them in its own order, and neither counts.
    rewrite(nest!, "nest");
    rewrite(letter!, "ash", "fire");
    rewrite(nest!, "ash", "fire");
    expect(changes()).toBe(3);
  });

  it("costs the mark for a move no hand or law could make, and nothing for one they could", () => {
    const { call, readBottles, fair, move, open } = ledger();
    readBottles();
    const [, map] = open(1);
    // Off the nest into the bay, the current to the beach, then hands: all moves the island makes itself.
    move(map!, "bay");
    move(map!, "beach");
    move(map!, "pack");
    move(map!, "bay");
    move(map!, "beach");
    // The visitor walks anywhere.
    call("move", { line: 1, version: 1, from: "south", to: "yard" });
    expect(fair()).toBe(1);
    // Straight from the beach to the lamp, with empty hands: only an edit does that.
    move(map!, "lamp");
    expect(fair()).toBe(0);
    move(map!, "pack");
    move(map!, "beach");
    expect(call("keep", { crate: 1 })).toEqual({ crate: 1, lines: 0 });
  });

  it("fits a season of 25 crates in the ledger by reusing kept lines", () => {
    // Ship 25 crates by repeating the twelve.
    const { db, call, one, readBottles, open } = ledger((source) =>
      source.replace(
        'const KEPT = "kept";',
        `const KEPT = "kept";
        for (let crate = 12; crate < 25; crate++) {
          PIECES.push(PIECES[crate % 12]);
          GOALS.push(GOALS[crate % 12]);
          GULL.push(GULL[crate % 12]);
        }`,
      ),
    );
    readBottles();
    const start = one('SELECT COUNT(*) AS n FROM "things"').n!;
    const most = Math.max(...CRATES.map((crate) => crate.pieces.length)) + 1;
    for (let crate = 1; crate <= 25; crate++) {
      // The fish on the rock feeds the gull, or it's gone for a crate that wants it hungry.
      const hungry = CRATES[(crate - 1) % 12]!.gull === "hungry";
      db.exec(`UPDATE "things" SET "word"='${hungry ? "ash" : "fish"}' WHERE "line"=3`);
      const pieces = open(crate);
      // Each goal met by an edit; the ledger is what's measured here, not the play.
      for (const [index, name, area] of CRATES[(crate - 1) % 12]!.goal) {
        const where = AREAS[area]?.[0];
        db.prepare(`UPDATE "things" SET "word"=?${where ? ',"place"=?' : ""} WHERE "line"=?`).run(
          ...[name, ...(where ? [where] : []), pieces[index]!],
        );
      }
      call("keep", { crate });
      expect(one('SELECT COUNT(*) AS n FROM "things"').n).toBeLessThanOrEqual(start + most);
    }
    // Under the write cap with room to spare, and well under the app's 100-row reads.
    expect(one('SELECT COUNT(*) AS n FROM "things"').n).toBeLessThanOrEqual(start + most);
    expect(afterBottles().things.length + most).toBeLessThan(50);
    expect(one('SELECT COUNT(*) AS n FROM "crates"').n).toBe(25);
    // A tide stows the crate before it, and the last crate's pieces stay where they were solved.
    expect(one(`SELECT COUNT(*) AS n FROM "things" WHERE "place"='kept'`).n).toBe(
      most - CRATES[24 % 6]!.pieces.length,
    );
  });

  it("stows crate 12 but its torch, which the next tide takes", () => {
    const { db, call, readBottles, skipTo, open, place } = ledger((source) =>
      source.replace(
        'const KEPT = "kept";',
        'const KEPT = "kept"; PIECES.push(PIECES[0]); GOALS.push(GOALS[0]); GULL.push(GULL[0]);',
      ),
    );
    readBottles();
    skipTo(12);
    const [torch, fish] = open(12);
    db.exec(`UPDATE "things" SET "word"='fire', "place"='ledge' WHERE "line"=${torch}`);
    call("keep", { crate: 12 });
    expect(call("stow", { crate: 12 })).toEqual({ crate: 12 });
    expect([place(torch!), place(fish!)]).toEqual(["ledge", "kept"]);
    call("tide", { crate: 13 });
    expect(place(torch!)).toBe("kept");
  });

  it("forfeits from the app, and the next crate reuses the last one's lines", () => {
    const { call, one, readBottles, fair, move, open, place } = ledger();
    readBottles();
    const [, map] = open(1);
    call("forfeit", { crate: 1 });
    expect(fair()).toBe(0);
    move(map!, "bay");
    move(map!, "beach");
    expect(call("keep", { crate: 1 })).toEqual({ crate: 1, lines: 0 });
    expect(one('SELECT "fair", "lines" FROM "crates"')).toEqual({ fair: 0, lines: 0 });
    refused(() => call("forfeit", { crate: 1 }), "stale_record");
    // The box goes off the map; the map stays on the beach for the keep's beat, until the app stows the last crate kept.
    expect([place(15), place(map!)]).toEqual(["kept", "beach"]);
    refused(() => call("stow", { crate: 2 }), "stale_record");
    expect(call("stow", { crate: 1 })).toEqual({ crate: 1 });
    expect(place(map!)).toBe("kept");
    // Crate 2's box takes the lowest line, and nothing is stowed while it's in.
    expect(call("tide", { crate: 2 })).toEqual({ crate: 2, line: 15 });
    refused(() => call("stow", { crate: 1 }), "crate_out");
  });

  it("opens a crate only when blocked in crates.ts would, before it writes a piece", () => {
    const { db, call, one, readBottles, skipTo, move, version } = ledger();
    readBottles();
    skipTo(2);
    const lines = () => one('SELECT COUNT(*) AS n FROM "things"').n;
    const { line } = call("tide", { crate: 2 }) as { line: number };
    move(line, "pack");
    move(line, "barrel");
    const unpack = () => call("unpack", { crate: 2, line, world: "w" });
    const before = lines();
    // Rewritten to a word the island doesn't read as a crate, it stays shut.
    rewriter(call, version)(line, "Box");
    refused(unpack, "not_a_crate");
    // A hungry gull would take the coin.
    rewriter(call, version)(line, "Crate");
    db.exec(`UPDATE "things" SET "place"='shelf' WHERE "line"=3`);
    refused(unpack, "gull_hungry");
    // Fed again, and read the game's way, "Crate" is a crate.
    db.exec(`UPDATE "things" SET "place"='ledge' WHERE "line"=3`);
    expect(lines()).toBe(before);
    expect(unpack()).toMatchObject({ crate: 2 });
  });

  it("won't land crate 5 on a shelf with fire on it, or in a taken nest", () => {
    const { db, call, one, readBottles, skipTo, move } = ledger();
    readBottles();
    skipTo(5);
    const lines = () => one('SELECT COUNT(*) AS n FROM "things"').n;
    const { line } = call("tide", { crate: 5 }) as { line: number };
    move(line, "pack");
    move(line, "barrel");
    const unpack = () => call("unpack", { crate: 5, line, world: "w" });
    db.exec(`UPDATE "things" SET "place"='shelf' WHERE "line"=9`);
    const before = lines();
    refused(unpack, "landing_acts");
    expect(lines()).toBe(before);
    db.exec(`UPDATE "things" SET "place"='beach' WHERE "line"=9`);
    expect(unpack()).toMatchObject({ crate: 5 });
    // Crate 6 wants the nest.
    const nest = ledger();
    nest.readBottles();
    nest.skipTo(6);
    const six = nest.call("tide", { crate: 6 }) as { line: number };
    nest.move(six.line, "pack");
    nest.move(six.line, "barrel");
    nest.db.exec(`UPDATE "things" SET "place"='nest' WHERE "line"=2`);
    refused(() => nest.call("unpack", { crate: 6, line: six.line, world: "w" }), "nest_taken");
  });
});

describe("the opening scene", () => {
  it("draws the rows schema.sql starts the island with, seen from the south landing", () => {
    expect(OPENING).toEqual(seeds());
    const scene = openingScene(world);
    expect(scene.camera).toEqual({ x: 200, y: 440 });
    expect(scene.island.current).toBe(new Island(seeds(), world).current);
  });

  // Play's picture of this scene in the desktop app must sit where the frame loop then draws it: index.tsx's scale and
  // canvas size for a box, and render.ts's own corner for the opening camera.
  const sizes = [
    [320, 240],
    [600, 420],
    [912, 644],
    [1072, 724],
    [1118, 791],
    [1500, 900],
    [2400, 1500],
  ] as const;
  for (const dpr of [1, 1.25, 1.5, 2]) {
    it.each(sizes)(`lies where the island draws it at ${dpr}x in a %ix%i box`, (width, height) => {
      const scale = Math.max(
        1,
        Math.round(Math.max(2, Math.min(4, Math.floor(width / 300))) * dpr),
      );
      const canvas = { width: Math.round(width * dpr), height: Math.round(height * dpr) };
      const camera = openingScene(world).camera;
      const corner = worldPoint(0, 0, { camera, scale }, canvas as HTMLCanvasElement);
      expect(islandView(width, height, dpr)).toEqual({ scale, left: corner.x, top: corner.y });
    });
  }
});
