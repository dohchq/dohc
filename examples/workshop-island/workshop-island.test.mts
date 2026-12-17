import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAppClient, type AppClient, type AskAgentResult } from "dohc/app";
import { EMPTY, MESSAGES } from "./game/bottles.ts";
import { LIST_SENT, anotherLight, jobOf, lampRecord, listRequest } from "./game/bridge.ts";
import { AREAS, CRATES, type Crate } from "./game/crates.ts";
import { askAgent, openThings } from "./game/host.ts";
import { lightChoices } from "./game/keeper.ts";
import { nextReaction } from "./game/laws.ts";
import { Island } from "./game/progress.ts";
import { applyWrite, ON_LAND, type Thing } from "./game/types.ts";
import { ALIASES, FLAGS, SPOTS, kindOf, type Flags, type Kind, type World } from "./game/world.ts";
import { parseDatasetDefinition } from "../../packages/security-contract/src/dataset.ts";
import { Play, here, seeds, world } from "./play.test.mts";

function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Workshop Island contracts", () => {
  it("keeps operations.js spots, bottles, crates, and kinds in step with game modules", () => {
    const source = readFileSync(join(here, "operations.js"), "utf8");
    const spotList = source.match(/const SPOTS = new Set\(\[([^\]]+)\]\)/)![1]!;
    expect([...spotList.matchAll(/"([^"]+)"/g)].map((match) => match[1])).toEqual([...SPOTS]);
    expect(source).toContain(`const BOTTLES = ${MESSAGES.length};`);
    expect(source).toContain(`const EMPTY = "${EMPTY}";`);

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

    const kinds: Record<string, string> = new Function(
      `return ${source.match(/const KINDS = (\{[\s\S]*?\});\n/)![1]}`,
    )();
    const aliases: Record<string, string> = new Function(
      `return ${source.match(/const ALIASES = (Object\.fromEntries\([\s\S]*?\n {2}\));\n/)![1]}`,
    )();
    expect(aliases).toEqual(ALIASES);
    expect(Object.keys(kinds)).toEqual(expect.arrayContaining([...world.words.keys()]));
  });

  it("ships a settled night with every word known and the islet initially out of reach", () => {
    expect(world.problems).toEqual([]);
    expect(nextReaction(seeds(), world, ON_LAND)).toBeNull();
    const island = new Island(seeds(), world);
    expect(island.current).toBe(1);
    expect(island.light).toBe("night");
    for (const thing of seeds()) expect(kindOf(world, thing.word).known).toBe(true);
    for (const kind of world.words.values()) {
      expect(kind.flags.heavy && kind.flags.floats, kind.name).not.toBe(true);
      expect(kind.flags.carries, kind.name).not.toBe(true);
    }
  });

  it("settles arbitrary ledgers without self-rewrites or runaway loops", () => {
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
    for (let round = 0; round < 40; round++) {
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

  it("asks dohc to open Things and deduplicates askAgent jobs until retried", async () => {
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
    const opened = openThings(client, { history: true });
    expect(sent.at(-1)).toMatchObject({ op: "host.openCollection", table: things, history: true });
    answer!({ data: { id: sent.at(-1)!.id, ok: true, value: true } } as MessageEvent);
    await expect(opened).resolves.toBe(true);
    client.close();

    const asked: (string | undefined)[] = [];
    const answers: AskAgentResult[] = ["setup", "sent", "sent"];
    const agentClient = {
      askAgent: async ({ text }: { text?: string }) => (asked.push(text), answers.shift()!),
    } as unknown as AppClient;
    await expect(askAgent(agentClient, "Teach glider")).resolves.toBe("setup");
    await expect(askAgent(agentClient, "Teach glider")).resolves.toBe("sent");
    await expect(askAgent(agentClient, "Teach glider")).resolves.toBe("sent");
    await expect(askAgent(agentClient, "Teach glider", { force: true })).resolves.toBe("sent");
    expect(asked).toEqual(["Teach glider", "Teach glider", "Teach glider"]);
  });

  it("lights the lamp record and sanitizes player list requests", () => {
    const play = new Play();
    expect(lampRecord(play.things)).toBeUndefined();
    play.write("lantern");
    const line = play.things.at(-1)!.line;
    play.move(line, "pack").move(line, "lamp");
    expect(play.island.lampLit).toBe(true);
    const other = anotherLight(lightChoices(play.rules), play.rules, "lantern")!;
    play.rewrite(line, other);
    expect(lampRecord(play.things)).toMatchObject({ line, word: other });
    expect(play.island.lampLit).toBe(true);

    expect(jobOf("  bake sale\nsign-ups\u0007 ")).toBe("bake sale sign-ups");
    expect(jobOf("x".repeat(200))).toHaveLength(80);
    const mine = listRequest("bake sale\nsign-ups");
    expect(mine).toContain("dohc dataset create");
    expect(mine.length).toBeLessThan(2000);
    // oxlint-disable-next-line no-control-regex -- an agent message holds no control characters
    expect(mine).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(LIST_SENT.length).toBeLessThan(90);
  });
});
