import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pennant } from "./game/art.ts";
import { makeNoise } from "./game/audio.ts";
import { EMPTY, MESSAGES, bottles } from "./game/bottles.ts";
import { AREAS, CRATES, workTide, type Crate, type Heard } from "./game/crates.ts";
import { nextReaction, settle } from "./game/laws.ts";
import { OPENING, openingScene } from "./game/opening.ts";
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
import { ON_LAND } from "./game/types.ts";
import { LINES, SPOTS, kindOf, parseWorld, type Spot } from "./game/world.ts";
import {
  Play,
  afterBottles,
  gullsFish,
  here,
  islands,
  morning,
  parOf,
  rockFire,
  seeds,
  unpack,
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

// Crates ---------------------------------------------------------------------------------------------------------

// What the keeper says of an open crate, as the app asks: the line for a piece its lid doesn't mean first, then the
// crate's own, with the laws that acted on its pieces since the person's last change.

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

  // Chapter two: each crate's first idea is a chapter one law, and it costs one change over par on either island.

  // Chapter three: each first idea is a route from chapters one and two, and the second law in its chain undoes it.

  // H on a crate open on the table, pressed `times` times, remembering what it said.

  // H as the app asks it, from the island as it is: each line it says is heard, as is the line that said why.
  // Why a crate's piece went wrong, as each step of any change plays while it's open.

  // Round 3: each of these failed on 8d7dd8401.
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
});
