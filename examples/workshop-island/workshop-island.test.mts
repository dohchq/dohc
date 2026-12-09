import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bakedWaterLights, pennant, waterBase, wren } from "./game/art.ts";
import { makeNoise } from "./game/audio.ts";
import { ANSWERED, EMPTY, MESSAGES, bottles, type Logged } from "./game/bottles.ts";
import {
  AREAS,
  CHAPTER,
  CRATES,
  alike,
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
  causeOf,
  crateHint,
  enqueue,
  hintsFor,
  meant,
  noticeChange,
  stepReaction,
  workWaits,
} from "./game/keeper.ts";
import { nextReaction, settle } from "./game/laws.ts";
import { OPENING, openingScene } from "./game/opening.ts";
import { Pace } from "./game/pace.ts";
import { draw, restLight, worldPoint } from "./game/render.ts";
import { islandView } from "../../apps/desktop/src/renderer/islandView.ts";
import {
  LANDINGS,
  SPOT_TILES,
  TILE,
  findPath,
  regionAt,
  type Ground,
  type Tile,
} from "./game/map.ts";
import { Island } from "./game/progress.ts";
import { Scene } from "./game/scene.ts";
import { applyWrite, ON_LAND, type PlayerState, type Thing, type Write } from "./game/types.ts";
import {
  ALIASES,
  FLAGS,
  LINES,
  SPOTS,
  canBurnAt,
  isShore,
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

  it("labels the water you face with where a thrown thing will land", () => {
    const label = (word: string) => {
      const things = seeds().map((thing) =>
        thing.line === LINES.visitor
          ? { ...thing, where: "yard" }
          : thing.line === LINES.map
            ? { ...thing, word, where: "pack" }
            : thing,
      );
      const game = new Game(things, world, { send: async () => {}, read: async () => things });
      game.update(0, 16);
      game.visitor.tile = { ...SPOT_TILES["north-shore"] };
      game.visitor.facing = "up";
      return game.dropAt()?.text;
    };
    expect([label("map"), label("stone")]).toEqual(["islet shore", "strait floor"]);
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
function unpack(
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
function search(play: Play, index: number, pieces: readonly number[], most: number) {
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

// What the keeper says of an open crate, as the app asks: the line for a piece its lid doesn't mean first, then the
// crate's own, with the laws that acted on its pieces since the person's last change.
function keeperSays(play: Play, index: number, pieces: readonly number[]) {
  const things = pieces.map((line) => play.island.line(line));
  const lines = CRATE_LINES[index]!;
  const last = play.lines.map((write) => write.law).lastIndexOf("visitor");
  const laws = new Set(
    play.lines
      .slice(last)
      .filter((write) => pieces.includes(write.line))
      .map((write) => write.law),
  );
  const own = meant(index + 1, things, play.island);
  return {
    wrong: own ?? lines.wrong?.(things, play.island, laws) ?? null,
    stuck: own ?? lines.stuck?.(things, play.island) ?? null,
    hints: hintsFor(index + 1, things, play.island),
  };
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
    // Chapter three.
    // Raised as a plank, it floats home past Gull Rock; a fish once it's on the beach.
    (play, [anchor]) => play.rewrite(anchor!, "plank").rewrite(anchor!, "fish"),
    // No nest, no perch: the map floats home, and sinks in the strait as a lens.
    (play, [map, nest]) =>
      play.rewrite(nest!, "plank").move(map!, "pack").rewrite(map!, "lens").move(map!, "strait-1"),
    // A fish where the bread was feeds the gull between the coin and the compass, and doesn't burn.
    (play, [, bread, , nest]) => play.rewrite(bread!, "fish").rewrite(nest!, "plank"),
    // Raised as food, it goes up to Gull Rock; a lantern once it's there.
    (play, [crab]) => play.rewrite(crab!, "fish").rewrite(crab!, "lantern"),
    // No nest, no perch: the bottle and the plank float home. The bottle goes on the shelf as a map, and with the key
    // in hand there's no draught, so the plank stays in the hearth as embers.
    (play, [bottle, nest]) =>
      play
        .rewrite(nest!, "plank")
        .move(bottle!, "pack")
        .move(bottle!, "shelf")
        .rewrite(bottle!, "map")
        .move(nest!, "pack")
        .move(nest!, "hearth")
        .move(LINES.key, "pack")
        .move(LINES.key, "north-shore")
        .rewrite(nest!, "embers"),
    // Gull Rock's fire out, the map goes up as food and comes back a map. Opened with the fire out already, it skips
    // that change: crate 15's way made it.
    (play, [map]) => {
      if (play.island.at("ledge").some((thing) => play.island.is(thing, "hot")))
        play.rewrite(rockFire(play), "lantern");
      play.rewrite(map!, "fish").move(map!, "pack").move(map!, "bay").rewrite(map!, "map");
    },
    // Chapter four.
    // A plank, the crab rises and drifts to the islet. The way in is the open gate, and its draught blows the embers
    // to the shelf, where they go out. The plank goes in the hearth as a fish, the ash back beside it, and with the key
    // off the gate it's embers again.
    (play, [crab, embers]) =>
      play
        .rewrite(crab!, "plank")
        .move(LINES.key, "pack")
        .move(LINES.key, "gate")
        .move(crab!, "pack")
        .move(crab!, "hearth")
        .rewrite(crab!, "fish")
        .move(embers!, "pack")
        .move(embers!, "hearth")
        .move(LINES.key, "pack")
        .move(LINES.key, "north-shore")
        .rewrite(embers!, "embers"),
    // Heavy in the nest, the map breaks it and sinks; the sticks float home and are a nest again there, and the anchor
    // rises home as a map.
    (play, [map, nest, anchor]) =>
      play.rewrite(map!, "anchor").rewrite(nest!, "nest").rewrite(anchor!, "map"),
    // Food, the crab goes up to Gull Rock from the strait; heavy, it falls in the bay and sinks.
    (play, [crab]) => play.rewrite(crab!, "fish").rewrite(crab!, "anchor"),
    // The helper's lens, a map again, rises and floats home, and the nest it broke is a nest again: two Undo edits in
    // History, or the words typed.
    (play, [map, nest]) => play.rewrite(map!, "map").rewrite(nest!, "nest"),
    // A coin while the gull's hungry goes up; the crab as a fish feeds it, so the other coin comes home.
    (play, [lens, crab, other]) =>
      play.rewrite(lens!, "coin").rewrite(crab!, "fish").rewrite(other!, "coin"),
    // The fish falls first and feeds the gull, so the coin passes home; the lens sinks, and the sticks come home.
    (play, [bottle, , map, nest]) =>
      play.rewrite(bottle!, "fish").rewrite(map!, "lens").rewrite(nest!, "nest"),
  ];

  it("keeps each crate's pieces and goal in step with operations.js", () => {
    const source = readFileSync(join(here, "operations.js"), "utf8");
    const listed = (name: string) =>
      new Function(
        `return ${source.match(new RegExp(`const ${name} = ([\\[{][\\s\\S]*?[\\]}]);\\n`))![1]}`,
      )();
    const numbered = <T,>(of: (crate: Crate) => T | undefined) =>
      Object.fromEntries(
        CRATES.flatMap((crate, index) => (of(crate) === undefined ? [] : [[index + 1, of(crate)]])),
      );
    const gull = (gull: string) =>
      CRATES.flatMap((crate, index) => (crate.gull === gull ? [index + 1] : []));
    expect(listed("PIECES")).toEqual(
      CRATES.map((crate) => crate.pieces.map(([word, where]) => [word, where])),
    );
    expect(listed("GOALS")).toEqual(CRATES.map((crate) => crate.goal));
    expect(listed("GULL")).toEqual({ fed: gull("fed"), hungry: gull("hungry") });
    expect(listed("LIT")).toEqual(CRATES.flatMap((crate, index) => (crate.lit ? [index + 1] : [])));
    expect(listed("LOOSE")).toEqual(numbered((crate) => crate.loose));
    expect(listed("REPACKED")).toEqual(
      numbered((crate) =>
        crate.packed?.map(([piece, word]) => [piece, crate.pieces[piece]![0], word]),
      ),
    );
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
    // Gull Rock's fire out, the bread feeds the gull where it falls.
    [15, (play, [, , , nest]) => play.rewrite(rockFire(play), "lantern").rewrite(nest!, "plank")],
    // Embers, the compass burns the bread and the nest, and goes out in the bay; the coin falls to a hungry gull.
    [15, (play, [, , compass]) => play.rewrite(compass!, "embers").rewrite(compass!, "compass")],
    // Embers, the map burns the nest out from under itself and goes out in the bay; its ash floats home.
    [
      14,
      (play, [map]) =>
        play
          .rewrite(map!, "embers")
          .move(map!, "pack")
          .rewrite(map!, "lens")
          .move(map!, "strait-1"),
    ],
    // Embers, the nest goes out with nothing to burn but itself; its ash and the bottle float home.
    [
      17,
      (play, [bottle, nest]) =>
        play
          .rewrite(nest!, "embers")
          .move(bottle!, "pack")
          .move(bottle!, "shelf")
          .rewrite(bottle!, "map")
          .move(nest!, "pack")
          .move(nest!, "hearth")
          .move(LINES.key, "pack")
          .move(LINES.key, "north-shore")
          .rewrite(nest!, "embers"),
    ],
  ];
  // Routes at par only while the gull is hungry.
  const hungryOnly: readonly (readonly [
    crate: number,
    (play: Play, pieces: readonly number[]) => void,
  ])[] = [
    // A hungry gull takes shiny things off the water: the crab rises as a coin, and is a lantern once it's up.
    [16, (play, [crab]) => play.rewrite(crab!, "coin").rewrite(crab!, "lantern")],
  ];
  // Every island a crate can land on: either way across the strait, for a crate that takes the gull either way, fed
  // or hungry, and for one that doesn't wait for Gull Rock's fire, with it lit or out.
  const islands = CRATES.flatMap((crate, index) =>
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
  const parOf = (index: number, fireOut: boolean) =>
    CRATES[index]!.par - (index === 17 && fireOut ? 1 : 0);

  it("solves each crate at par from the island the bottles leave", () => {
    for (const { index, raft, hungry, fireOut } of islands)
      for (const [other, route] of [
        routes[index]!,
        ...others.filter(([n]) => n === index + 1).map(([, r]) => r),
        ...hungryOnly.filter(([n]) => hungry && n === index + 1).map(([, r]) => r),
      ].entries()) {
        const play = afterBottles(raft);
        const { pieces, changes, holds } = unpack(play, index, hungry, fireOut);
        expect(holds()).toBe(false);
        route(play, pieces);
        expect({
          crate: index + 1,
          other,
          raft,
          hungry,
          fireOut,
          holds: holds(),
          changes: changes(),
        }).toEqual({
          crate: index + 1,
          other,
          raft,
          hungry,
          fireOut,
          holds: true,
          changes: parOf(index, fireOut),
        });
      }
  });

  it("finds nothing under par", { timeout: 1_800_000 }, () => {
    for (const { index, raft, hungry, fireOut } of islands) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, index, hungry, fireOut);
      // The routes above reach par. Below it, nothing does.
      const path = search(play, index, pieces, parOf(index, fireOut) - 1);
      expect({ crate: index + 1, raft, hungry, fireOut, path }).toEqual({
        crate: index + 1,
        raft,
        hungry,
        fireOut,
        path: null,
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

  // Chapter three: each first idea is a route from chapters one and two, and the second law in its chain undoes it.
  it("goes over par on each chapter three crate's first idea, says why, and comes back", () => {
    const first = (
      index: number,
      idea: (play: Play, pieces: readonly number[]) => void,
      shows: readonly string[],
      recover: (play: Play, pieces: readonly number[], raft: boolean) => void,
      costs: number | readonly [floating: number, raft: number],
    ) => {
      for (const raft of [false, true]) {
        const over = typeof costs === "number" ? costs : costs[+raft]!;
        const play = afterBottles(raft);
        const crate = unpack(play, index);
        idea(play, crate.pieces);
        const keeper = keeperSays(play, index, crate.pieces);
        // Nothing from here keeps at par, even with all the supply a player could have.
        const left = CRATES[index]!.par - crate.changes();
        expect({
          crate: index + 1,
          raft,
          shows: crate.pieces.map((line) => `${play.thing(line).word}@${play.thing(line).where}`),
          holds: crate.holds(),
          said: !!keeper.wrong,
          recovery: !!keeper.stuck,
          under: left < 0 ? null : search(play, index, crate.pieces, left),
        }).toEqual({
          crate: index + 1,
          raft,
          shows,
          holds: false,
          said: true,
          recovery: true,
          under: null,
        });
        recover(play, crate.pieces, raft);
        expect({ crate: index + 1, raft, holds: crate.holds(), changes: crate.changes() }).toEqual({
          crate: index + 1,
          raft,
          holds: true,
          changes: CRATES[index]!.par + over,
        });
      }
    };
    const heavyHome = (word: string) => (play: Play, line: number) =>
      play.rewrite(line, "anchor").rewrite(line, "plank").rewrite(line, word);
    const backToStrait = (play: Play, line: number) =>
      play.rewrite(line, "plank").move(line, "pack").rewrite(line, "lens").move(line, "strait-1");
    // Written as what it should be, like crate 11's lens: it rises, and the sea sends food up to the gull. Where
    // stones float, one dropped off the rock comes up in reach.
    first(
      12,
      (play, [anchor]) => play.rewrite(anchor!, "fish"),
      ["fish@ledge"],
      (play, [anchor], raft) =>
        raft
          ? heavyHome("fish")(play, anchor!)
          : play
              .rewrite(anchor!, "stone")
              .move(anchor!, "pack")
              .move(anchor!, "beach")
              .rewrite(anchor!, "fish"),
      [1, 2],
    );
    // Made a lens where it is, like crate 11's: heavy in the nest, it breaks it and sinks in the bay.
    first(
      13,
      (play, [map]) => play.rewrite(map!, "lens"),
      ["lens@bay-floor", "sticks@beach"],
      (play, [map]) => backToStrait(play, map!),
      1,
    );
    // Out of the nest like crate 9's: the bread feeds the gull and burns, and the hungry gull takes the compass too.
    // Where stones float, one dropped off the rock is carried home. Elsewhere it's crate 13's way, or one change less
    // with a spare fish to feed the gull first.
    const compassHome = (play: Play, line: number, raft: boolean) =>
      raft
        ? heavyHome("compass")(play, line)
        : play
            .rewrite(line, "stone")
            .move(line, "pack")
            .move(line, "beach")
            .rewrite(line, "compass");
    first(
      14,
      (play, [, , , nest]) => play.rewrite(nest!, "plank"),
      ["coin@ledge", "ash@ledge", "ash@ledge", "plank@beach"],
      (play, [, , compass], raft) => compassHome(play, compass!, raft),
      [1, 2],
    );
    // Loose: the bread's ash comes home as the compass just as well.
    first(
      14,
      (play, [, , , nest]) => play.rewrite(nest!, "plank"),
      ["coin@ledge", "ash@ledge", "ash@ledge", "plank@beach"],
      (play, [, bread], raft) => compassHome(play, bread!, raft),
      [1, 2],
    );
    // Written as what it should be, it rises and floats to the islet; crate 12's way sends it up.
    first(
      15,
      (play, [crab]) => play.rewrite(crab!, "lantern"),
      ["lantern@islet-shore"],
      (play, [crab]) =>
        play
          .rewrite(crab!, "fish")
          .move(crab!, "pack")
          .move(crab!, "strait-2")
          .rewrite(crab!, "lantern"),
      1,
    );
    // Crate 1's way out of the nest, and crate 5's embers in the hearth, with the key left on the gate: the draught
    // takes the embers to the shelf, and they burn the map.
    first(
      16,
      (play, [bottle, nest]) =>
        play
          .rewrite(nest!, "plank")
          .move(bottle!, "pack")
          .move(bottle!, "shelf")
          .rewrite(bottle!, "map")
          .move(nest!, "pack")
          .move(nest!, "hearth")
          .rewrite(nest!, "embers"),
      ["ash@shelf", "ash@shelf"],
      (play, [bottle, nest]) =>
        play
          .move(LINES.key, "pack")
          .move(LINES.key, "north-shore")
          .move(nest!, "pack")
          .move(nest!, "hearth")
          .rewrite(nest!, "embers")
          .rewrite(bottle!, "map"),
      2,
    );
    // Crate 12's way: up as food, then written back, beside Gull Rock's fire.
    first(
      17,
      (play, [map]) =>
        play.rewrite(map!, "fish").move(map!, "pack").move(map!, "bay").rewrite(map!, "map"),
      ["ash@ledge"],
      (play, [map]) => play.rewrite(rockFire(play), "lantern").rewrite(map!, "map"),
      1,
    );
  });

  it(
    "goes over par on each chapter four crate's first idea, says why, and comes back",
    { timeout: 600_000 },
    () => {
      const first = (
        index: number,
        idea: (play: Play, pieces: readonly number[]) => void,
        shows: readonly string[],
        recover: (play: Play, pieces: readonly number[]) => void,
        over: number,
        searched = true,
      ) => {
        for (const raft of [false, true]) {
          const play = afterBottles(raft);
          const crate = unpack(play, index);
          idea(play, crate.pieces);
          const keeper = keeperSays(play, index, crate.pieces);
          const left = CRATES[index]!.par - crate.changes();
          expect({
            crate: index + 1,
            raft,
            shows: crate.pieces.map((line) => `${play.thing(line).word}@${play.thing(line).where}`),
            holds: crate.holds(),
            said: !!keeper.wrong,
            under: left < 0 || !searched ? null : search(play, index, crate.pieces, left),
          }).toEqual({ crate: index + 1, raft, shows, holds: false, said: true, under: null });
          recover(play, crate.pieces);
          expect({
            crate: index + 1,
            raft,
            holds: crate.holds(),
            changes: crate.changes(),
          }).toEqual({
            crate: index + 1,
            raft,
            holds: true,
            changes: CRATES[index]!.par + over,
          });
        }
      };
      // Crate 16's way, the crab raised as food: the sea sends it up to Gull Rock, not in to the hearth.
      first(
        18,
        (play, [crab]) => play.rewrite(crab!, "fish"),
        ["fish@ledge", "embers@hearth"],
        (play, [crab, embers]) =>
          play
            .rewrite(crab!, "anchor")
            .rewrite(crab!, "plank")
            .move(LINES.key, "pack")
            .move(LINES.key, "gate")
            .move(crab!, "pack")
            .move(crab!, "hearth")
            .rewrite(crab!, "fish")
            .move(embers!, "pack")
            .move(embers!, "hearth")
            .move(LINES.key, "pack")
            .move(LINES.key, "north-shore")
            .rewrite(embers!, "embers"),
        2,
      );
      // Crate 14's way out of the nest: the map floats home, and the nest has to be written back.
      first(
        19,
        (play, [, nest]) => play.rewrite(nest!, "plank"),
        ["map@beach", "plank@beach", "anchor@bay-floor"],
        (play, [map, nest, anchor]) =>
          play
            .rewrite(nest!, "nest")
            .rewrite(map!, "anchor")
            .move(map!, "pack")
            .move(map!, "bay")
            .rewrite(anchor!, "map"),
        1,
      );
      // Crate 20's way, an anchor where it lies: it sinks, but on the strait floor.
      first(
        20,
        (play, [crab]) => play.rewrite(crab!, "anchor"),
        ["anchor@strait-floor-1"],
        (play, [crab]) => play.rewrite(crab!, "fish").rewrite(crab!, "anchor"),
        1,
      );
      // Undo edit on the wrong Repack: the lantern, the light that floats, is a bottle again, and has to be written back.
      first(
        21,
        (play, [, , bottle]) => play.rewrite(bottle!, "bottle"),
        ["lens@bay-floor", "sticks@beach", "bottle@beach"],
        (play, [map, nest, bottle]) =>
          play.rewrite(bottle!, "lantern").rewrite(map!, "map").rewrite(nest!, "nest"),
        2,
      );
      // Feed it first, as crate 24's lid says: both coins come home.
      first(
        22,
        (play, [lens, crab, other]) =>
          play.rewrite(crab!, "fish").rewrite(lens!, "coin").rewrite(other!, "coin"),
        ["coin@beach", "fish@ledge", "coin@beach"],
        (play, [lens, crab]) =>
          play
            .rewrite(crab!, "lantern")
            .move(lens!, "pack")
            .move(lens!, "bay")
            .rewrite(crab!, "fish"),
        2,
      );
      // Crate 20's way, the map a lens first: the coin falls before anything feeds the gull.
      first(
        23,
        (play, [, , map]) => play.rewrite(map!, "lens"),
        ["bottle@beach", "coin@ledge", "lens@bay-floor", "sticks@beach"],
        (play, [bottle, coin, , nest]) =>
          play
            .rewrite(bottle!, "fish")
            .move(bottle!, "pack")
            .move(bottle!, "bay")
            .rewrite(coin!, "anchor")
            .rewrite(coin!, "coin")
            .rewrite(nest!, "nest"),
        2,
        // Too wide to search: two of its names are missing, and the coin leaves Gull Rock only rewritten, so three more.
        false,
      );
    },
  );

  // H on a crate open on the table, pressed `times` times, remembering what it said.
  const askH =
    (
      play: Play,
      index: number,
      pieces: readonly number[],
      ui = { hint: 0, told: new Set<string>() },
    ) =>
    (times: number) =>
      Array.from({ length: times }, () =>
        crateHint({ crate: index + 1, pieces } as Opened, play.island, ui),
      );

  it("has H after a chapter four trap say where to look, then the rule, then the answer, and keep the answer", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 18);
    play.rewrite(pieces[0]!, "fish");
    expect(play.thing(pieces[0]!).where).toBe("ledge");
    const said = askH(play, 18, pieces)(4);
    expect(said.slice(0, 3)).toEqual([
      expect.stringMatching(/^Look at Gull Rock\./),
      expect.stringMatching(
        /^Only heavy things fall off Gull Rock, into the bay\. What floats comes home from there\.$/,
      ),
      expect.stringMatching(
        /^The fish.s up on Gull Rock.* fish\. Then carry it in to the hearth\.$/,
      ),
    ]);
    expect(said[3]).toBe(said[2]);
  });

  it("has crate 23's H follow the way back once the gull ate too soon, never the opening plan", () => {
    const play = afterBottles();
    const { pieces, holds, changes } = unpack(play, 22);
    const [lens, crab, other] = pieces;
    play.rewrite(crab!, "fish").rewrite(lens!, "coin").rewrite(other!, "coin");
    const press = askH(play, 22, pieces);
    expect(press(3)).toEqual([
      expect.stringMatching(/^Look at Gull Rock\./),
      expect.stringMatching(/^A fed gull leaves shiny things\./),
      expect.stringMatching(/^Write the gull's fish as a lantern/),
    ]);
    // Halfway back: the gull's hungry, and both coins are home.
    play.rewrite(crab!, "lantern");
    expect(press(2)).toEqual(Array(2).fill(expect.stringMatching(/^Throw a coin in the bay/)));
    play.move(lens!, "pack").move(lens!, "bay");
    expect(play.thing(lens!).where).toBe("ledge");
    expect(press(2)).toEqual(
      Array(2).fill(`A coin's up. Write line ${crab}, on Gull Rock, as a fish.`),
    );
    play.rewrite(crab!, "fish");
    expect({ holds: holds(), changes: changes() }).toEqual({ holds: true, changes: 5 });
  });

  it("says crate 24's coin line only until something feeds the gull", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 23);
    const [bottle, coin, map] = pieces;
    play.rewrite(map!, "lens");
    expect(keeperSays(play, 23, pieces).wrong).toMatch(/fell before anything fed the gull/);
    // Fed now, with the coin still up there: the line is done, and H leads home.
    play.move(bottle!, "pack").rewrite(bottle!, "fish").move(bottle!, "bay");
    expect([play.thing(bottle!).where, play.thing(coin!).where]).toEqual(["ledge", "ledge"]);
    expect(keeperSays(play, 23, pieces)).toMatchObject({
      wrong: null,
      stuck: [
        expect.stringMatching(/^Look at Gull Rock\. The coin's up there\./),
        expect.any(String),
        expect.any(String),
      ],
    });
  });

  it("names crate 22's wrong Undo edit, and leads back to the lantern", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 21);
    play.rewrite(pieces[2]!, "bottle");
    expect(keeperSays(play, 21, pieces)).toMatchObject({
      wrong: expect.stringMatching(/^That Undo took back the lantern/),
      stuck: expect.arrayContaining(["Write the bottle as a lantern again."]),
    });
  });

  it("lets the gull decide only crates 23 and 24 of chapter four, and keeps 19 and 21 in the east", () => {
    const four = CRATES.slice(18);
    expect(four.flatMap((crate, index) => (crate.gull ? [index + 19] : []))).toEqual([23, 24]);
    expect([four[0]!, four[2]!].map((crate) => crate.goal.map(([, , where]) => where))).toEqual([
      ["hearth", "hearth"],
      ["bay-floor"],
    ]);
  });

  it("says what a later crate's pieces show, not how they got that way", () => {
    // Ash typed over a piece by hand, or over all of them, looks like ash a law made. A line that names a cause would be
    // guessing.
    for (let index = CHAPTER; index < CRATES.length; index++)
      for (const piece of [...CRATES[index]!.pieces.keys(), -1]) {
        const play = afterBottles();
        const { pieces } = unpack(play, index);
        for (const line of piece < 0 ? pieces : [pieces[piece]!]) play.rewrite(line, "ash");
        const { wrong, stuck } = keeperSays(play, index, pieces);
        for (const said of [wrong, stuck])
          expect(`crate ${index + 1}, piece ${piece}: ${said}`).not.toMatch(
            /\b(sank|sunk|burned|burnt|doused|drowned)\b/i,
          );
      }
  });

  it("keeps a chapter three crate when its lid's words hold, and says so when the wrong piece makes them", () => {
    const wrong = (play: Play, index: number, pieces: readonly number[]) =>
      keeperSays(play, index, pieces).wrong;
    for (const raft of [false, true]) {
      // Crate 14 names the map: the nest sunk as a lens isn't it.
      const fourteen = afterBottles(raft);
      const lens = unpack(fourteen, 13);
      const [map, nest] = lens.pieces;
      fourteen
        .rewrite(nest!, "plank")
        .move(nest!, "pack")
        .rewrite(nest!, "lens")
        .move(nest!, "strait-1");
      expect({ raft, holds: lens.holds(), said: wrong(fourteen, 13, lens.pieces) }).toEqual({
        raft,
        holds: false,
        said: `That lens was the nest. The crate counts line ${map} as its lens.`,
      });
      // Two lenses, and only the nest's in the strait: the keeper still says which.
      fourteen.rewrite(map!, "lens");
      expect(wrong(fourteen, 13, lens.pieces)).toBe(
        `That lens was the nest. The crate counts line ${map} as its lens.`,
      );
      // Crate 15's compass entry counts the bread or the compass, never the nest's plank.
      const fifteen = afterBottles(raft);
      const coins = unpack(fifteen, 14);
      const [, , compass, nest15] = coins.pieces;
      fifteen.rewrite(nest15!, "plank").rewrite(nest15!, "compass");
      expect({ raft, holds: coins.holds(), said: wrong(fifteen, 14, coins.pieces) }).toEqual({
        raft,
        holds: false,
        said: `That compass was the nest. The crate counts line ${compass} as its compass.`,
      });
      // Crate 18 counts its own map, not old ash on Gull Rock written as one.
      const eighteen = afterBottles(raft);
      const lid = unpack(eighteen, 17);
      eighteen.rewrite(rockFire(eighteen), "map");
      expect({ raft, holds: lid.holds(), said: wrong(eighteen, 17, lid.pieces) }).toEqual({
        raft,
        holds: false,
        said: `That map wasn't the crate's. The crate counts its own map, line ${lid.pieces[0]}.`,
      });
      // Crate 17 names the bottle and the nest: swapped, neither counts.
      const seventeen = afterBottles(raft);
      const warm = unpack(seventeen, 16);
      const [bottle, kindling] = warm.pieces;
      seventeen
        .rewrite(kindling!, "plank")
        .move(kindling!, "pack")
        .move(kindling!, "shelf")
        .rewrite(kindling!, "map")
        .move(bottle!, "pack")
        .move(bottle!, "hearth")
        .move(LINES.key, "pack")
        .move(LINES.key, "north-shore");
      expect(wrong(seventeen, 16, warm.pieces)).toBe(
        `That map was the nest. The crate counts line ${bottle} as its map.`,
      );
      seventeen.rewrite(bottle!, "embers");
      expect(warm.holds()).toBe(false);
      // Crate 15 is loose: either ash home as the compass keeps it (the first ideas above). Crates 13, 16 and 18 have
      // one piece each, and their lids name it.
    }
  });

  it("names the piece a chapter three lid meant whenever another piece makes its words", () => {
    for (let index = 2 * CHAPTER; index < CRATES.length; index++)
      for (const raft of [false, true]) {
        const crate = CRATES[index]!;
        for (const [entry, name, area] of crate.goal)
          for (const piece of crate.pieces.keys()) {
            const play = afterBottles(raft);
            const { pieces } = unpack(play, index);
            // A piece packed as that word is one the lid names itself.
            if (crate.pieces[piece]![0] === name) continue;
            const line = pieces[piece]!;
            play.rewrite(line, name);
            const places = AREAS[area];
            if (places && !places.includes(play.thing(line).where)) play.move(line, places[0]!);
            const fits = (line: number) =>
              play.thing(line).word === name &&
              (!places || places.includes(play.thing(line).where));
            // A law may take it on before it settles: then the words don't hold, and there's nothing to name.
            if (!fits(line)) continue;
            // The words hold with a piece the lid counts, or the keeper names the one it meant.
            const counted = pieces.some((other, at) => alike(crate, at, entry) && fits(other));
            const said = keeperSays(play, index, pieces).wrong;
            expect({
              crate: index + 1,
              raft,
              entry,
              piece,
              answered: counted || !!said?.startsWith("That "),
            }).toEqual({
              crate: index + 1,
              raft,
              entry,
              piece,
              answered: true,
            });
          }
      }
  });

  it("answers H with the way home from the bay, the pack and the land", () => {
    for (const raft of [false, true]) {
      // Crate 15 the barrel way: the compass falls as a stone and is written back on the barrel, off the shore.
      const play = afterBottles(raft);
      const crate = unpack(play, 14);
      const [, , compass] = crate.pieces;
      play.rewrite(compass!, "stone").move(compass!, "pack").move(compass!, "barrel");
      play.rewrite(compass!, "compass");
      expect({
        raft,
        holds: crate.holds(),
        said: keeperSays(play, 14, crate.pieces).stuck,
      }).toEqual({
        raft,
        holds: false,
        said: "Home is the shore. Carry the compass down onto the sand.",
      });
      play.move(compass!, "pack");
      expect(keeperSays(play, 14, crate.pieces).stuck).toBe("Set the compass down on the sand.");
      play.move(compass!, "beach");
      expect({ raft, holds: crate.holds(), changes: crate.changes() }).toEqual({
        raft,
        holds: true,
        changes: 2,
      });
    }
    // Crate 13's anchor written as a stone, wherever it ends up: H says how it comes home as a fish.
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const crate = unpack(play, 12);
      const [anchor] = crate.pieces;
      play.rewrite(anchor!, "stone");
      const where = play.thing(anchor!).where;
      expect({ raft, where, said: keeperSays(play, 12, crate.pieces).stuck }).toEqual({
        raft,
        where,
        said: expect.stringMatching(/stone/),
      });
      if (where === "bay") {
        play.move(anchor!, "pack");
        expect(keeperSays(play, 12, crate.pieces).stuck).toBe(
          "Set the stone down on the sand, then write it as a fish.",
        );
      }
    }
  });

  it("has crate 17's lines name only what happened", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const crate = unpack(play, 16);
      const [bottle, nest] = crate.pieces;
      // Ash set on the shelf by hand, with the key on the gate: no draught carried it.
      play.rewrite(nest!, "ash").move(nest!, "pack").move(nest!, "shelf");
      const { wrong, stuck } = keeperSays(play, 16, crate.pieces);
      expect({ raft, wrong, stuck }).toEqual({ raft, wrong: null, stuck: null });
      // Swapped, the keeper names the piece; both ash on the shelf, it says what the shelf shows.
      play.rewrite(bottle!, "ash").move(bottle!, "pack").move(bottle!, "shelf");
      expect(keeperSays(play, 16, crate.pieces).stuck).toMatch(/^Both are ash on the shelf\./);
    }
  });

  // H as the app asks it, from the island as it is: each line it says is heard, as is the line that said why.
  const pressH = (play: Play, index: number, pieces: readonly number[], times: number) => {
    const ui = { hint: 0, told: new Set<string>() };
    const cause = keeperSays(play, index, pieces).wrong;
    if (cause) ui.told.add(cause);
    const open = { crate: index + 1, pieces } as Opened;
    return Array.from({ length: times }, () => crateHint(open, play.island, ui));
  };
  // Why a crate's piece went wrong, as each step of any change plays while it's open.
  const causes = (play: Play, index: number, pieces: readonly number[], change: () => void) => {
    let things = play.things;
    const from = play.lines.length;
    change();
    const laws = new Set<string>();
    const said: string[] = [];
    let last: string | null = null;
    for (const write of play.lines.slice(from)) {
      const was = things.find((thing) => thing.line === write.line)?.word ?? "";
      things = applyWrite(things, write);
      if (write.law === "visitor") laws.clear();
      if (pieces.includes(write.line) || write.law === "draught") laws.add(write.law);
      const open = { crate: index + 1, pieces } as Opened;
      const cause = causeOf(open, new Island(things, play.rules), laws, write, was);
      // Said when it changes, as the app says it.
      if (cause && cause !== last) said.push(cause);
      last = cause;
    }
    return said;
  };

  const shutGate = (play: Play) =>
    play.island.gateOpen ? play.move(LINES.key, "pack").move(LINES.key, "north-shore") : play;
  it("never has H repeat a line on an unchanged table while it has more to say", () => {
    const ideas: readonly ((play: Play, pieces: readonly number[]) => void)[] = [
      (play, [anchor]) => play.rewrite(anchor!, "fish"),
      (play, [map]) => play.rewrite(map!, "lens"),
      (play, [, , , nest]) => play.rewrite(nest!, "plank"),
      (play, [crab]) => play.rewrite(crab!, "lantern"),
      (play, [bottle, nest]) =>
        play
          .rewrite(nest!, "plank")
          .move(bottle!, "pack")
          .move(bottle!, "shelf")
          .rewrite(bottle!, "map")
          .move(nest!, "pack")
          .move(nest!, "hearth")
          .rewrite(nest!, "embers"),
      (play) => play.rewrite(rockFire(play), "map"),
    ];
    const check = (index: number, raft: boolean, tried: string, idea?: (typeof ideas)[number]) => {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, index);
      idea?.(play, pieces);
      const hints = keeperSays(play, index, pieces).hints;
      const said = pressH(play, index, pieces, hints.length + 2);
      const last = said.indexOf(hints.at(-1)!);
      expect({
        crate: index + 1,
        raft,
        tried,
        reachesLast: last >= 0,
        repeats: last + 1 - new Set(said.slice(0, last + 1)).size,
      }).toEqual({ crate: index + 1, raft, tried, reachesLast: true, repeats: 0 });
    };
    for (let index = 2 * CHAPTER; index < CRATES.length; index++)
      for (const raft of [false, true]) {
        check(index, raft, "opened");
        check(index, raft, "first idea", ideas[index - 2 * CHAPTER]);
      }
    // Crate 17 one move in, with the gate shut and both pieces outside it.
    for (const raft of [false, true])
      for (const [tried, piece, word] of [
        ["nest as plank", 1, "plank"],
        ["bottle as stone", 0, "stone"],
      ] as const)
        check(16, raft, tried, (play, pieces) => shutGate(play).rewrite(pieces[piece]!, word));
  });

  it("has crate 17's H name the key while the gate is shut, and say two things on two presses", () => {
    for (const raft of [false, true])
      for (const word of ["plank", "stone"]) {
        const play = afterBottles(raft);
        const { pieces } = unpack(play, 16);
        shutGate(play).rewrite(pieces[word === "plank" ? 1 : 0]!, word);
        const said = pressH(play, 16, pieces, 3).filter((line) => !/bay floor/.test(line));
        expect({ raft, word, two: new Set(said.slice(0, 2)).size }).toEqual({ raft, word, two: 2 });
        expect(said.slice(0, 2).some((line) => /The key on the gate opens it\./.test(line))).toBe(
          true,
        );
      }
  });

  it("has H skip no hint when it was pressed before the first move", () => {
    for (let index = 2 * CHAPTER; index < CRATES.length; index++)
      for (const raft of [false, true]) {
        const play = afterBottles(raft);
        const { pieces } = unpack(play, index);
        const open = { crate: index + 1, pieces } as Opened;
        const ui = { hint: 0, told: new Set<string>() };
        const first = crateHint(open, play.island, ui);
        expect(first).toBe(keeperSays(play, index, pieces).hints[0]);
        play.rewrite(pieces[0]!, "ash");
        ui.told.clear();
        const { hints, stuck } = keeperSays(play, index, pieces);
        const said = Array.from({ length: hints.length + 2 }, () =>
          crateHint(open, play.island, ui),
        );
        // H that leads back in steps says them in place of the plan, as crate 21's crab ashore does. In chapter
        // four, a way back of one line is a step too.
        const back = index >= 3 * CHAPTER && typeof stuck === "string" ? [stuck] : stuck;
        expect({
          crate: index + 1,
          raft,
          missed: Array.isArray(back)
            ? back.filter((step) => !said.includes(step))
            : hints.filter((hint) => hint !== first && !said.includes(hint)),
        }).toEqual({
          crate: index + 1,
          raft,
          missed: [],
        });
      }
  });

  it("has crate 15's H stop suggesting the bread for the gull once it's ash", () => {
    for (const raft of [false, true])
      for (const idea of ["nest as plank", "compass as stone"]) {
        const play = afterBottles(raft);
        const { pieces } = unpack(play, 14);
        const [, bread, compass, nest] = pieces;
        if (idea === "nest as plank") play.rewrite(nest!, "plank");
        else play.rewrite(compass!, "stone");
        expect(play.thing(bread!).word).toBe("ash");
        const said = pressH(play, 14, pieces, 5);
        expect({
          raft,
          idea,
          feeds: said.filter((line) => /bread would feed|Feed it/.test(line)),
        }).toEqual({
          raft,
          idea,
          feeds: [],
        });
      }
  });

  it("has crate 14's H stop asking for the nest to change once the map is out of it", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 13);
      const [map, nest] = pieces;
      play.rewrite(map!, "lens");
      expect(play.thing(nest!).word).toBe("sticks");
      const said = pressH(play, 13, pieces, 5);
      // Floated home, and the sticks made a nest again: the map still isn't in it.
      play.rewrite(map!, "plank").rewrite(nest!, "nest");
      expect(play.thing(map!).where).not.toBe("nest");
      said.push(...pressH(play, 13, pieces, 5));
      expect({ raft, stale: said.filter((line) => /Make the nest/.test(line)) }).toEqual({
        raft,
        stale: [],
      });
    }
  });

  it("says crate 17's draught line when the beach's other sticks meet it", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 16);
      if (!play.island.gateOpen) play.move(LINES.key, "pack").move(LINES.key, "gate");
      const sticks = play.things.find(
        (thing) => thing.word === "sticks" && !pieces.includes(thing.line),
      )!;
      const said = causes(play, 16, pieces, () =>
        play.move(sticks.line, "pack").move(sticks.line, "hearth").rewrite(sticks.line, "embers"),
      );
      expect({ raft, said }).toEqual({
        raft,
        said: [
          "The draught. With the key on the gate, it pulls embers from the hearth to the shelf, and anything there that burns goes up.",
        ],
      });
    }
  });

  it("says crate 18's map line when another map is written on Gull Rock, and once", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 17);
      const map = `That map wasn't the crate's. The crate counts its own map, line ${pieces[0]}.`;
      expect(
        causes(play, 17, pieces, () =>
          play.rewrite(rockFire(play), "map").move(LINES.visitor, "yard"),
        ),
      ).toEqual([map]);
      // Anything else burning up there isn't the crate's either.
      const lantern = play.things.find((thing) => thing.word === "lantern")!;
      const burn = {
        kind: "rewrite",
        line: lantern.line,
        version: lantern.version,
        word: "ash",
        law: "fire",
      } as const;
      expect(
        causeOf({ crate: 18, pieces } as Opened, play.island, new Set(), burn, "lantern"),
      ).toBe(map);
    }
  });

  it("moves H on from crate 18's map line once it's been said", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 17);
      play.rewrite(rockFire(play), "map");
      const map = `That map wasn't the crate's. The crate counts its own map, line ${pieces[0]}.`;
      expect(keeperSays(play, 17, pieces).wrong).toBe(map);
      expect(pressH(play, 17, pieces, 4)).not.toContain(map);
    }
  });

  it("has crate 15's H take the bread's ash as the compass when it's nearer", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 14);
      const [, bread, compass, nest] = pieces;
      play.rewrite(nest!, "plank");
      expect(play.thing(compass!).where).toBe("ledge");
      play.rewrite(bread!, "stone").move(bread!, "pack").move(bread!, "barrel");
      play.rewrite(bread!, "compass");
      expect(pressH(play, 14, pieces, 1)).toEqual([
        "Home is the shore. Carry the compass down onto the sand.",
      ]);
      play.move(bread!, "pack");
      expect(pressH(play, 14, pieces, 1)).toEqual(["Set the compass down on the sand."]);
      play.rewrite(bread!, "plank").move(bread!, "beach");
      expect(pressH(play, 14, pieces, 1)).toEqual(["It's home. Write the plank as a compass."]);
    }
  });

  it("says why crate 15's trap burned, naming the bread, and no burn line for a change that burns nothing", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 14);
      const [, bread, , nest] = pieces;
      expect(causes(play, 14, pieces, () => play.rewrite(nest!, "plank"))).toEqual([
        "The bread went up beside Gull Rock's fire. Up there, anything that burns does.",
        "The coin's with the gull, and the bread and the compass are ash beside the fire. Bread feeds the gull only until the fire takes it, and the compass falls after the bread.",
      ]);
      expect(causes(play, 14, pieces, () => play.rewrite(bread!, "stone"))).toEqual([]);
    }
  });

  it("has crate 17's H read the gate: shut, it names the line to write as embers", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const crate = unpack(play, 16);
      const [bottle, nest] = crate.pieces;
      play.rewrite(nest!, "plank").move(bottle!, "pack").move(bottle!, "shelf");
      play.rewrite(bottle!, "map").move(nest!, "pack").move(nest!, "hearth");
      if (play.island.gateOpen)
        expect(pressH(play, 16, crate.pieces, 1)[0]).toMatch(
          /Take the key off the gate and keep hold/,
        );
      play.move(LINES.key, "pack").move(LINES.key, "north-shore");
      expect(pressH(play, 16, crate.pieces, 1)).toEqual([
        `The gate's shut, so there's no draught. Write line ${nest} as embers.`,
      ]);
      play.rewrite(nest!, "embers");
      expect(crate.holds()).toBe(true);
    }
  });

  it("gets the key back from Gull Rock: heavy, then rising, then a key", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      play.move(LINES.key, "ledge");
      play.rewrite(LINES.key, "anchor").rewrite(LINES.key, "plank").rewrite(LINES.key, "key");
      expect({
        raft,
        key: play.thing(LINES.key).word,
        home: isShore(play.thing(LINES.key).where),
      }).toEqual({
        raft,
        key: "key",
        home: true,
      });
    }
  });

  it("drops a chapter three crate's opening hint once its pieces have moved", () => {
    for (let index = 2 * CHAPTER; index < CRATES.length; index++)
      for (const raft of [false, true]) {
        const play = afterBottles(raft);
        const { pieces } = unpack(play, index);
        const before = keeperSays(play, index, pieces).hints;
        play.rewrite(pieces[0]!, "ash");
        expect({ crate: index + 1, raft, after: keeperSays(play, index, pieces).hints }).toEqual({
          crate: index + 1,
          raft,
          // A repacked crate's pieces moved before anyone touched them: its first hint is about that.
          after: CRATES[index]!.packed ? before : before.slice(1),
        });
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
      "Write it as a plank so it rises. Carry it to the strait, make it a lens, and throw it in from the north shore.";
    const [start, down, carry, toss] = [
      [null, null],
      ["Down on the bay floor. A lens shines, but it's heavy.", back],
      [null, "Take it to the strait. Make it a lens, and throw it in from the north shore."],
      [null, "Throw the lens into the strait from the north shore."],
    ];
    // Where stones float, a stone off Gull Rock comes up in reach.
    const up = (raft: boolean) => [
      null,
      `The fish's up on Gull Rock, out of reach. Write it as ${raft ? "an anchor and it drops in the bay" : "a stone and it drops in the bay, afloat"}.`,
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
          [
            [write("fish"), write("anchor"), ...par],
            [start, up(raft), start, carry, carry, toss],
            4,
          ],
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

  it("waits for Gull Rock's fire for the crates whose par counts on it", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const fire = rockFire(play);
      play.rewrite(gullsFish(play), "ash").rewrite(fire, "lantern");
      const waits = CRATES.flatMap((crate, index) =>
        blocked(play.island, crate)?.startsWith("Gull Rock's fire is out") ? [index + 1] : [],
      );
      expect({ raft, waits }).toEqual({ raft, waits: [15] });
      expect(blocked(play.island, CRATES[14]!)).toBe(
        "Gull Rock's fire is out, and this one needs it. Light it again first.",
      );
      // Lit again, with anything hot.
      play.rewrite(fire, "fire");
      expect(blocked(play.island, CRATES[14]!)).toBeNull();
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
    // Kept, its box waits off the map for the keep's beat, then it's stowed, and only then does the next crate come. A
    // box deleted from the table doesn't hold it up.
    const kept = { ...open, lines: 1 };
    const map = { line: 100, word: "map", where: "beach", version: 2 };
    const after = (things: (typeof box)[]) =>
      crates(new Island(things, play.rules), [kept], true, "w").next;
    expect(after([{ ...box, where: "stowing" }, map])).toEqual({ op: "stow", crate: 2 });
    expect(after([{ ...box, where: "kept" }, map])).toEqual({ op: "tide", crate: 2 });
    expect(after([])).toEqual({ op: "tide", crate: 2 });
    // So a load in a chapter's last beat plays the ending it missed, even crate 18's, whose map, its only piece, stays
    // on Gull Rock. After the last crate, nothing.
    const season = (count: number) =>
      CRATES.slice(0, count).map((_, index) => ({ ...kept, crate: index + 1 }));
    const ending = (count: number, where: string) =>
      crates(new Island([{ ...box, where }], play.rules), season(count), true, "w").next;
    expect(ending(12, "stowing")).toEqual({ op: "stow", crate: 12 });
    expect(ending(12, "kept")).toEqual({ op: "tide", crate: 13 });
    expect(ending(CRATES.length, "stowing")).toEqual({ op: "stow", crate: CRATES.length });
    expect(ending(CRATES.length, "kept")).toBeNull();
    expect(blocked(play.island, CRATES[10]!)).toBeNull();
    expect(blocked(hungry, CRATES[10]!)).toBeNull();
  });

  // Round 3: each of these failed on 8d7dd8401.
  it("leads crate 21's crab back from land, raised as a plank, at the fewest changes", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces, holds, changes } = unpack(play, 20);
      const [crab] = pieces;
      play.rewrite(crab!, "plank");
      expect(play.thing(crab!).where).toBe("islet-shore");
      expect(askH(play, 20, pieces)(4)).toEqual([
        "Look at the plank on the islet's shore. It's out of the water.",
        "Anything heavy sinks where it goes in the water.",
        "Write the plank as an anchor. Carry it to the beach, and throw it in the bay.",
        "Write the plank as an anchor. Carry it to the beach, and throw it in the bay.",
      ]);
      play.rewrite(crab!, "anchor").move(crab!, "pack").move(crab!, "bay");
      expect({ raft, where: play.thing(crab!).where, holds: holds(), changes: changes() }).toEqual({
        raft,
        where: "bay-floor",
        holds: true,
        changes: 2,
      });
    }
  });

  it("plays no new line for crate 22's two right Undo edits in either order, and none is left at the keep", () => {
    for (const raft of [false, true])
      for (const nestFirst of [true, false]) {
        const play = afterBottles(raft);
        const { pieces, holds, changes } = unpack(play, 21);
        const [map, nest] = pieces;
        // The helper's lens already broke the nest, so its line is what the app holds as the wrong.
        let wrong = keeperSays(play, 21, pieces).wrong;
        const said: string[] = [];
        for (const [line, word] of nestFirst
          ? ([
              [nest!, "nest"],
              [map!, "map"],
            ] as const)
          : ([
              [map!, "map"],
              [nest!, "nest"],
            ] as const)) {
          said.push(
            ...causes(play, 21, pieces, () => play.rewrite(line, word)).filter(
              (cause) => cause !== wrong,
            ),
          );
          wrong = keeperSays(play, 21, pieces).wrong;
        }
        expect({ raft, nestFirst, said, wrong, holds: holds(), changes: changes() }).toEqual({
          raft,
          nestFirst,
          said: [],
          wrong: null,
          holds: true,
          changes: 2,
        });
      }
  });

  it("says why crate 19's embers went out on the shelf, and H says embers keep only in the hearth", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces, holds, changes } = unpack(play, 18);
      const [crab, embers] = pieces;
      play
        .rewrite(crab!, "plank")
        .move(LINES.key, "pack")
        .move(LINES.key, "gate")
        .move(crab!, "pack")
        .move(crab!, "hearth")
        .rewrite(crab!, "fish");
      expect(play.thing(embers!).where).toBe("shelf");
      expect(causes(play, 18, pieces, () => play.rewrite(embers!, "embers"))).toEqual([
        "Embers keep only in the hearth. Anywhere else, they go out.",
      ]);
      expect(askH(play, 18, pieces)(3)).toEqual([
        expect.stringMatching(/^Look at the ash on the shelf\. The embers went out\.$/),
        "Embers keep only in the hearth, and the draught blows them out of it while the key's on the gate.",
        "Carry the ash to the hearth. Take the key off the gate, then write the ash as embers.",
      ]);
      play
        .move(embers!, "pack")
        .move(embers!, "hearth")
        .move(LINES.key, "pack")
        .move(LINES.key, "north-shore")
        .rewrite(embers!, "embers");
      expect({ raft, holds: holds(), changes: changes() }).toEqual({
        raft,
        holds: true,
        changes: 4,
      });
    }
  });

  it("keeps chapter four's way back on H while it applies, not the opening plan", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 18, false, true);
    const [crab] = pieces;
    play.rewrite(crab!, "fish").rewrite(crab!, "feather");
    expect(play.thing(crab!).where).toBe("beach");
    expect(askH(play, 18, pieces)(3)).toEqual(
      Array(3).fill(
        "Write the feather as a fish. Carry it in to the hearth. The key on the gate opens the way.",
      ),
    );
    const ballast = afterBottles();
    const [fish] = unpack(ballast, 20).pieces;
    ballast.rewrite(fish!, "fish");
    expect(ballast.thing(fish!).where).toBe("ledge");
    expect(askH(ballast, 20, [fish!])(3)).toEqual(
      Array(3).fill(
        "Write the fish as an anchor. Heavy, it falls off Gull Rock into the bay and sinks.",
      ),
    );
    const carry = afterBottles();
    const [plank] = unpack(carry, 20).pieces;
    carry.rewrite(plank!, "plank").move(plank!, "pack");
    expect(askH(carry, 20, [plank!])(1)).toEqual([
      "Look at the plank you're holding. It's out of the water.",
    ]);
  });

  it("says when crate 20's nest breaks, and H never repeats a step already taken", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 19);
    const [map, nest] = pieces;
    expect(causes(play, 19, pieces, () => play.rewrite(map!, "anchor"))).toEqual([
      "Heavy in the nest: it broke, and the sticks floated home.",
    ]);
    expect(play.thing(nest!).word).toBe("sticks");
    for (const said of askH(play, 19, pieces)(4)) expect(said).not.toMatch(/map as an anchor/);
    // With the nest back, the old anchor is all that's left, though it hasn't moved.
    play.rewrite(nest!, "nest");
    expect(askH(play, 19, pieces)(2)).toEqual(
      Array(2).fill("Write the old anchor, on the bay floor, as a map: it rises and floats home."),
    );
  });

  it("has crate 22's helper repack after the person's own lantern, and stop for a piece written another way", () => {
    const play = afterBottles();
    const [map, nest, bottle] = CRATES[21]!.pieces.map(([word, where], offset) => ({
      line: 991 + offset,
      word,
      where,
      version: 1,
    }));
    const row: Opened = {
      crate: 22,
      line: 990,
      since: versions(play) + 3,
      pieces: [991, 992, 993],
      lines: null,
      fair: true,
      world: "w",
    };
    const next = (...pieces: Thing[]) =>
      crates(new Island([...play.things, ...pieces], play.rules), [row], true, "w").next;
    const repack = (id: number, word: string) =>
      ({ op: "pack", crate: 22, id, expectedVersion: 1, word }) as const;
    expect(next(map!, nest!, bottle!)).toEqual(repack(993, "lantern"));
    // The person's lantern, written while the read line plays, leaves the map to the helper.
    expect(next(map!, nest!, { ...bottle!, word: "lantern", version: 2 })).toEqual(
      repack(991, "lens"),
    );
    // A piece written some other way is the person's, and the helper stops.
    expect(next({ ...map!, word: "plank", version: 2 }, nest!, bottle!)).toBeNull();
  });

  it("opens a nest crate whose unpack reads back before its row, with no line about the nest", () => {
    for (const index of [19, 21, 23]) {
      const play = afterBottles();
      const crate = CRATES[index]!;
      if (crate.gull === "hungry") play.rewrite(gullsFish(play), "ash");
      const box = { line: 990, word: "crate", where: "beacon", version: 1 };
      const landed = crate.pieces.map(([word, where], offset) => ({
        line: 991 + offset,
        word,
        where,
        version: 1,
      }));
      const row: Opened = {
        crate: index + 1,
        line: 990,
        since: null,
        pieces: [],
        lines: null,
        fair: true,
        world: "w",
      };
      const at = (things: readonly Thing[]) =>
        crates(new Island(things, play.rules), [row], true, "w");
      expect(at([...play.things, box]).next).toEqual({
        op: "unpack",
        crate: index + 1,
        line: 990,
        world: "w",
      });
      const { blocked: line, next } = at([...play.things, box, ...landed]);
      expect({ crate: index + 1, line, next }).toEqual({
        crate: index + 1,
        line: null,
        next: null,
      });
      // Something else in the nest still holds it shut.
      const stray = { line: 999, word: "feather", where: "nest", version: 1 };
      expect(at([...play.things, box, stray]).blocked).toBe(
        "The crate wants the nest. Something's in it.",
      );
    }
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

// The fire on Gull Rock, lit in chapter one.
function rockFire(play: Play): number {
  return play.island.at("ledge").find((thing) => play.island.is(thing, "hot"))!.line;
}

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
    // Ship 25 crates by repeating the ones there are.
    const count = CRATES.length;
    const { db, call, one, readBottles, open } = ledger((source) =>
      source.replace(
        'const KEPT = "kept";',
        `const KEPT = "kept";
        for (let crate = ${count}; crate < 25; crate++) {
          PIECES.push(PIECES[crate % ${count}]);
          GOALS.push(GOALS[crate % ${count}]);
          for (const gull of ["fed", "hungry"])
            if (GULL[gull].includes(crate % ${count} + 1)) GULL[gull].push(crate + 1);
        }`,
      ),
    );
    readBottles();
    const start = one('SELECT COUNT(*) AS n FROM "things"').n!;
    const most = Math.max(...CRATES.map((crate) => crate.pieces.length)) + 1;
    for (let crate = 1; crate <= 25; crate++) {
      // The fish on the rock feeds the gull, or it's gone for a crate that wants it hungry.
      const hungry = CRATES[(crate - 1) % count]!.gull === "hungry";
      db.exec(`UPDATE "things" SET "word"='${hungry ? "ash" : "fish"}' WHERE "line"=3`);
      // And Gull Rock lit for a crate that waits for its fire.
      db.exec(`UPDATE "things" SET "word"='fire', "place"='ledge' WHERE "line"=2`);
      const pieces = open(crate);
      // Each goal met by an edit; the ledger is what's measured here, not the play.
      for (const [index, name, area] of CRATES[(crate - 1) % count]!.goal) {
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
    // A tide stows the crate before it, and the last crate's box and pieces wait for its beat.
    expect(one(`SELECT COUNT(*) AS n FROM "things" WHERE "place"='kept'`).n).toBe(
      most - CRATES[24 % count]!.pieces.length - 1,
    );
  });

  it("opens crate 15 only by Gull Rock's fire, and crate 18 either way", () => {
    const { db, call, readBottles, skipTo, move } = ledger();
    readBottles();
    skipTo(15);
    // Crate 15 wants a hungry gull, and its par counts on the fire.
    db.exec(`UPDATE "things" SET "place"='shelf' WHERE "line"=3`);
    db.exec(`UPDATE "things" SET "word"='lantern', "place"='ledge' WHERE "line"=2`);
    const { line } = call("tide", { crate: 15 }) as { line: number };
    move(line, "pack");
    move(line, "barrel");
    refused(() => call("unpack", { crate: 15, line, world: "w" }), "fire_out");
    db.exec(`UPDATE "things" SET "word"='fire' WHERE "line"=2`);
    expect(call("unpack", { crate: 15, line, world: "w" })).toMatchObject({ crate: 15 });
  });

  it("keeps crate 15 with either the bread or the compass brought home as the compass", () => {
    const { db, call, readBottles, skipTo, open } = ledger();
    readBottles();
    skipTo(15);
    db.exec(`UPDATE "things" SET "place"='shelf' WHERE "line"=3`);
    db.exec(`UPDATE "things" SET "word"='fire', "place"='ledge' WHERE "line"=2`);
    const [coin, bread, compass] = open(15);
    // Where the trap leaves them, with the bread's ash brought home as a compass.
    db.exec(`UPDATE "things" SET "place"='ledge' WHERE "line"=${coin}`);
    db.exec(`UPDATE "things" SET "word"='ash', "place"='ledge' WHERE "line"=${compass}`);
    db.exec(`UPDATE "things" SET "word"='compass', "place"='beach' WHERE "line"=${bread}`);
    expect(call("keep", { crate: 15 })).toMatchObject({ crate: 15 });
  });

  it("refuses crate 15 with the nest brought home as the compass", () => {
    const { db, call, readBottles, skipTo, open } = ledger();
    readBottles();
    skipTo(15);
    db.exec(`UPDATE "things" SET "place"='shelf' WHERE "line"=3`);
    db.exec(`UPDATE "things" SET "word"='fire', "place"='ledge' WHERE "line"=2`);
    const [coin, bread, compass, nest] = open(15);
    db.exec(`UPDATE "things" SET "place"='ledge' WHERE "line"=${coin}`);
    db.exec(
      `UPDATE "things" SET "word"='ash', "place"='ledge' WHERE "line" IN (${bread}, ${compass})`,
    );
    db.exec(`UPDATE "things" SET "word"='compass', "place"='beach' WHERE "line"=${nest}`);
    refused(() => call("keep", { crate: 15 }), "invalid_input");
  });

  it("opens crate 18 on a dark Gull Rock, and leaves its map there when the rest are stowed", () => {
    const { db, call, readBottles, skipTo, place, version } = ledger();
    readBottles();
    skipTo(18);
    // Crate 15's way put the fire out already: crate 18 opens anyway.
    db.exec(`UPDATE "things" SET "word"='lantern', "place"='ledge' WHERE "line"=2`);
    const { line } = call("tide", { crate: 18 }) as { line: number };
    call("move", { line, version: version(line), from: place(line), to: "pack" });
    call("move", { line, version: version(line), from: "pack", to: "barrel" });
    const [map] = (call("unpack", { crate: 18, line, world: "w" }) as { pieces: string }).pieces
      .split(" ")
      .map(Number);
    db.exec(`UPDATE "things" SET "place"='ledge' WHERE "line"=${map}`);
    call("keep", { crate: 18 });
    // Its box waits for the keep's beat, though the map is all it brought.
    expect(place(line)).toBe("stowing");
    expect(call("stow", { crate: 18 })).toEqual({ crate: 18 });
    expect([place(line), place(map!)]).toEqual(["kept", "ledge"]);
  });

  it("stows crate 12 but its torch, which the next tide takes", () => {
    const { db, call, readBottles, skipTo, open, place } = ledger();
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

  it("repacks crate 22's lantern and map once each, out of the count, and counts each Undo edit as one change", () => {
    const { call, readBottles, skipTo, changes, version, move, open } = ledger();
    const rewrite = rewriter(call, version);
    readBottles();
    skipTo(22);
    const [map, nest, bottle] = open(22);
    type Packed = { version: number; priorValues: Record<string, string> };
    const pack = (id: number, word: string) =>
      call("pack", {
        id,
        expectedVersion: version(id),
        values: { [WORD_FIELD]: word },
        helper: true,
      }) as Packed;
    // History's Undo edit replays Pack, unmarked, with the word it replaced.
    const undo = (id: number, edit: Packed) =>
      call("pack", { id, expectedVersion: edit.version, values: edit.priorValues }) as Packed;
    // Only the crate's own pieces, and only the helper's words.
    refused(() => pack(nest!, "lens"), "invalid_input");
    refused(() => pack(map!, "anchor"), "invalid_input");
    refused(() => pack(bottle!, "lens"), "invalid_input");
    const lantern = pack(bottle!, "lantern");
    const packed = pack(map!, "lens");
    refused(() => pack(map!, "lens"), "invalid_input");
    // The lens breaks the nest and sinks, and the lantern and sticks float home. None of it is the person's.
    rewrite(nest!, "sticks", "high");
    for (const line of [map!, bottle!, nest!]) move(line, "bay");
    move(map!, "bay-floor");
    move(bottle!, "beach");
    move(nest!, "beach");
    expect(changes()).toBe(0);
    // Each Undo edit counts, on the wrong Repack too, and so does the Undo edit of that Undo.
    const bottled = undo(bottle!, lantern);
    expect(changes()).toBe(1);
    undo(bottle!, bottled);
    expect(changes()).toBe(2);
    undo(map!, packed);
    // A piece that has left where it landed is the person's: the helper's mark can't repack it.
    refused(() => pack(map!, "lens"), "invalid_input");
    rewrite(nest!, "nest");
    expect(changes()).toBe(4);
    move(map!, "bay");
    move(map!, "beach");
    expect(call("keep", { crate: 22 })).toEqual({ crate: 22, lines: 4 });
    // A change of the person's before the helper's leaves the helper's out of the count.
    const early = ledger();
    early.readBottles();
    early.skipTo(22);
    const [own, , light] = early.open(22);
    rewriter(early.call, early.version)(light!, "lantern");
    const values = { [WORD_FIELD]: "lens" };
    early.call("pack", { id: own, expectedVersion: early.version(own!), values, helper: true });
    expect(early.changes()).toBe(1);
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
    // The box waits off the map, and the map on the beach, for the keep's beat, until the app stows the last crate kept.
    expect([place(15), place(map!)]).toEqual(["stowing", "beach"]);
    refused(() => call("stow", { crate: 2 }), "stale_record");
    expect(call("stow", { crate: 1 })).toEqual({ crate: 1 });
    expect([place(15), place(map!)]).toEqual(["kept", "kept"]);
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

// A canvas that records what is drawn on it, for drawing without a browser.
interface Recorded {
  width: number;
  height: number;
  readonly calls: { readonly name: string; readonly args: readonly unknown[] }[];
  image?: { readonly data: Uint8ClampedArray };
  getContext(): Record<string, unknown>;
}
function recordingCanvas(width = 0, height = 0): Recorded {
  const canvas: Recorded = { width, height, calls: [], getContext: () => ctx };
  const state: Record<string | symbol, unknown> = { canvas, globalAlpha: 1 };
  const ctx = new Proxy(state, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "createImageData")
        return (w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        });
      if (key === "putImageData")
        return (image: { data: Uint8ClampedArray }) => {
          canvas.image = image;
        };
      if (key === "measureText") return (text: string) => ({ width: text.length * 4 });
      if (
        key === "createRadialGradient" ||
        key === "createLinearGradient" ||
        key === "createPattern"
      )
        return () => ({ addColorStop() {} });
      return (...args: unknown[]) => {
        canvas.calls.push({ name: String(key), args });
      };
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
  return canvas;
}

describe("Workshop Island on a slow machine", () => {
  const had = (globalThis as { document?: unknown }).document;
  beforeAll(() => {
    (globalThis as { document?: unknown }).document = {
      createElement: () => recordingCanvas(),
    };
  });
  afterAll(() => {
    (globalThis as { document?: unknown }).document = had;
  });

  const frameAt = (scale: number, width: number, height: number, now: number, still: boolean) => {
    const scene = openingScene(world);
    scene.game.update(now, 0);
    const canvas = recordingCanvas(width, height);
    restLight();
    draw(canvas.getContext() as unknown as CanvasRenderingContext2D, {
      ...scene,
      scale,
      reducedMotion: still,
    });
    return canvas;
  };

  it("draws the island's art once per frame above one device pixel per world pixel", () => {
    const shown = frameAt(4, 1920, 1080, 0, true);
    const copies = shown.calls.filter((call) => call.name === "drawImage");
    expect(copies).toHaveLength(1);
    const [art, x, y, w, h] = copies[0]!.args as [Recorded, number, number, number, number];
    expect([art.width, art.height]).toEqual([480, 270]);
    expect([x, y, w, h]).toEqual([0, 0, 1920, 1080]);
    // A box that doesn't divide by the scale still fills every device pixel.
    const odd = frameAt(5, 1366, 771, 0, true).calls.find((call) => call.name === "drawImage")!;
    const [part, , , ow, oh] = odd.args as [Recorded, number, number, number, number];
    expect([part.width, part.height]).toEqual([274, 155]);
    expect(ow).toBeGreaterThanOrEqual(1366);
    expect(oh).toBeGreaterThanOrEqual(771);
  });

  it("draws straight onto a canvas at one device pixel per world pixel, as the poster does", () => {
    const shown = frameAt(1, 704, 528, 0, true);
    const copies = shown.calls.filter((call) => call.name === "drawImage");
    // The terrain lands on the canvas itself, cut to the view, and nothing is copied over the whole canvas after.
    const whole = (call: (typeof copies)[number]) => {
      const source = call.args[0] as Recorded;
      return source.width === 704 && source.height === 528;
    };
    expect(copies.some((call) => whole(call) && call.args.length === 9)).toBe(true);
    expect(copies.some((call) => call.args.length === 5 && call.args[3] === 704)).toBe(false);
  });

  it("draws chapter four's moored boat and Wren in the art, and only Wren's name over it", () => {
    for (const [width, height, scale] of [
      [1280, 800, 4],
      [360, 640, 2],
    ] as const) {
      const scene = openingScene(world);
      const canvas = recordingCanvas(width, height);
      restLight();
      // A later load: the boat is already in, and Wren is ashore.
      draw(canvas.getContext() as unknown as CanvasRenderingContext2D, {
        ...scene,
        scale,
        reducedMotion: false,
        westLight: 4,
        westFrom: 0,
      });
      const copies = canvas.calls.filter((call) => call.name === "drawImage");
      expect(copies).toHaveLength(1);
      const art = copies[0]!.args[0] as Recorded;
      expect(
        art.calls.some((call) => call.name === "drawImage" && call.args[0] === wren("night")),
      ).toBe(true);
      expect(art.calls.some((call) => call.name === "fillText")).toBe(false);
      expect(
        canvas.calls.filter((call) => call.name === "fillText").map((call) => call.args[0]),
      ).toEqual(["Wren"]);
      art.calls.length = 0;
    }
  });

  it("holds the pennants still with reduced motion", () => {
    const flags = (canvas: Recorded) =>
      canvas.calls
        .filter(
          (call) =>
            call.name === "drawImage" &&
            call.args[1] === 4 * TILE &&
            call.args[2] === 22 * TILE - 6,
        )
        .map((call) => call.args[0]);
    const still = [0, 260, 520, 9000].map((now) => flags(frameAt(1, 704, 528, now, true)));
    for (const seen of still) expect(seen).toEqual([pennant(0, "night")]);
    const moving = [0, 260, 520].map((now) => flags(frameAt(1, 704, 528, now, false))[0]);
    expect(new Set(moving).size).toBe(3);
  });

  it("keeps every light's water once baked, so going back to a light never bakes it again", () => {
    const lights = ["night", "lit", "grey", "morning"] as const;
    const first = lights.map((light) => waterBase(light));
    expect([...bakedWaterLights()].sort()).toEqual([...lights].sort());
    expect(lights.map((light) => waterBase(light))).toEqual(first);
    // Every pixel of still water is opaque, and each light colours it its own way.
    const pixels = first.map((canvas) => (canvas as unknown as Recorded).image!.data);
    for (const data of pixels)
      for (let i = 3; i < data.length; i += 4 * 97) expect(data[i]).toBe(255);
    expect(pixels[0]).not.toEqual(pixels[3]);
  });
});

describe("Workshop Island's caches", () => {
  it("reads a Word once per world", () => {
    expect(kindOf(world, "stone")).toBe(kindOf(world, "stone"));
    expect(kindOf(world, "stones")).toEqual(kindOf(world, "stone"));
    const odd = kindOf(world, "glorp");
    expect(odd.known).toBe(false);
    expect(kindOf(world, "glorp")).toBe(odd);
    const other = parseWorld(readFileSync(join(here, "world.json"), "utf8"));
    expect(kindOf(other, "stone")).toEqual(kindOf(world, "stone"));
  });

  it("reads the island again only when the scene's things change", () => {
    const game = new Game([...OPENING], world, { send: async () => {}, read: async () => [] });
    game.update(0, 0);
    const island = game.island;
    expect(game.island).toBe(island);
    expect(island.things).toBe(game.scene.things);
    game.scene.reconcile(
      OPENING.map((thing) => (thing.line === 2 ? { ...thing, word: "rope" } : thing)),
    );
    game.update(10_000, 16);
    game.update(20_000, 16);
    expect(game.island).not.toBe(island);
    expect(game.island.line(2)?.word).toBe("rope");
    expect(game.island.current).toBe(new Island(game.scene.things, world).current);
  });
});

describe("Workshop Island's pace", () => {
  it("draws every display frame while busy, and 30 a second at rest", () => {
    const pace = new Pace();
    expect(pace.due(0, true)).toBe(true);
    pace.drew(0, 4);
    expect(pace.due(8, true)).toBe(true);
    expect(pace.due(17, false)).toBe(false);
    expect(pace.due(33.3, false)).toBe(true);
    pace.now();
    expect(pace.due(1, false)).toBe(true);
  });

  it("settles for 30 and 15 when drawing keeps running slow, and comes back once it keeps up", () => {
    const pace = new Pace();
    let time = 0;
    for (let i = 0; i < 3; i++) pace.drew((time += 16), 20);
    expect(pace.slow).toBe(true);
    expect(pace.interval(true)).toBeCloseTo(1000 / 30);
    expect(pace.interval(false)).toBeCloseTo(1000 / 15);
    // One fast frame doesn't undo it: the average has to come down.
    pace.drew((time += 33), 2);
    expect(pace.slow).toBe(true);
    for (let i = 0; i < 30 && pace.slow; i++) pace.drew((time += 33), 2);
    expect(pace.slow).toBe(false);
    expect(pace.interval(true)).toBe(0);
  });
});

describe("Workshop Island's sound", () => {
  // The same random draws, so noise made two ways can be compared sample by sample.
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it("cuts noise made ahead at 48 kHz to the very noise a 44.1 kHz context would make", () => {
    for (const brown of [false, true]) {
      const ahead = makeNoise(48000 * 3, brown, seeded(7)).subarray(0, 44100 * 3);
      expect(ahead).toEqual(makeNoise(44100 * 3, brown, seeded(7)));
    }
  });

  it("keeps brown noise within the range white noise has", () => {
    const brown = makeNoise(48000, true, seeded(3));
    expect(Math.max(...brown.map(Math.abs))).toBeLessThan(3.5);
    expect(brown.some((sample) => sample !== 0)).toBe(true);
  });
});
