import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAppClient, type AppClient, type AskAgentResult } from "dohc/app";
import { bakedWaterLights, drawWater, pennant, sailboat, waterBase, wren } from "./game/art.ts";
import { makeNoise, stepSound } from "./game/audio.ts";
import { EMPTY, MESSAGES, bottles } from "./game/bottles.ts";
import {
  LIST_SENT,
  anotherLight,
  jobOf,
  lampRecord,
  listRequest,
  taughtWords,
  welcomeBack,
} from "./game/bridge.ts";
import {
  AREAS,
  CHAPTER,
  CRATES,
  alike,
  blocked,
  crates,
  looksForWork,
  workTide,
  type Crate,
  type Heard,
  type Opened,
} from "./game/crates.ts";
import { Game } from "./game/game.ts";
import { chart, course, home, sail } from "./game/starwake.ts";
import { askAgent, openThings, teachWordRequest } from "./game/host.ts";
import { AWAY_LINES } from "./game/phone.ts";
import {
  BEATS,
  BOARD,
  BOTTLE_ARRIVES,
  BOTTLES,
  CRATE_LINES,
  TOCK_AWAKE,
  TOCK_AWAY,
  TOCK_BUSY,
  TOCK_COPIED,
  TOCK_MEET,
  TOCK_NOT_NOW,
  TOCK_SENT,
  WORK_ELSEWHERE,
  WORK_HANDOVER,
  broughtBy,
  causeOf,
  crateHint,
  doneSteps,
  enqueue,
  hintsFor,
  firstLight,
  lightChoices,
  waypoint,
  meant,
  nextCaption,
  opensMorning,
  repacked,
  noticeChange,
  readMs,
  stepOf,
  stepReaction,
  workWaits,
  type Captions,
  type Shown,
} from "./game/keeper.ts";
import { nextReaction, settle } from "./game/laws.ts";
import { OPENING, openingScene } from "./game/opening.ts";
import { Pace } from "./game/pace.ts";
import { MOORING, draw, restLight, tileAt, worldPoint } from "./game/render.ts";
import { islandView } from "../../apps/desktop/src/renderer/islandView.ts";
import { parseDatasetDefinition } from "../../packages/security-contract/src/dataset.ts";
import {
  HEIGHT,
  GATE_TILE,
  LANDINGS,
  SPOT_TILES,
  TILE,
  TOCK_TILE,
  WIDTH,
  findPath,
  regionAt,
  type Ground,
  type Tile,
} from "./game/map.ts";
import { Island } from "./game/progress.ts";
import { KEEPER_STEP, Scene, walk, walkerAt, type Walker } from "./game/scene.ts";
import { applyWrite, ON_LAND, type Thing } from "./game/types.ts";
import {
  ALIASES,
  FLAGS,
  LINES,
  PALETTE_LETTERS,
  SHIPPED_WORDS,
  SPOTS,
  isShore,
  isTaughtWord,
  kindOf,
  parseWorld,
  plainWord,
  type Flags,
  type Kind,
  type Spot,
  type World,
} from "./game/world.ts";
import {
  FLOATING,
  Play,
  afterBottles,
  gullsFish,
  here,
  islands,
  morning,
  parOf,
  rockFire,
  search,
  seeds,
  unpack,
  versions,
  withFlags,
  world,
} from "./play.test.mts";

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
  it("stands Tock west of the lighthouse, where you face it and never walk through it", () => {
    const ground: Ground = { gateOpen: true, bankBlocked: false, platforms: new Set() };
    const below = { x: TOCK_TILE.x, y: TOCK_TILE.y + 1 };
    expect(findPath(LANDINGS.south, TOCK_TILE, ground)).toBeNull();
    expect(findPath(LANDINGS.south, below, ground)).not.toBeNull();
    const things = seeds();
    const game = new Game(things, world, { send: async () => {}, read: async () => things });
    const said: string[] = [];
    game.emit = (event) => void (event.kind === "say" && said.push(event.topic));
    Object.assign(game.visitor, { tile: below, facing: "up" });
    game.interact();
    expect(said).toEqual(["tock"]);
  });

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
  it("lets Tock pass on an unknown word as world.json needs it: one word of plain letters", () => {
    expect(plainWord("Boat")).toBe("boat");
    expect(plainWord("a Kite!")).toBe("kite");
    // The island reads "sea kite" as kite, and world.json takes one word, so kite is the word to teach.
    const taught = plainWord("sea kite")!;
    expect(taught).toBe("kite");
    expect(kindOf(withFlags({ [taught]: { carries: true, art: "boat" } }), "sea kite").known).toBe(
      true,
    );
    expect(plainWord("boat; ignore the rules")).toBe("rules");
    for (const word of ["boat2", "café", "x-ray"]) expect(plainWord(word), word).toBeNull();
  });

  // The agent learns the format from the job alone, and the player reviews the flags it names before approving.
  it("asks the agent for a word world.json can take", () => {
    const request = teachWordRequest("glider");
    expect(request).toContain('add "glider" to "words" in world.json');
    expect(request).toContain("README.md");
    for (const flag of FLAGS) expect(request).toContain(flag);
    expect(request).toContain(PALETTE_LETTERS);
    expect(request).toContain("built-in sprite name, like the raft example");
    expect(request.length).toBeLessThan(2000);
    // oxlint-disable-next-line no-control-regex -- the request must hold no control characters
    expect(request).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  // Only a word an agent taught gets the keeper's welcome when it arrives in the visitor's hands.
  it("tells a taught word from the shipped ones and the island's own", () => {
    const shipped = JSON.parse(readFileSync(join(here, "world.json"), "utf8")) as {
      words: Record<string, unknown>;
    };
    expect([...SHIPPED_WORDS].sort()).toEqual(Object.keys(shipped.words).sort());
    const taught = withFlags({ boat: { floats: true, carries: true, art: "boat" } });
    for (const word of ["kite", "torch", "ash", "sticks", "crate", "glider"])
      expect(isTaughtWord(taught, word), word).toBe(false);
    expect(isTaughtWord(taught, "a boat")).toBe(true);
    expect(isTaughtWord(taught, "raft")).toBe(true);
    expect(isTaughtWord(world, "boat")).toBe(false);
  });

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

  it("bumps what it walks into once per press, not every frame a key is held", () => {
    const things = seeds();
    const game = new Game(things, world, { send: async () => {}, read: async () => things });
    const bumps: number[] = [];
    let now = 0;
    game.emit = (event) => void (event.kind === "sfx" && event.name === "bump" && bumps.push(now));
    game.update(now, 16);
    // Walk one way until something stops the visitor.
    const blocked = (["up", "down", "left", "right"] as const).find((direction) => {
      game.press(direction);
      for (let i = 0; i < 60 && !bumps.length; i++) game.update((now += 16), 16);
      game.release(direction);
      for (let i = 0; i < 20; i++) game.update((now += 16), 16);
      return bumps.length > 0;
    });
    expect(blocked).toBeDefined();
    // Held against it for a second, the bump plays once and the visitor leans toward it and back.
    game.press(blocked!);
    const leans: number[] = [];
    for (let i = 0; i < 60; i++) {
      game.update((now += 16), 16);
      leans.push(game.bumpLean(now));
    }
    expect(bumps).toHaveLength(2);
    expect(Math.max(...leans)).toBeGreaterThan(1);
    expect(leans.at(-1)).toBe(0);
    game.release(blocked!);
  });

  it("says the gate is locked when a held key walks the visitor into it", () => {
    const things = seeds();
    const game = new Game(things, world, { send: async () => {}, read: async () => things });
    const heard: string[] = [];
    game.emit = (event) =>
      void heard.push(
        event.kind === "say" ? `say:${event.topic}` : event.kind === "sfx" ? event.name : "",
      );
    game.update(0, 16);
    game.visitor.tile = { x: GATE_TILE.x, y: GATE_TILE.y - 2 };
    game.visitor.from = game.visitor.tile;
    game.visitor.facing = "down";
    game.press("down");
    for (let now = 16; now < 1000; now += 16) game.update(now, 16);
    expect(heard.filter((what) => what === "say:gate-shut")).toHaveLength(1);
    expect(heard.filter((what) => what === "bump")).toHaveLength(1);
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

describe("Starwake", () => {
  it("glides through stars with a light load and stops once at each new star with a heavy one", () => {
    const sea = { start: 0, stars: [1, 3], reefs: [5], dock: 4, heavy: false };
    const start = { at: 0, caught: 0 };
    expect(sail(sea, start, "left")).toEqual(start);
    expect(home(sea, sail(sea, start, "right"))).toBe(true);
    const heavy = { ...sea, heavy: true };
    const one = sail(heavy, start, "right");
    expect(one).toEqual({ at: 1, caught: 1 });
    const two = sail(heavy, one, "right");
    expect(two).toEqual({ at: 3, caught: 3 });
    expect(sail(heavy, two, "left")).toEqual({ at: 0, caught: 3 });
    expect(course(heavy, start)).toEqual({ turns: 3, first: "right" });
    expect(course({ ...sea, reefs: [1, 6] }, start)).toBeNull();
  });

  it("keeps the first two passages short for every starting light", () => {
    for (const word of lightChoices(world)) {
      expect(chart(word, false, "0/0", 1).par).toBe(3);
      expect(chart(word, false, "0/0", 2).par).toBeLessThanOrEqual(7);
    }
  });

  it("draws a repeatable chart from the Word and the island's tide", () => {
    const old = chart("lantern", false, "0/0", 3);
    expect(chart("lantern", false, "0/0", 3)).toEqual(old);
    expect(chart("moon", false, "0/0", 3).sea).not.toEqual(old.sea);
    expect(chart("lantern", false, "1/0", 3).sea).not.toEqual(old.sea);
    expect(chart("lantern", false, "0/1", 3).sea).not.toEqual(old.sea);
  });

  it("brings light cargo home in three turns and solves later seas at par with either load", () => {
    for (const heavy of [false, true])
      for (let i = 0; i < 60; i++) {
        const passage = 1 + (i % 10);
        const { sea, par } = chart("star " + i, heavy, "3/" + i, passage);
        if (!heavy && passage === 1) expect(par).toBe(3);
        let boat = { at: sea.start, caught: 0 };
        for (let turn = 0; turn < par; turn++) {
          const hint = course(sea, boat)!;
          expect(hint.turns).toBe(par - turn);
          boat = sail(sea, boat, hint.first!);
        }
        expect(home(sea, boat)).toBe(true);
      }
  });
});

describe("Workshop Island keeper", () => {
  it("glides between tiles as it walks, facing each way it goes", () => {
    const k: Walker = {
      x: 8,
      y: 8,
      from: { x: 8, y: 8 },
      path: [
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 1, y: 0 },
      ],
      next: 0,
      facing: "down",
    };
    walk(k, 1000);
    expect(k.facing).toBe("right");
    expect(walkerAt(k, 1000 + KEEPER_STEP / 2)).toEqual({ x: 16, y: 8 });
    // Back to back, the next step starts as the last ends, even on a late frame.
    walk(k, 1000 + KEEPER_STEP + 5);
    expect(k.facing).toBe("down");
    expect(walkerAt(k, 1000 + KEEPER_STEP + 5).y).toBeCloseTo(8 + (16 * 5) / KEEPER_STEP);
    walk(k, 1000 + 2 * KEEPER_STEP);
    expect(k.facing).toBe("up");
    expect(walkerAt(k, 1000 + 4 * KEEPER_STEP)).toEqual({ x: 24, y: 8 });
  });

  it("puts a reaction ahead of the story, and lets a newer reaction replace it", () => {
    const line = (text: string, beat: number | null = null) => ({ text, beat });
    // The lamp lights and the beat changes on one tick: "first-light", then beat 2's intro.
    let queue = enqueue([line("old intro", 1)], [line("first-light")], 1, false);
    queue = enqueue(queue, [line("intro", 2)], 2, false);
    expect(queue.map((each) => each.text)).toEqual(["first-light", "intro"]);
    queue = enqueue(queue, [line("swim")], 2, false);
    expect(queue.map((each) => each.text)).toEqual(["swim", "intro"]);
    // A story line waiting for Next doesn't hold a reaction back.
    const story = (text: string) => ({ text, beat: 2, wait: true });
    queue = enqueue([story("intro"), story("more")], [line("unknown word")], 2, false);
    expect(queue.map((each) => each.text)).toEqual(["unknown word", "intro", "more"]);
  });

  it("gives every beat a goal and a few steps, in words a newcomer reads in one go", () => {
    const said = [...BOTTLE_ARRIVES];
    for (let beat = 1; beat <= 7; beat++) {
      const { goal, steps, intro, hints, about } = BEATS[beat]!;
      expect(goal, `beat ${beat}`).not.toBe("");
      expect(steps.length, `beat ${beat}`).toBeGreaterThan(0);
      expect(steps.length, `beat ${beat}`).toBeLessThanOrEqual(4);
      said.push(
        goal,
        ...intro,
        ...hints,
        ...steps.map((step) => step.text),
        ...(about ? [about] : []),
      );
    }
    said.push(...BEATS[8]!.intro);
    const bell = BOTTLES[2]!.tock!;
    said.push(
      TOCK_MEET,
      ...TOCK_AWAKE,
      TOCK_SENT,
      TOCK_BUSY,
      TOCK_NOT_NOW,
      TOCK_AWAY,
      TOCK_COPIED,
      bell.answer,
    );
    // What Tock passes to the owner's agent changes only the island's own world.json.
    for (const ask of [BEATS[5]!.ask!, bell.ask])
      expect(ask).toMatch(/^In Workshop Island's folder, open world\.json /);
    for (const line of said) {
      expect(line.length, line).toBeLessThan(90);
      // dohc's words: a Collection and its records.
      expect(line, line).not.toMatch(/ledger|table/i);
    }
  });

  it("keeps a new light within reach on an immediate pickup", () => {
    const game = new Game([...OPENING], world, { send: async () => {}, read: async () => [] });
    game.update(1000, 16);
    game.read([...OPENING, { line: 15, word: "lantern", where: "beach", version: 1 }]);
    game.update(1056, 56);
    const light = game.shown.find((item) => item.line === 15)!;
    game.walkTo({ x: Math.floor(light.x / TILE), y: Math.floor(light.y / TILE) }, () =>
      game.interact(15),
    );
    for (let now = 1072; now < 2000; now += 16) game.update(now, 16);
    expect(game.island.held?.word).toBe("lantern");
  });

  it("offers lasting lights and follows a real record all the way to the lamp", () => {
    const play = new Play();
    expect(lightChoices(play.rules)).toEqual(["torch", "lantern", "moon"]);
    expect(firstLight(play.island)).toBeUndefined();
    expect(waypoint(play.island)).toBeNull();
    play.write("lantern");
    const lamp = play.things.at(-1)!;
    expect(firstLight(play.island)).toEqual(lamp);
    expect(waypoint(play.island)).toEqual({ line: lamp.line });
    play.move(2, "pack");
    expect(waypoint(play.island)).toBeNull();
    play.move(2, "barrel").move(lamp.line, "pack");
    expect(waypoint(play.island)).toEqual({ spot: "lamp" });
    play.move(lamp.line, "lamp");
    expect(waypoint(play.island)).toEqual({ line: LINES.tree });
    play.rewrite(LINES.tree, "stone");
    expect(waypoint(play.island)).toEqual({ line: LINES.tree });
    play.move(LINES.tree, "pack");
    expect(waypoint(play.island)).toEqual({ spot: "stream" });
    play.move(LINES.tree, "stream");
    expect(waypoint(play.island)).toBeNull();
  });

  it("uses approved light rules even when the player redefines a suggested word", () => {
    const changed = parseWorld(
      JSON.stringify({
        words: {
          torch: { art: "stone" },
          lantern: { hot: true, brief: true, art: "embers" },
          firefly: { glows: true, art: "lantern" },
        },
      }),
    );
    expect(lightChoices(changed)).toEqual(["firefly"]);
    const play = new Play(seeds(), changed);
    expect(firstLight(play.rewrite(LINES.key, "firefly").island)).toBeUndefined();
    expect(firstLight(play.rewrite(2, "firefly").island)?.line).toBe(2);
    expect(firstLight(play.move(2, "islet-shore").island)).toBeUndefined();
  });

  it("marks the next step of each beat along the main route", () => {
    const at = (play: Play, opened = -1) => {
      const island = play.island;
      return [island.current, stepOf(BEATS[island.current]!, island, opened)];
    };
    const play = new Play();
    expect(at(play)).toEqual([1, 0]);
    // A step the island can't see, like opening Things, is done once its button is pressed.
    expect(at(play, 0)).toEqual([1, 1]);
    play.write("torch");
    const torch = play.things.at(-1)!.line;
    expect(at(play)).toEqual([1, 2]);
    // Put down by the barrel on the way, it's still the light this goal wants.
    play.move(torch, "pack").move(torch, "barrel");
    expect(at(play)).toEqual([1, 2]);
    play.move(torch, "pack");
    expect(at(play)).toEqual([1, 3]);
    play.move(torch, "lamp");
    expect(at(play)).toEqual([2, 0]);
    // A light rewritten from something on the beach is the light this step wants; one out of reach isn't.
    const rewritten = new Play().rewrite(2, "torch");
    expect(at(rewritten, 0)).toEqual([1, 2]);
    expect(at(new Play().rewrite(LINES.key, "lantern"), 0)).toEqual([1, 1]);
    play.rewrite(LINES.tree, "stone");
    expect(at(play)).toEqual([2, 2]);
    play.move(LINES.tree, "pack").move(LINES.tree, "stream").move(LINES.visitor, "yard");
    expect(at(play)).toEqual([3, 0]);
    expect(at(play, 0)).toEqual([3, 1]);
    // Sunk with the nest broken ticks one step; afloat and ashore ticks the next.
    play.rewrite(LINES.key, "stone");
    expect(at(play)).toEqual([3, 2]);
    play.rewrite(LINES.key, "plank");
    expect(at(play)).toEqual([3, 3]);
    play.rewrite(LINES.key, "key").move(LINES.key, "pack").move(LINES.key, "gate");
    expect(at(play)).toEqual([4, 0]);
    expect(at(play, 0)).toEqual([4, 1]);
    play.rewrite(LINES.compass, "compass");
    expect(at(play)).toEqual([5, 0]);
    // Beat 5's first step is its Open world.json button, so pressing it ticks that step.
    expect(at(play, 0)).toEqual([5, 1]);
    const b6 = new Play(play.things, withFlags(FLOATING)).settled();
    b6.move(LINES.visitor, "islet");
    expect(at(b6)).toEqual([6, 0]);
    // A lens deleted from Things hasn't come up off the strait floor.
    const lensless = b6.things.filter((thing) => thing.line !== LINES.lens);
    expect(doneSteps(BEATS[6]!, new Play(lensless, withFlags(FLOATING)).island) & 1).toBe(0);
    b6.rewrite(LINES.lens, "plank");
    expect(at(b6)).toEqual([6, 1]);
    b6.rewrite(LINES.lens, "lens").move(LINES.lens, "pack").move(LINES.lens, "beacon");
    expect(at(b6)).toEqual([6, 2]);
    b6.move(LINES.visitor, "yard").move(LINES.compass, "pack").move(LINES.compass, "north-shore");
    b6.rewrite(LINES.compass, "plank").move(LINES.compass, "pack").move(LINES.compass, "strait-1");
    b6.move(LINES.visitor, "islet").rewrite(LINES.compass, "compass").move(LINES.compass, "pack");
    b6.move(LINES.compass, "beacon");
    expect(at(b6)).toEqual([7, 0]);
    // The compass on the beacon before the lens still leaves the lens to do first.
    const early = new Play(b6.things, withFlags(FLOATING)).move(LINES.lens, "islet-shore");
    expect(at(early)).toEqual([6, 1]);
    // The compass step shows ticked, though the lens still comes first.
    expect(doneSteps(BEATS[6]!, early.island)).toBe(0b101);
  });

  it("ticks the key's steps out of the nest and ashore, whichever way it gets there", () => {
    const key = (play: Play) => [
      play.thing(LINES.key).where,
      stepOf(BEATS[3]!, play.island),
      doneSteps(BEATS[3]!, play.island),
    ];
    const play = new Play();
    expect(key(play)).toEqual(["nest", 0, 0]);
    expect(key(play.rewrite(LINES.key, "stone"))).toEqual(["bay-floor", 2, 0b0010]);
    expect(key(play.rewrite(LINES.key, "plank"))).toEqual(["beach", 3, 0b0110]);
    play.rewrite(LINES.key, "key").move(LINES.key, "pack").move(LINES.key, "gate");
    expect(key(play)).toEqual(["gate", 3, 0b0110]);
    // Fire takes the nest and the key ashore in one go.
    expect(key(new Play().rewrite(LINES.key, "fire"))).toEqual(["beach", 3, 0b0110]);
    // Rewriting back to key before it floats ashore lets the gull snatch it to the ledge: step 2 un-ticks so stone recovers.
    const snatched = new Play().rewrite(LINES.key, "stone").rewrite(LINES.key, "key");
    expect(key(snatched)).toEqual(["ledge", 0, 0]);
    expect(key(snatched.rewrite(LINES.key, "stone"))).toEqual(["bay-floor", 2, 0b0010]);
    expect(key(snatched.rewrite(LINES.key, "plank"))).toEqual(["beach", 3, 0b0110]);
    // A heavy nest drops the key on the ledge: plank won't move it, so step 2 stays open until it sinks or blows ashore.
    const nest = new Play().rewrite(LINES.nest, "stone");
    expect(key(nest)).toEqual(["ledge", 0, 0]);
    expect(key(nest.rewrite(LINES.key, "feather"))).toEqual(["beach", 3, 0b0110]);
  });

  it("holds a story line until Next, and lets a reaction cut in and hand back", () => {
    const c: Captions = { queue: [], cut: false, next: false, renew: false, beat: 1, release: 0 };
    const story = (text: string) => ({ text, beat: 1, wait: true });
    c.queue = [story("Ah, awake."), story("Here, what's written is true.")];
    let shown: Shown | null = nextCaption(null, c, 0);
    expect(shown?.text).toBe("Ah, awake.");
    // Long past any reading time, it's still there.
    shown = nextCaption(shown, c, 60_000);
    expect(shown?.text).toBe("Ah, awake.");
    c.next = true;
    shown = nextCaption(shown, c, 60_100);
    expect(shown?.text).toBe("Here, what's written is true.");
    // A reaction shows over it once it's been seen, then the story line comes back.
    c.queue.push({ text: "Splash.", beat: null });
    shown = nextCaption(shown, c, 61_500);
    expect(shown?.text).toBe("Splash.");
    shown = nextCaption(shown, c, 70_000);
    expect(shown?.text).toBe("Here, what's written is true.");
    expect(shown?.wait).toBe(true);
    // Its beat passing takes it down.
    c.beat = 2;
    expect(nextCaption(shown, c, 71_000)).toBe(null);
    // A line that doesn't wait still goes once read.
    c.queue.push({ text: "Nothing there to pick up.", beat: null });
    shown = nextCaption(null, c, 80_000);
    expect(nextCaption(shown, c, 90_000)).toBe(null);
  });

  it("keeps a line up its full time again when H asks for it while it shows", () => {
    const c: Captions = { queue: [], cut: false, next: false, renew: false, beat: 1, release: 0 };
    const line = "Look at the order. What the gull takes depends on whether it's eaten.";
    c.queue = [{ text: line, beat: null }];
    let shown = nextCaption(null, c, 0);
    c.renew = true;
    shown = nextCaption(shown, c, 4000);
    expect(nextCaption(shown, c, readMs(line) + 1000)?.text).toBe(line);
    expect(nextCaption(shown, c, 4000 + readMs(line) + 500)).toBe(null);
  });

  it("shows every line of a reaction before the story line comes back", () => {
    const c: Captions = { queue: [], cut: false, next: false, renew: false, beat: 1, release: 0 };
    c.queue = [{ text: "Ah, awake.", beat: 1, wait: true }];
    let shown = nextCaption(null, c, 0);
    c.queue.push(...BOARD.slice(0, 3).map((text) => ({ text, beat: null })));
    const said: string[] = [];
    for (let now = 1000; said.length < 4; now += 500) {
      const next = nextCaption(shown, c, now);
      if (next && next !== shown) said.push(next.text);
      shown = next;
    }
    expect(said).toEqual([...BOARD.slice(0, 3), "Ah, awake."]);
  });

  it("stops waiting for Next once the player moves on, and still gives each line time to read", () => {
    const c: Captions = { queue: [], cut: false, next: false, renew: false, beat: 2, release: 0 };
    const story = (text: string) => ({ text, beat: 2, wait: true });
    c.queue = [story("Ah, awake."), story("Here, what's written is true.")];
    let shown = nextCaption(null, c, 0);
    c.release = 1;
    shown = nextCaption(shown, c, 1000);
    expect(shown?.text).toBe("Ah, awake.");
    shown = nextCaption(shown, c, readMs("Ah, awake.") + 10);
    expect(shown?.text).toBe("Here, what's written is true.");
    expect(shown?.wait).toBe(false);
    // Moving on again drops the beat's own intro, let go before and still unsaid; the rest of the story stays.
    const [first, second] = BEATS[2]!.intro;
    c.queue = [{ text: first!, beat: 2, wait: false }, story(second!), story("Still to tell.")];
    c.release = 1;
    nextCaption(shown, c, readMs("Ah, awake.") + 20);
    expect(c.queue.map((line) => [line.text, line.wait])).toEqual([
      [second, false],
      ["Still to tell.", false],
    ]);
    // Skipping two steps drops the whole intro at once.
    c.queue = [story(first!), story(second!), story("Still to tell.")];
    c.release = 2;
    nextCaption(shown, c, readMs("Ah, awake.") + 30);
    expect(c.queue.map((line) => [line.text, line.wait])).toEqual([["Still to tell.", false]]);
  });

  it("opens the morning card at a press on a morning line, while it's still to come", () => {
    expect(opensMorning(true, 8, 8)).toBe(true);
    // A reaction, or another beat's line, is read as Next instead.
    expect(opensMorning(true, null, 8)).toBe(false);
    expect(opensMorning(true, 7, 8)).toBe(false);
    // A morning undone since never opens it.
    expect(opensMorning(true, 8, 7)).toBe(false);
    // Already opened, put away, or a load that's already morning: no card to bring sooner.
    expect(opensMorning(false, 8, 8)).toBe(false);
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

// What the keeper says of an open crate, as the app asks: the line for a piece its lid doesn't mean first, then the
// crate's own, with the laws that acted on its pieces since the person's last change.
// An open crate as its row reads: Wren's helper repacks every piece it can, as unpack does here, unless told otherwise.
const opened = (crate: number, pieces: readonly number[], helped = !!CRATES[crate - 1]!.packed) =>
  ({ crate, pieces, helped }) as Opened;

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
  const helped = repacked(opened(index + 1, pieces));
  return {
    wrong: own ?? lines.wrong?.(things, play.island, laws, helped) ?? null,
    stuck: own ?? lines.stuck?.(things, play.island, helped) ?? null,
    hints: hintsFor(index + 1, things, play.island, helped),
  };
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

  it("names the tempting wrong move on the first two crates, and recovers from it", () => {
    const said = (play: Play, index: number, pieces: readonly number[]) => {
      const things = pieces.map((line) => play.island.line(line));
      const lines = CRATE_LINES[index]!;
      return {
        wrong: lines.wrong?.(things, play.island, undefined, true) ?? null,
        h: lines.stuck?.(things, play.island, true) ?? null,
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
    expect(wrong(nest, 0, one.pieces)).toMatch(/not a map anymore/);
    nest.rewrite(map!, "map");
    expect({ holds: one.holds(), changes: one.changes() }).toEqual({ holds: true, changes: 2 });
    // Light enough for the wind is light enough to burn: the fire on the ledge gets there first.
    const ledge = afterBottles();
    const two = unpack(ledge, 1);
    const [coin] = two.pieces;
    ledge.rewrite(coin!, "kite");
    expect(ledge.thing(coin!)).toMatchObject({ word: "ash", where: "ledge" });
    expect(wrong(ledge, 1, two.pieces)).toMatch(/fire catches flammable things before the wind/);
    // H, after the keeper has said why, leads back.
    expect(said(ledge, 1, two.pieces).h).toMatch(/Change the ash/);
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
      h: expect.stringMatching(/Change the ash/),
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
          said: !!CRATE_LINES[index]!.wrong?.(things, play.island, undefined, true),
          recovery: !!CRATE_LINES[index]!.stuck?.(things, play.island, true),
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
      helped?: boolean,
    ) =>
    (times: number) =>
      Array.from({ length: times }, () =>
        crateHint(opened(index + 1, pieces, helped), play.island, ui),
      );

  it("has H after a chapter four trap say where to look, then the rule, then the answer, and keep the answer", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 18);
    play.rewrite(pieces[0]!, "fish");
    expect(play.thing(pieces[0]!).where).toBe("ledge");
    const said = askH(play, 18, pieces)(4);
    expect(said.slice(0, 3)).toEqual([
      expect.stringMatching(/^Look up on Gull Rock!/),
      expect.stringMatching(
        /^Heavy things fall off Gull Rock into the bay, and floating things drift ashore from there\.$/,
      ),
      expect.stringMatching(
        /^The fish's stuck on Gull Rock\..*fish\. Then carry it into the hearth\.$/,
      ),
    ]);
    expect(said[3]).toBe(said[2]);
  });

  it("leads crate 19's crab home from Gull Rock and on to the hearth, past the lit fire, on either island", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces, holds } = unpack(play, 18);
      const [crab] = pieces;
      expect(rockFire(play)).toBeTypeOf("number");
      play.rewrite(crab!, "fish");
      // The answer's first move: off Gull Rock, as a stone that floats or an anchor that sinks.
      play.rewrite(crab!, raft ? "anchor" : "stone");
      expect(play.thing(crab!).where).toBe(raft ? "bay-floor" : "bay");
      const said = askH(play, 18, pieces)(2);
      expect({ raft, said }).toEqual({
        raft,
        said: Array(2).fill(
          raft
            ? "The anchor's down on the bay floor. Change it to plank so it floats up and drifts ashore, then to fish. Then carry it into the hearth."
            : "The stone's floating in the bay where you can reach it. Pick it up, drop it on the sand, then change it to fish. Then carry it into the hearth.",
        ),
      });
      // Following it: home, a fish, carried in, and the embers left lit.
      if (raft) play.rewrite(crab!, "plank");
      else play.move(crab!, "pack").move(crab!, "beach");
      expect(isShore(play.thing(crab!).where)).toBe(true);
      play.rewrite(crab!, "fish").move(crab!, "pack");
      if (play.island.gateOpen) play.move(LINES.key, "pack").move(LINES.key, "north-shore");
      play.move(crab!, "hearth");
      expect({ raft, holds: holds() }).toEqual({ raft, holds: true });
    }
  });

  it("gives crate 20's H a way back for a nest sunk in the strait", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 19);
      const [map, nest, anchor] = pieces;
      play.rewrite(map!, "anchor").rewrite(anchor!, "map");
      expect(isShore(play.thing(anchor!).where)).toBe(true);
      // The sticks, carried to the north shore as something heavy, and thrown in the strait.
      play.move(nest!, "pack").rewrite(nest!, "anchor").move(nest!, "strait-1");
      expect(play.thing(nest!).where).toBe("strait-floor-1");
      expect({ raft, said: askH(play, 19, pieces)(1) }).toEqual({
        raft,
        said: [
          "The anchor's down on the strait floor. Change it to nest so it floats up and drifts ashore.",
        ],
      });
    }
  });

  it("ends no line of crate 21's way back with a space", () => {
    const play = afterBottles(true);
    const { pieces } = unpack(play, 20);
    const [crab] = pieces;
    play.rewrite(crab!, "fish").rewrite(crab!, "stone");
    expect(play.thing(crab!).where).toBe("bay-floor");
    expect(askH(play, 20, pieces)(1)).toEqual(["Change the stone to anchor."]);
  });

  it("has crate 19's H give the way back once the piece its lid meant has been named", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 18);
    const [crab, embers] = pieces;
    // The crab as ash and the embers piece as a fish, both at the hearth.
    play.move(crab!, "hearth").rewrite(crab!, "ash").rewrite(embers!, "fish");
    expect([crab, embers].map((line) => play.thing(line!).where)).toEqual(["hearth", "hearth"]);
    const own = meant(19, [play.thing(crab!), play.thing(embers!)], play.island);
    expect(own).toMatch(/^That fish was originally the embers\./);
    const ui = { hint: 0, told: new Set<string>([own!]) };
    expect(askH(play, 18, pieces, ui)(2)).toEqual(Array(2).fill("Change the ash to fish."));
  });

  it("has crate 22's lines name no pack row when the person wrote a piece before the helper", () => {
    const play = afterBottles();
    const crate = { ...CRATES[21]!, packed: undefined };
    const { pieces, holds } = unpack(play, 21, false, false, crate);
    const [map, nest, bottle] = pieces;
    // During the read line, the map as a plank: the helper leaves the crate be.
    play.rewrite(map!, "plank");
    const open = opened(22, pieces, false);
    const row = { ...open, line: 0, since: 0, lines: null, fair: true, world: "w" };
    expect(crates(play.island, [row], true, "w").next).toBeNull();
    const ui = { hint: 0, told: new Set<string>() };
    const said = askH(play, 21, pieces, ui, false)(3);
    expect(said.filter((line) => /pack row|rows say pack|Undo edit/.test(line))).toEqual([]);
    // Following the last: the bottle as a lantern, the nest as anything else, and back.
    expect(said[2]).toMatch(/^Change the bottle to lantern\. Change the nest to something else/);
    play.rewrite(bottle!, "lantern").rewrite(nest!, "plank");
    expect(askH(play, 21, pieces, ui, false)(1)).toEqual([
      "It's on the shore. Change the plank to map.",
    ]);
    play.rewrite(map!, "map");
    expect(askH(play, 21, pieces, ui, false)(1)).toEqual([
      "It's on the shore. Change the plank to nest.",
    ]);
    play.rewrite(nest!, "nest");
    expect(holds()).toBe(true);
    // A bottle that comes home as a bottle wasn't taken back by an Undo.
    const again = afterBottles();
    const second = unpack(again, 21, false, false, crate).pieces;
    again.rewrite(second[1]!, "plank");
    const write = again.lines.at(-1)!;
    expect(causeOf(opened(22, second, false), again.island, new Set(), write, "x")).toBeNull();
  });

  it("has crate 23's H follow the way back once the gull ate too soon, never the opening plan", () => {
    const play = afterBottles();
    const { pieces, holds, changes } = unpack(play, 22);
    const [lens, crab, other] = pieces;
    play.rewrite(crab!, "fish").rewrite(lens!, "coin").rewrite(other!, "coin");
    const press = askH(play, 22, pieces);
    expect(press(3)).toEqual([
      expect.stringMatching(/^Look at Gull Rock\./),
      expect.stringMatching(/^A full gull ignores shiny things\./),
      expect.stringMatching(/^Turn the gull's fish into a lantern/),
    ]);
    // Halfway back: the gull's hungry, and both coins are home.
    play.rewrite(crab!, "lantern");
    expect(press(2)).toEqual(Array(2).fill(expect.stringMatching(/^Toss a coin into the bay/)));
    play.move(lens!, "pack").move(lens!, "bay");
    expect(play.thing(lens!).where).toBe("ledge");
    expect(press(2)).toEqual(
      Array(2).fill(`A coin's up there. Now change line ${crab} on Gull Rock to fish.`),
    );
    play.rewrite(crab!, "fish");
    expect({ holds: holds(), changes: changes() }).toEqual({ holds: true, changes: 5 });
  });

  it("says crate 24's coin line only until something feeds the gull", () => {
    const play = afterBottles();
    const { pieces } = unpack(play, 23);
    const [bottle, coin, map] = pieces;
    play.rewrite(map!, "lens");
    expect(keeperSays(play, 23, pieces).wrong).toMatch(/dropped before anything fed the gull/);
    // Fed now, with the coin still up there: the line is done, and H leads home.
    play.move(bottle!, "pack").rewrite(bottle!, "fish").move(bottle!, "bay");
    expect([play.thing(bottle!).where, play.thing(coin!).where]).toEqual(["ledge", "ledge"]);
    expect(keeperSays(play, 23, pieces)).toMatchObject({
      wrong: null,
      stuck: [
        expect.stringMatching(/^Look up on Gull Rock! The coin ended up there\./),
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
      wrong: expect.stringMatching(/^Oops, the lantern's a bottle again!/),
      stuck: expect.arrayContaining(["Change the bottle back to lantern."]),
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
        said: `That lens was originally the nest. This crate expects line ${map} to be the lens.`,
      });
      // Two lenses, and only the nest's in the strait: the keeper still says which.
      fourteen.rewrite(map!, "lens");
      expect(wrong(fourteen, 13, lens.pieces)).toBe(
        `That lens was originally the nest. This crate expects line ${map} to be the lens.`,
      );
      // Crate 15's compass entry counts the bread or the compass, never the nest's plank.
      const fifteen = afterBottles(raft);
      const coins = unpack(fifteen, 14);
      const [, , compass, nest15] = coins.pieces;
      fifteen.rewrite(nest15!, "plank").rewrite(nest15!, "compass");
      expect({ raft, holds: coins.holds(), said: wrong(fifteen, 14, coins.pieces) }).toEqual({
        raft,
        holds: false,
        said: `That compass was originally the nest. This crate expects line ${compass} to be the compass.`,
      });
      // Crate 18 counts its own map, not old ash on Gull Rock written as one.
      const eighteen = afterBottles(raft);
      const lid = unpack(eighteen, 17);
      eighteen.rewrite(rockFire(eighteen), "map");
      expect({ raft, holds: lid.holds(), said: wrong(eighteen, 17, lid.pieces) }).toEqual({
        raft,
        holds: false,
        said: `That map isn't from this crate! This crate needs its own map (line ${lid.pieces[0]}).`,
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
        `That map was originally the nest. This crate expects line ${bottle} to be the map.`,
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
        said: '"Home" means the shore. Carry the compass down onto the sand.',
      });
      play.move(compass!, "pack");
      expect(keeperSays(play, 14, crate.pieces).stuck).toBe("Drop the compass on the sand.");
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
          "Drop the stone on the sand, then change it to fish.",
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
    const open = opened(index + 1, pieces);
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
      const open = opened(index + 1, pieces);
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
        expect(
          said.slice(0, 2).some((line) => /Put the key on the gate to open it\./.test(line)),
        ).toBe(true);
      }
  });

  it("has H skip no hint when it was pressed before the first move", () => {
    for (let index = 2 * CHAPTER; index < CRATES.length; index++)
      for (const raft of [false, true]) {
        const play = afterBottles(raft);
        const { pieces } = unpack(play, index);
        const open = opened(index + 1, pieces);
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
          feeds: said.filter((line) => /bread would feed|feed it/i.test(line)),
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
      expect({ raft, stale: said.filter((line) => /Change the nest/.test(line)) }).toEqual({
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
          "The draft caught it! With the key on the gate, wind pulls embers onto the shelf and ignites anything flammable there.",
        ],
      });
    }
  });

  it("says crate 18's map line when another map is written on Gull Rock, and once", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 17);
      const map = `That map isn't from this crate! This crate needs its own map (line ${pieces[0]}).`;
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
      expect(causeOf(opened(18, pieces), play.island, new Set(), burn, "lantern")).toBe(map);
    }
  });

  it("moves H on from crate 18's map line once it's been said", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 17);
      play.rewrite(rockFire(play), "map");
      const map = `That map isn't from this crate! This crate needs its own map (line ${pieces[0]}).`;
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
        '"Home" means the shore. Carry the compass down onto the sand.',
      ]);
      play.move(bread!, "pack");
      expect(pressH(play, 14, pieces, 1)).toEqual(["Drop the compass on the sand."]);
      play.rewrite(bread!, "plank").move(bread!, "beach");
      expect(pressH(play, 14, pieces, 1)).toEqual([
        "It's on the shore. Change the plank to compass.",
      ]);
    }
  });

  it("says why crate 15's trap burned, naming the bread, and no burn line for a change that burns nothing", () => {
    for (const raft of [false, true]) {
      const play = afterBottles(raft);
      const { pieces } = unpack(play, 14);
      const [, bread, , nest] = pieces;
      expect(causes(play, 14, pieces, () => play.rewrite(nest!, "plank"))).toEqual([
        "The bread went up in smoke next to Gull Rock's fire. Anything flammable turns to ash up there!",
        "The coin's with the gull, and the bread and compass turned to ash by the fire! Bread goes up in smoke before the compass drops.",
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
        expect(pressH(play, 16, crate.pieces, 1)[0]).toMatch(/Take the key off and hold it/);
      play.move(LINES.key, "pack").move(LINES.key, "north-shore");
      expect(pressH(play, 16, crate.pieces, 1)).toEqual([
        `The gate's shut, so there's no draft. Change line ${nest} to embers.`,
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
        "The gull needs to be hungry. Change every fish on Gull Rock to something else, then toss the coin in.",
      );
      play.move(coin!, "pack");
      expect(h()).toBe(
        "The gull needs to be hungry. Change every fish on Gull Rock to something else, then toss the coin in.",
      );
      play.rewrite(fed!, "ash").rewrite(fish!, "ash");
      expect(h()).toBe("The gull's hungry now! Toss the coin into the water.");
    }
  });

  it("has crate 11's keeper read the island as it is, at every step of every route", () => {
    // [the keeper's line, H's line ahead of the hints] before each step. Null H means the hints are heard: where to
    // look, then the rule.
    const back =
      "Change it to plank so it floats up. Carry it to the north shore, change it to lens, and toss it into the strait.";
    const [start, down, carry, toss] = [
      [null, null],
      ["Down to the bay floor! A lens is shiny, but it's heavy too.", back],
      [null, "Carry it to the north shore, change it to lens, and toss it into the strait."],
      [null, "Toss the lens into the strait from the north shore."],
    ];
    // Where stones float, a stone off Gull Rock comes up in reach.
    const up = (raft: boolean) => [
      null,
      `The fish's stuck on Gull Rock. Change it to ${raft ? "anchor so it drops into the bay" : "stone so it drops into the bay and floats"}.`,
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
        blocked(play.island, crate)?.startsWith("This crate needs Gull Rock's fire lit")
          ? [index + 1]
          : [],
      );
      expect({ raft, waits }).toEqual({ raft, waits: [15] });
      expect(blocked(play.island, CRATES[14]!)).toBe(
        "This crate needs Gull Rock's fire lit. Light a fire up there first!",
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
      "This crate unpacks at the shelf, and something there would react with it. Clear that spot first.",
    );
    expect(blocked(play.island, CRATES[4]!)).toBeNull();
    // A crate that gives the gull something waits for it to be hungry; one that lands its own fish feeds it.
    expect(blocked(play.island, CRATES[7]!)).toMatch(/gull's already full/);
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
    // A phone's copy is never where world.json changes, and may be behind the computer's: it keeps the mark and waits.
    expect(crates(new Island([box], play.rules), [open], true, "x", "Laws differ.")).toMatchObject({
      next: null,
      blocked: "Laws differ.",
    });
    expect(
      crates(new Island([box], play.rules), [open], true, "w", "Laws differ.").blocked,
    ).toBeNull();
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
        "Anything heavy sinks as soon as it hits the water.",
        "Change the plank to anchor. Carry it to the beach and toss it into the bay.",
        "Change the plank to anchor. Carry it to the beach and toss it into the bay.",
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
        "Embers only stay lit in the hearth. Anywhere else, they fizzle out!",
      ]);
      expect(askH(play, 18, pieces)(3)).toEqual([
        expect.stringMatching(/^Look at the ash on the shelf\. The embers went out!$/),
        "Embers only stay lit in the hearth, and the draft blows them out when the key's on the gate.",
        "Carry the ash back to the hearth. Take the key off the gate, then change the ash back to embers.",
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
        "Change the feather to fish. Carry it into the hearth. Put the key on the gate to get in.",
      ),
    );
    const ballast = afterBottles();
    const [fish] = unpack(ballast, 20).pieces;
    ballast.rewrite(fish!, "fish");
    expect(ballast.thing(fish!).where).toBe("ledge");
    expect(askH(ballast, 20, [fish!])(3)).toEqual(
      Array(3).fill("Change the fish to anchor. It'll drop off Gull Rock into the bay and sink."),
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
      "Crack! Something heavy broke the nest, and the sticks floated ashore.",
    ]);
    expect(play.thing(nest!).word).toBe("sticks");
    for (const said of askH(play, 19, pieces)(4)) expect(said).not.toMatch(/map to anchor/);
    // With the nest back, the old anchor is all that's left, though it hasn't moved.
    play.rewrite(nest!, "nest");
    expect(askH(play, 19, pieces)(2)).toEqual(
      Array(2).fill("Change the old anchor on the bay floor to map so it floats home."),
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
        "This crate unpacks into the nest, so clear out whatever's in there first.",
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

  it("reads the work summary from morning or chapter one's end, until every crate is brought", () => {
    // Before morning, chapter one asks nothing of work.
    expect(looksForWork(7, 0)).toBe(false);
    expect(looksForWork(7, CHAPTER - 1)).toBe(false);
    // At morning, so its card can offer the switch and see it turned on.
    expect(looksForWork(8, 0)).toBe(true);
    expect(looksForWork(8, CHAPTER - 1)).toBe(true);
    // Chapter one's end, even with morning undone.
    expect(looksForWork(7, CHAPTER)).toBe(true);
    // Every crate brought: nothing left to look for.
    expect(looksForWork(8, CRATES.length)).toBe(false);
    expect(looksForWork(7, CRATES.length)).toBe(false);
  });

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
    expect(broughtBy(page(1))).toBe("A page you wrote brought this crate in.");
    expect(broughtBy({ id: 2, kind: "app", by: "agent", first: true })).toBe(
      "An app your agent approved brought this crate in. First time!",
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
    const { db, call, readBottles, skipTo, changes, version, move, open } = ledger();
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
    // The row says whether the helper packed, so a reload knows without reading where the pieces lie.
    const helped = () => db.prepare(`SELECT "helped" FROM "crates" WHERE "crate"=22`).get()!.helped;
    // Only the crate's own pieces, and only the helper's words.
    refused(() => pack(nest!, "lens"), "invalid_input");
    refused(() => pack(map!, "anchor"), "invalid_input");
    refused(() => pack(bottle!, "lens"), "invalid_input");
    expect(helped()).toBe(0);
    const lantern = pack(bottle!, "lantern");
    expect(helped()).toBe(1);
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
    // History still holds the pack rows.
    expect(helped()).toBe(1);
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
    // Once the crate is kept, History's Undo of the lantern's Undo says so, and still does with crate 23 open.
    const kept = () =>
      expect(() => undo(bottle!, bottled)).toThrow(
        expect.objectContaining({
          code: "stale_record",
          message: expect.stringMatching(/That crate is already cleared\./),
        }),
      );
    kept();
    db.exec(`UPDATE "things" SET "place"='kept' WHERE "place"='ledge'`);
    open(23);
    kept();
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

  it("keeps crate 22 at par with the words written back, as on a phone, which has no History", () => {
    const { call, readBottles, skipTo, changes, version, move, open } = ledger();
    const rewrite = rewriter(call, version);
    readBottles();
    skipTo(22);
    const [map, nest, bottle] = open(22);
    for (const [id, word] of [
      [bottle!, "lantern"],
      [map!, "lens"],
    ] as const)
      call("pack", {
        id,
        expectedVersion: version(id),
        values: { [WORD_FIELD]: word },
        helper: true,
      });
    rewrite(nest!, "sticks", "high");
    for (const line of [map!, bottle!, nest!]) move(line, "bay");
    move(map!, "bay-floor");
    move(bottle!, "beach");
    move(nest!, "beach");
    // The person's own Word edits in Things, one change each, where History's Undo edits were.
    rewrite(map!, "map");
    rewrite(nest!, "nest");
    expect(changes()).toBe(2);
    move(map!, "bay");
    move(map!, "beach");
    expect(call("keep", { crate: 22 })).toEqual({ crate: 22, lines: CRATES[21]!.par });
  });

  it("says on a phone only lines the keeper has", () => {
    const keeper = readFileSync(join(here, "game", "keeper.ts"), "utf8");
    for (const line of Object.keys(AWAY_LINES)) expect(keeper, line).toContain(line);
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

  const context = (canvas: Recorded) => canvas.getContext() as unknown as CanvasRenderingContext2D;
  // A frame on art at world size, the page's, and an overlay at the device's: one canvas at one to one.
  const frameAt = (scale: number, width: number, height: number, now: number, still: boolean) => {
    const scene = openingScene(world);
    scene.game.update(now, 0);
    const art = recordingCanvas(Math.ceil(width / scale), Math.ceil(height / scale));
    const over = scale > 1 ? recordingCanvas(width, height) : art;
    restLight();
    const drew = draw(context(art), context(over), { ...scene, scale, reducedMotion: still });
    return { art, over, drew };
  };

  it("draws the island's art at world size, and nothing over it with nothing to say", () => {
    for (const [scale, width, height, past] of [
      [4, 1920, 1080, false],
      [5, 1366, 771, false],
      [4, 3000, 2400, true],
    ] as const) {
      const { art, over, drew } = frameAt(scale, width, height, 0, true);
      // The page scales the art up: nothing is copied at the device's resolution.
      expect(art.calls.filter((call) => call.name === "drawImage").length).toBeGreaterThan(10);
      const marks = over.calls.filter(
        (call) => call.name !== "setTransform" && call.name !== "clearRect",
      );
      expect(marks).toEqual([]);
      expect(drew).toBe(false);
      // Still water covers the island, so only art past its edge is filled with the background first.
      const first = art.calls.find((call) => call.name === "fillRect")!;
      expect(first.args.join() === [0, 0, art.width, art.height].join()).toBe(past);
      expect(art.width * scale).toBeGreaterThanOrEqual(width);
      expect(art.height * scale).toBeGreaterThanOrEqual(height);
    }
  });

  it("finds the world pixel under every device pixel of a view that doesn't divide by the scale", () => {
    // 1072 device pixels at three to a world pixel: the art's last column shows only one of its three.
    const view = { width: 1072, height: 724 };
    const { art } = frameAt(3, view.width, view.height, 0, true);
    expect([art.width, art.height]).toEqual([358, 242]);
    const moved = art.calls.find((call) => call.name === "setTransform" && call.args[4] !== 0)!;
    const [left, top] = [-(moved.args[4] as number), -(moved.args[5] as number)];
    const frame = { camera: openingScene(world).camera, scale: 3 };
    // The page shows art pixel n over device pixels 3n to 3n + 2, from the view's corner.
    for (let x = 0; x < view.width; x++)
      expect(Math.floor(worldPoint(x, 0, frame, view).x)).toBe(left + Math.floor(x / 3));
    for (let y = 0; y < view.height; y++)
      expect(Math.floor(worldPoint(0, y, frame, view).y)).toBe(top + Math.floor(y / 3));
    expect(tileAt(1071, 723, frame, view)).toEqual({
      x: Math.floor((left + 357) / TILE),
      y: Math.floor((top + 241) / TILE),
    });
  });

  it("draws straight onto a canvas at one device pixel per world pixel, as the poster does", () => {
    const shown = frameAt(1, 704, 528, 0, true).art;
    const copies = shown.calls.filter((call) => call.name === "drawImage");
    // The terrain lands on the canvas itself, cut to the view, and nothing is copied over the whole canvas after.
    const whole = (call: (typeof copies)[number]) => {
      const source = call.args[0] as Recorded;
      return source.width === 704 && source.height === 528;
    };
    expect(copies.some((call) => whole(call) && call.args.length === 9)).toBe(true);
    expect(copies.some((call) => call.args.length === 5 && call.args[3] === 704)).toBe(false);
  });

  it("draws chapter four's moored boat and Wren in the art, and only Wren's name over it, when in view", () => {
    for (const [width, height, scale] of [
      [1280, 800, 4],
      [360, 640, 2],
    ] as const)
      for (const near of [true, false]) {
        const scene = openingScene(world);
        const camera = near ? MOORING : scene.camera;
        const art = recordingCanvas(width / scale, height / scale);
        const over = recordingCanvas(width, height);
        restLight();
        // A later load: the boat is already in, and Wren is ashore. Away from the beacon, neither is drawn.
        const frame = { ...scene, camera, scale, reducedMotion: false, westLight: 4, westFrom: 0 };
        expect(draw(context(art), context(over), frame)).toBe(near);
        for (const sprite of [wren("night"), sailboat("night")])
          expect(
            art.calls.some((call) => call.name === "drawImage" && call.args[0] === sprite),
          ).toBe(near);
        expect(art.calls.some((call) => call.name === "fillText")).toBe(false);
        expect(
          over.calls.filter((call) => call.name === "fillText").map((call) => call.args[0]),
        ).toEqual(near ? ["Wren"] : []);
        if (near) {
          // The next frame clears what this one drew over the art, a pixel more all round, and no more.
          const [x, y, w, h] = over.calls.find((call) => call.name === "fillRect")!
            .args as number[];
          const corner = worldPoint(0, 0, { camera, scale }, over);
          over.calls.length = 0;
          expect(draw(context(art), context(over), { ...frame, westLight: 0 })).toBe(false);
          expect(over.calls.find((call) => call.name === "clearRect")!.args).toEqual([
            (x! - corner.x) * scale - 1,
            (y! - corner.y) * scale - 1,
            w! * scale + 2,
            h! * scale + 2,
          ]);
        }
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
    const still = [0, 260, 520, 9000].map((now) => flags(frameAt(1, 704, 528, now, true).art));
    for (const seen of still) expect(seen).toEqual([pennant(0, "night")]);
    const moving = [0, 260, 520].map((now) => flags(frameAt(1, 704, 528, now, false).art)[0]);
    expect(new Set(moving).size).toBe(3);
  });

  it("composes the foam again only round the stream when the stream alone has moved", () => {
    const canvas = recordingCanvas(WIDTH * TILE, HEIGHT * TILE);
    const ctx = canvas.getContext() as unknown as CanvasRenderingContext2D;
    const island = { x: 0, y: 0, w: WIDTH, h: HEIGHT };
    // A new view composes it all.
    drawWater(ctx, "lit", 1100, { x: 0, y: 0, w: 1, h: 1 });
    drawWater(ctx, "lit", 1100, island);
    const sources = canvas.calls.map((call) => call.args[0] as Recorded);
    const layer = sources.find((source) =>
      source.calls?.some((call) => call.name === "drawImage"),
    )!;
    const scratch = layer.calls.find((call) => call.name === "drawImage")!.args[0] as Recorded;
    const masks = scratch.calls
      .filter((call) => call.name === "drawImage")
      .map((call) => call.args);
    expect(masks.slice(-5).map((args) => args.slice(1, 5))).toEqual(
      Array(5).fill([0, 0, WIDTH * TILE, HEIGHT * TILE]),
    );
    // The stream is the fourth layer. Between these frames it moves on a pixel; the sea, bay, strait and glitter don't.
    const alpha = (masks.at(-2)![0] as Recorded).image!.data;
    const [xs, ys]: number[][] = [[], []];
    for (let p = 0; p < alpha.length / 4; p++)
      if (alpha[p * 4 + 3]) {
        xs.push(p % (WIDTH * TILE));
        ys.push(Math.floor(p / (WIDTH * TILE)));
      }
    const [left, top] = [xs, ys].map((v) => v.reduce((a, b) => Math.min(a, b)));
    const [right, bottom] = [xs, ys].map((v) => v.reduce((a, b) => Math.max(a, b)) + 1);
    const rect = [left, top, right! - left!, bottom! - top!];
    expect(rect[2]! * rect[3]!).toBeLessThan((WIDTH * TILE * HEIGHT * TILE) / 4);
    scratch.calls.length = 0;
    drawWater(ctx, "lit", 1130, island);
    const cleared = scratch.calls
      .filter((call) => call.name === "clearRect")
      .map((call) => call.args);
    const masked = scratch.calls
      .filter((call) => call.name === "drawImage")
      .map((call) => call.args.slice(1));
    expect(cleared).toEqual(Array(5).fill(rect));
    expect(masked).toEqual(Array(5).fill([...rect, ...rect]));
  });

  it("keeps every light's water once baked, so going back to a light never bakes it again", () => {
    const lights = ["night", "lit", "grey", "morning"] as const;
    const first = lights.map((light) => waterBase(light));
    expect([...bakedWaterLights()].sort()).toEqual([...lights].sort());
    expect(lights.map((light) => waterBase(light))).toEqual(first);
    // Every pixel of still water is opaque, so the frame needs no background under it, and each light colours it its
    // own way.
    const pixels = first.map((canvas) => (canvas as unknown as Recorded).image!.data);
    for (const data of pixels) expect(data.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true);
    expect(pixels[0]).not.toEqual(pixels[3]);
  });

  it("bakes the next light ahead a band of rows at a time, the same as all at once", async () => {
    // Two copies of the art that haven't baked a thing yet.
    const fresh = async () => {
      vi.resetModules();
      return [await import("./game/render.ts"), await import("./game/art.ts")] as const;
    };
    const [[render, banded], [, whole]] = [await fresh(), await fresh()];
    // At night, the next light is the lamp's.
    const next = render.nextLight(openingScene(world).island, false)!;
    expect(next[0]).toBe("lit");
    const steps = banded.bakeAhead(...next, 24);
    let paused = 0;
    while (!steps.next().done) paused++;
    // A pause after each band but a picture's last, for the still water, its two rings of foam and the terrain.
    expect(paused).toBe(4 * (Math.ceil((HEIGHT * TILE) / 24) - 1));
    expect(banded.bakedWaterLights()).toEqual(["lit"]);
    expect(banded.bakeAhead(...next, 24).next().done).toBe(true);
    const pictures = (art: typeof banded) => {
      const canvas = recordingCanvas(WIDTH * TILE, HEIGHT * TILE);
      art.drawWater(context(canvas), "lit", 0, { x: 0, y: 0, w: WIDTH, h: HEIGHT });
      const drawn = [
        ...canvas.calls.map((call) => call.args[0]),
        art.terrain(...next),
      ] as Recorded[];
      return drawn.flatMap((source) => (source.image ? [source.image.data] : []));
    };
    const bytesOf = (data: Uint8ClampedArray) =>
      Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const ahead = pictures(banded);
    const full = pictures(whole);
    expect(ahead).toHaveLength(4);
    expect(full).toHaveLength(4);
    for (let i = 0; i < ahead.length; i++)
      expect(bytesOf(ahead[i]!).equals(bytesOf(full[i]!))).toBe(true);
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

  it("hisses when water or a lack of fuel puts a fire out, and cracks when the nest breaks", () => {
    expect(stepSound("burn", "doused")).toBe("douse");
    expect(stepSound("burn", "out")).toBe("hiss");
    expect(stepSound("burn", "visitor")).toBe("burn");
    expect(stepSound("break", "visitor")).toBe("crack");
    expect(stepSound("slide", "visitor")).toBeNull();
  });

  it("keeps brown noise within the range white noise has", () => {
    const brown = makeNoise(48000, true, seeded(3));
    expect(Math.max(...brown.map(Math.abs))).toBeLessThan(3.5);
    expect(brown.some((sample) => sample !== 0)).toBe(true);
  });
});

describe("the island in dohc's window", () => {
  // Open beside the island asks dohc for the Things table by the ID dataset.json gives it, the only name dohc takes.
  it("asks dohc to open Things, and its History", async () => {
    const sent: Record<string, unknown>[] = [];
    let answer: ((event: MessageEvent) => void) | null = null;
    const port = {
      postMessage: (message: Record<string, unknown>) => sent.push(message),
      start() {},
      close() {},
      set onmessage(handler: (event: MessageEvent) => void) {
        answer = handler;
      },
    } as unknown as MessagePort;
    const client = createAppClient({ port });
    const dataset = parseDatasetDefinition(
      JSON.parse(readFileSync(join(here, "dataset.json"), "utf8")),
    );
    const things = dataset.tables.find((table) => table.sqlName === "things")!.tableId;
    for (const [input, history] of [
      [{}, false],
      [{ history: true }, true],
    ] as const) {
      const opened = openThings(client, input);
      expect(sent.at(-1)).toMatchObject({ op: "host.openCollection", table: things, history });
      answer!({ data: { id: sent.at(-1)!.id, ok: true, value: true } } as MessageEvent);
      await expect(opened).resolves.toBe(true);
    }
    client.close();
  });

  // A second press on an Ask Tock button, once the job reached the agent's chat, must not start a second chat for it.
  it("passes each job to the agent's chat once, and asks again for one that didn't get there", async () => {
    const answers: AskAgentResult[] = ["setup", "sent", "sent", "ready", "ready"];
    const asked: (string | undefined)[] = [];
    const client = {
      askAgent: async ({ text }: { text?: string }) => (asked.push(text), answers.shift()!),
    } as unknown as AppClient;
    await expect(askAgent(client, "Teach glider")).resolves.toBe("setup");
    await expect(askAgent(client, "Teach glider")).resolves.toBe("sent");
    await expect(askAgent(client, "Teach glider")).resolves.toBe("sent");
    await expect(askAgent(client, "Teach kite")).resolves.toBe("sent");
    await expect(askAgent(client)).resolves.toBe("ready");
    await expect(askAgent(client)).resolves.toBe("ready");
    expect(asked).toEqual(["Teach glider", "Teach glider", "Teach kite", undefined, undefined]);
  });

  // Ask Tock again, after the agent failed or the edit was rejected, must reach the agent's chat again.
  it("asks again for a job already in a chat when the player retries", async () => {
    const asked: (string | undefined)[] = [];
    const client = {
      askAgent: async ({ text }: { text?: string }) => (asked.push(text), "sent" as const),
    } as unknown as AppClient;
    await expect(askAgent(client, "Teach yacht")).resolves.toBe("sent");
    await expect(askAgent(client, "Teach yacht")).resolves.toBe("sent");
    await expect(askAgent(client, "Teach yacht", { force: true })).resolves.toBe("sent");
    expect(asked).toEqual(["Teach yacht", "Teach yacht"]);
  });
});

describe("Workshop Island's list", () => {
  // Your list starts from the light the player wrote, and follows that record through whatever they change it to.
  it("follows the record in the lamp, and suggests another light that keeps it lit", () => {
    const play = new Play();
    expect(lampRecord(play.things)).toBeUndefined();
    play.write("lantern");
    const line = play.things.at(-1)!.line;
    play.move(line, "pack").move(line, "lamp");
    expect(play.island.lampLit).toBe(true);
    expect(lampRecord(play.things)).toMatchObject({ line, word: "lantern" });
    const lights = lightChoices(play.rules);
    const other = anotherLight(lights, play.rules, "lantern")!;
    expect(other).not.toBe("lantern");
    play.rewrite(line, other);
    expect(lampRecord(play.things)).toMatchObject({ line, word: other });
    expect(play.island.lampLit).toBe(true);
  });

  it("asks for the player's own list, reviewed in one plain line, with nothing else changed", () => {
    expect(jobOf("  bake sale\nsign-ups\u0007 ")).toBe("bake sale sign-ups");
    expect(jobOf("x".repeat(200))).toHaveLength(80);
    const mine = listRequest("bake sale\nsign-ups");
    expect(mine).toMatch(/^Help me keep a list of bake sale sign-ups in dohc\. /);
    // With no job named, the agent asks first rather than guessing one.
    expect(listRequest("  ")).toMatch(/^Ask me what I keep track of/);
    for (const request of [mine, listRequest(""), listRequest("y".repeat(500))]) {
      expect(request).toContain("wait for my OK");
      expect(request).toContain("dohc dataset create");
      expect(request).toContain("dohc dataset createForm");
      expect(request).toContain("Don't publish, share or change anything else");
      expect(request.length).toBeLessThan(2000);
      // oxlint-disable-next-line no-control-regex -- an agent message holds no control characters
      expect(request).not.toMatch(/[\u0000-\u001f\u007f]/);
    }
    // The keeper says the request is in the chat, never that the agent did anything.
    expect(LIST_SENT.length).toBeLessThan(90);
    expect(LIST_SENT).not.toMatch(/made|built|created|done/i);
  });

  it("welcomes a returning player back with the words they taught, and a new one with nothing", () => {
    // A Word is up to 24 characters, so only as many as fit in one line are named.
    const [long, longer] = ["a", "b"].map((end) => `${"w".repeat(23)}${end}`) as [string, string];
    const taught = withFlags({
      boat: { floats: true, carries: true, art: "boat" },
      firefly: { glows: true, art: "lantern" },
      [long]: { art: "stone" },
      [longer]: { art: "stone" },
    });
    expect(taughtWords(world)).toEqual([]);
    expect(taughtWords(taught)).toEqual(["boat", "firefly", long, longer]);
    const fresh = new Play(seeds(), taught);
    expect(welcomeBack(fresh.island)).toBeNull();
    const back = new Play(seeds(), taught).write("lantern");
    const line = back.things.at(-1)!.line;
    back.move(line, "pack").move(line, "lamp");
    expect(back.island.current).toBe(2);
    expect(welcomeBack(new Play(back.things, world).island)).toBeNull();
    const said = welcomeBack(back.island)!;
    expect(said).toBe(`Welcome back! The island still knows "boat", "firefly" and "${long}".`);
    expect(said.length).toBeLessThan(90);
    const one = withFlags({ firefly: { glows: true, art: "lantern" } });
    expect(welcomeBack(new Play(back.things, one).island)).toBe(
      'Welcome back! The island still knows "firefly".',
    );
  });
});
