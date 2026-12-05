import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Game } from "./game/game.ts";
import { noticeChange, stepReaction } from "./game/keeper.ts";
import { nextReaction, settle } from "./game/laws.ts";
import { LANDINGS, SPOT_TILES, findPath, regionAt, type Ground, type Tile } from "./game/map.ts";
import { Island } from "./game/progress.ts";
import { Scene } from "./game/scene.ts";
import { applyWrite, ON_LAND, type PlayerState, type Thing, type Write } from "./game/types.ts";
import {
  FLAGS,
  LINES,
  SPOTS,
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

// A small stand-in for the app: every write commits, then the island settles from the new snapshot.
class Play {
  things: Thing[];
  lines: Write[] = [];
  readonly beats: number[] = [];

  readonly rules: World;

  constructor(things: Thing[] = seeds(), rules: World = world) {
    this.things = things;
    this.rules = rules;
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
    return this.settled(player);
  }

  settled(player: PlayerState = ON_LAND): this {
    const result = settle(this.things, this.rules, player);
    expect(result.settled).toBe(true);
    this.lines.push(...result.writes);
    this.things = result.things;
    this.beats.push(this.island.current);
    return this;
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
    game.interact(raft);
    expect(game.visitor.crossing?.boat).toBe(raft);
    expect(game.thing(raft)?.where).toBe("islet-shore");
    expect(game.thing(LINES.map)?.where).toBe("pack");
  });
});

describe("Workshop Island keeper", () => {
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
    const rules = withFlags({ raft: { floats: true, carries: true, art: "boat" } });
    expect(notice(new Play(seeds(), rules), (play) => play.write("raft"))).toBe("boat");
    const copy = new Play().write("key");
    const key = copy.things.at(-1)!.line;
    expect(notice(copy, (play) => play.move(key, "pack").move(key, "gate"))).toBe("not-own");
    expect(copy.island.gateOpen).toBe(false);

    const carried = (word: string) =>
      stepReaction(
        { kind: "move", line: 20, version: 1, from: "strait-1", to: "ledge", law: "gull" },
        "carried",
        { line: 20, word, where: "ledge", version: 1 },
        world,
      );
    expect([carried("key"), carried("fish")]).toEqual(["gull-took", "gull-fed"]);
    const out = { kind: "rewrite", line: 20, version: 2, word: "ash", law: "out" } as const;
    const ash = (where: string) =>
      stepReaction(out, "burn", { line: 20, word: "ash", where, version: 2 }, world);
    expect([ash("beach"), ash("shelf")]).toEqual(["embers-out", null]);
  });
});
