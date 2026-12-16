import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  authorizeMigration,
  verifyDatasetSchema,
} from "../../../../packages/app-backend-runtime/src/migration";
import { DEFAULT_LIMITS } from "../../../../packages/app-backend-runtime/src/protocol";
import {
  CRATE_OPEN,
  ISLAND_BOOKKEEPING,
  UNRECOGNIZED,
  collectionKey,
  createIslandUpdate,
  formatWorld,
  islandFileHash,
  mergeWorld,
  planIslandUpdate,
  workshopIslandUpdateRefusal,
  type IslandRelease,
} from "./workshopIslandUpdate";

const EXAMPLE_ROOT = resolve(import.meta.dirname, "../../../../examples/workshop-island");
// Release 3's Collection files, as nightly 203 shipped them.
const RELEASE_3 = resolve(import.meta.dirname, "fixtures/workshop-island-3");
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
const releases = (): IslandRelease[] =>
  JSON.parse(text(readFileSync(join(EXAMPLE_ROOT, "releases.json")))).releases;

// The island as Play and Add copy it, by its path in the island folder.
async function islandFiles(root: string) {
  const files = new Map<string, Uint8Array>();
  for (const name of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!name.isFile() || name.name.endsWith(".test.mts")) continue;
    const path = join(name.parentPath, name.name)
      .slice(root.length + 1)
      .replaceAll("\\", "/");
    if (ISLAND_BOOKKEEPING.has(path.split("/")[0]!)) continue;
    files.set(path, await readFile(join(root, path)));
  }
  return files;
}

const collectionOf = (files: ReadonlyMap<string, Uint8Array>) =>
  collectionKey(
    describeDatasetRevision({
      definition: parseDatasetDefinition(JSON.parse(text(files.get("dataset.json")!)), {
        descriptorPath: "workshop-island/dataset.json",
      }),
      revision: 1,
      schemaSql: text(files.get("schema.sql")!),
      operationSource: text(files.get("operations.js")!),
    }),
  );

describe("the release record", () => {
  it("describes the island this build ships as its last release", async () => {
    const files = await islandFiles(EXAMPLE_ROOT);
    const last = releases().at(-1)!;
    expect(
      Object.fromEntries([...files].map(([path, bytes]) => [path, islandFileHash(bytes)])),
      "The island changed. Add a release to examples/workshop-island/releases.json.",
    ).toEqual(last.files);
    expect(last.collection).toBe(collectionOf(files));
    expect(last.world).toEqual(JSON.parse(text(files.get("world.json")!)));
    expect(last.notes.length).toBeGreaterThan(0);
  });

  it("numbers releases in order, each with notes and its own files", () => {
    const all = releases();
    expect(all.map((release) => release.id)).toEqual(all.map((_, index) => index + 1));
    for (const release of all)
      expect(release.notes.length, `release ${release.id}`).toBeGreaterThan(0);
  });

  it("has a migration from exactly each release whose next one changes the schema", async () => {
    const all = releases();
    const expected = all
      .slice(0, -1)
      .filter(
        (release, index) => release.files["schema.sql"] !== all[index + 1]!.files["schema.sql"],
      )
      .map((release) => `${release.id}.sql`);
    expect((await readdir(join(EXAMPLE_ROOT, "migrations"))).toSorted()).toEqual(expected);
  });
});

// operations.js on a real SQLite ledger, the way the host runs it.
function operations(db: DatabaseSync, source: string) {
  const sandbox: { operations?: Record<string, (ctx: unknown, input: unknown) => unknown> } = {};
  runInNewContext(source, sandbox);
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
  const thing = (line: number) =>
    db
      .prepare('SELECT "place", "_record_version" AS version FROM "things" WHERE "line"=?')
      .get(line) as { place: string; version: number };
  const move = (line: number, to: string) =>
    call("move", { line, version: thing(line).version, from: thing(line).place, to });
  // Carries a crate on the shore up onto the barrel and opens it.
  const open = (crate: number, line: number) => {
    move(line, "pack");
    move(line, "barrel");
    call("unpack", { crate, line, world: "w" });
  };
  return { call, open };
}

describe("upgrading a shipped island's Collection", () => {
  it("keeps release 3's progress, matches this build's schema, and still runs release 3's code", async () => {
    const all = releases();
    const head = await islandFiles(EXAMPLE_ROOT);
    const old = {
      schema: text(await readFile(join(RELEASE_3, "schema.sql"))),
      operations: text(await readFile(join(RELEASE_3, "operations.js"))),
    };
    // Every release before the first with this build's schema shipped release 3's, so this one upgrade covers
    // them all, and every release from it on needs none.
    const current = all.findIndex(
      (release) => release.files["schema.sql"] === islandFileHash(head.get("schema.sql")!),
    );
    expect(current).toBeGreaterThan(0);
    for (const release of all.slice(0, current))
      expect(release.files["schema.sql"]).toBe(islandFileHash(Buffer.from(old.schema)));
    for (const release of all.slice(current))
      expect(release.files["schema.sql"]).toBe(all.at(-1)!.files["schema.sql"]);

    const db = new DatabaseSync(":memory:");
    db.exec(old.schema);
    const { call, open } = operations(db, old.operations);
    const read = db.prepare(
      'INSERT INTO "bottles" ("bottle","line","since","stood","lines") VALUES (?,?,?,?,?)',
    );
    for (let bottle = 1; bottle <= 5; bottle++) read.run(bottle, 100 + bottle, 0, "", 2);
    db.exec(`UPDATE "things" SET "place"='shelf' WHERE "place"='nest'`);
    db.exec(`UPDATE "things" SET "place"='beach' WHERE "line"=9`);
    db.exec(`UPDATE "things" SET "word"='fish', "place"='ledge' WHERE "line"=3`);
    db.prepare('INSERT INTO "crates" ("crate","line","since","lines") VALUES (1,901,0,0)').run();
    const { line } = call("tide", { crate: 2 }) as { line: number };
    const rows = (table: string) => db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all();
    const before = { things: rows("things"), bottles: rows("bottles"), crates: rows("crates") };

    const definition = parseDatasetDefinition(JSON.parse(text(head.get("dataset.json")!)));
    const tables = definition.tables.map((table) => table.sqlName);
    const migration = all
      .slice(0, -1)
      .map((release) => join(EXAMPLE_ROOT, "migrations", `${release.id}.sql`))
      .filter((path) => existsSync(path))
      .map((path) => text(readFileSync(path)));
    authorizeMigration(db, tables);
    for (const sql of migration) db.exec(sql);
    db.setAuthorizer(null);
    verifyDatasetSchema(db, text(head.get("schema.sql")!), tables, DEFAULT_LIMITS);

    expect(rows("things")).toEqual(before.things);
    expect(rows("bottles")).toEqual(before.bottles);
    expect(rows("crates")).toEqual(before.crates.map((crate) => ({ ...crate, helped: 0 })));
    // Release 3's code, still open in a window until the update is approved, reads and writes the new table.
    open(2, line);
    expect(call("forfeit", { crate: 2 })).toEqual({ crate: 2 });
    // And this build's code carries on from there.
    const latest = operations(db, text(head.get("operations.js")!));
    expect(latest.call("forfeit", { crate: 2 })).toEqual({ crate: 2 });
    expect(rows("crates").at(-1)).toMatchObject({ crate: 2, fair: 0, helped: 0 });
    db.close();
  });
});

describe("world.json", () => {
  it("keeps the player's words, takes the release's changes to the rest, and adds new words", () => {
    const base = { words: { plank: { floats: true }, stone: { heavy: true }, gone: { a: 1 } } };
    const mine = {
      words: { plank: { floats: false }, stone: { heavy: true }, gone: { a: 1 }, kite: { b: 2 } },
    };
    const next = {
      words: { plank: { floats: true, burns: true }, stone: { heavy: false }, lens: { c: 3 } },
    };
    expect(mergeWorld(base, mine, next)).toEqual({
      words: { plank: { floats: false }, stone: { heavy: false }, lens: { c: 3 }, kite: { b: 2 } },
    });
  });

  it("keeps a word whose name is a JavaScript object key", () => {
    const parse = (value: string) => JSON.parse(value) as Record<string, unknown>;
    const mine = parse('{ "words": { "__proto__": { "odd": true } } }');
    const merged = mergeWorld({ words: {} }, mine, { words: {} });
    expect(formatWorld(merged)).toBe('{\n  "words": {\n    "__proto__": { "odd": true }\n  }\n}\n');
  });

  it("writes the shipped world.json in its shipped layout", async () => {
    const shipped = text(await readFile(join(EXAMPLE_ROOT, "world.json"))).replaceAll("\r\n", "\n");
    expect(formatWorld(JSON.parse(shipped))).toBe(shipped);
  });
});

const bytes = (value: string) => Buffer.from(value);
const release = (id: number, files: Record<string, string>, world: object): IslandRelease => ({
  id,
  notes: [`note ${id}`],
  collection: `collection-${id}`,
  world: world as IslandRelease["world"],
  files: Object.fromEntries(
    Object.entries(files).map(([path, value]) => [path, islandFileHash(bytes(value))]),
  ),
});
const WORLD_1 = { words: { plank: { floats: true } } };
const WORLD_2 = { words: { plank: { floats: true }, lens: { shiny: true } } };
const SAME = { "app.publish.json": "{}", "dataset.json": '{"datasetId":"d"}' };
const FILES_1 = {
  ...SAME,
  "a.ts": "a1",
  "b.ts": "b1",
  "README.md": "r1",
  "world.json": formatWorld(WORLD_1),
};
const FILES_2 = {
  ...SAME,
  "a.ts": "a2",
  "b.ts": "b1",
  "c.ts": "c2",
  "README.md": "r2",
  "world.json": formatWorld(WORLD_2),
};
const RELEASES = [release(1, FILES_1, WORLD_1), release(2, FILES_2, WORLD_2)];
const map = (files: Record<string, string>) =>
  new Map(Object.entries(files).map(([path, value]) => [path, bytes(value)]));
const plan = (installed: Record<string, string>, approved = "collection-1") =>
  planIslandUpdate({
    releases: RELEASES,
    migrations: new Map([[1, "ALTER;"]]),
    approved,
    installed: map(installed),
    shipped: map(FILES_2),
  });

describe("planning an update", () => {
  // A Markdown file is a live document, which only the document path writes, so it stays the player's.
  it("replaces changed code, lists the player's edits, and keeps their words and documents", () => {
    const world = formatWorld({ words: { plank: { floats: false } } });
    const result = plan({
      ...FILES_1,
      "a.ts": "mine",
      "README.md": "my notes",
      "world.json": world,
    })!;
    expect(result.status).toMatchObject({
      state: "available",
      finish: false,
      notes: ["note 2"],
      changed: ["a.ts"],
    });
    expect(result.writes.map((write) => [write.path, text(write.bytes)])).toEqual([
      ["a.ts", "a2"],
      ["c.ts", "c2"],
      ["world.json", formatWorld({ words: { plank: { floats: false }, lens: { shiny: true } } })],
    ]);
    expect(result.writes[0]!.before).toEqual(bytes("mine"));
    expect(result.writes[1]!.before).toBeUndefined();
    expect(result.migration).toBe("ALTER;");
  });

  it("lists a shipped file the player deleted, since the update brings it back", () => {
    const { "b.ts": _deleted, ...installed } = FILES_1;
    const result = plan(installed)!;
    expect(result.status.changed).toEqual(["b.ts"]);
    expect(result.writes.map((write) => write.path)).toContain("b.ts");
  });

  it("offers Finish update when the files are written but the Collection is not yet approved", () => {
    expect(plan(FILES_2)).toMatchObject({
      status: { finish: true, changed: [] },
      writes: [],
      migration: "ALTER;",
    });
  });

  it("has nothing to do at the last release", () => {
    expect(plan(FILES_2, "collection-2")).toBeNull();
  });

  it("refuses an island whose Collection no release shipped", () => {
    expect(plan(FILES_1, "someone-else")).toMatchObject({
      status: { state: "available", refusal: UNRECOGNIZED },
      writes: [],
    });
  });

  it("refuses a world.json that isn't JSON rather than lose its words", () => {
    expect(plan({ ...FILES_1, "world.json": "{ nope" })!.status.refusal).toMatch(
      /isn't valid JSON/,
    );
  });
});

// Release 3 keeps release 2's Collection and world, changes a.ts and c.ts, and adds d.ts.
const FILES_3 = { ...FILES_2, "a.ts": "a3", "c.ts": "c3", "d.ts": "d3" };
const SHARED = [...RELEASES, { ...release(3, FILES_3, WORLD_2), collection: "collection-2" }];
const MY_WORLD = formatWorld({ words: { plank: { floats: false }, lens: { shiny: true } } });
const planShared = (installed: Record<string, string>) =>
  planIslandUpdate({
    releases: SHARED,
    migrations: new Map([[1, "ALTER;"]]),
    approved: "collection-2",
    installed: map(installed),
    shipped: map(FILES_3),
  });

describe("planning an update that keeps the Collection", () => {
  it("replaces code, lists the player's edits, keeps their words, and needs no migration", () => {
    const result = planShared({
      ...FILES_2,
      "a.ts": "mine",
      "b.ts": "my b",
      "world.json": MY_WORLD,
    })!;
    expect(result.status).toMatchObject({
      state: "available",
      finish: false,
      notes: ["note 3"],
      changed: ["a.ts", "b.ts"],
    });
    expect(result.status.refusal).toBeUndefined();
    // world.json is left alone, so an open crate keeps par.
    expect(result.writes.map((write) => [write.path, text(write.bytes)])).toEqual([
      ["a.ts", "a3"],
      ["b.ts", "b1"],
      ["c.ts", "c3"],
      ["d.ts", "d3"],
    ]);
    expect(result.migration).toBeNull();
  });

  it("offers the update when the player edited every file the release changes", () => {
    const result = planShared({
      ...FILES_2,
      "a.ts": "mine",
      "c.ts": "my c",
      "world.json": MY_WORLD,
    });
    expect(result?.status).toMatchObject({ notes: ["note 3"], changed: ["a.ts", "c.ts"] });
  });

  it("has nothing to do once the release's files are in", () => {
    expect(planShared({ ...FILES_3, "a.ts": "mine", "world.json": MY_WORLD })).toBeNull();
  });
});

describe("applying an update", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  async function setup({
    record = RELEASES,
    approved = "collection-1",
    shipped = FILES_2,
    installed = { ...FILES_1, "world.json": formatWorld({ words: { plank: { floats: false } } }) },
  } = {}) {
    const root = await mkdtemp(join(tmpdir(), "island-update-"));
    roots.push(root);
    const example = join(root, "example");
    const workspace = join(root, "workspace");
    const put = async (folder: string, files: Record<string, string>) => {
      for (const [path, value] of Object.entries(files)) {
        await mkdir(dirname(join(folder, path)), { recursive: true });
        await writeFile(join(folder, path), value);
      }
    };
    const rules = { definitionSha256: "x", schemaSha256: "y", operationsSha256: "z" };
    // The Collection the workspace runs is the one the record calls `approved`.
    const releases = record.map((entry) =>
      entry.collection === approved ? { ...entry, collection: collectionKey(rules) } : entry,
    );
    await put(example, {
      ...shipped,
      "releases.json": JSON.stringify({ releases }),
      "migrations/1.sql": "ALTER;",
    });
    await put(join(workspace, "workshop-island"), installed);
    const deps = {
      exampleRoot: example,
      approvedCollection: vi.fn(async (): Promise<typeof rules | null> => rules),
      crateOpen: vi.fn(async () => false),
      refusal: vi.fn(async (): Promise<string | undefined> => undefined),
      write: vi.fn(async () => {}),
    };
    const stage = vi.fn(async () => ({ stageId: "s" }) as never);
    return {
      update: createIslandUpdate(deps),
      deps,
      stage,
      operation: { workspace: { rootPath: workspace } },
    };
  }

  it("checks without writing, then writes and stages with the migration", async () => {
    const { update, deps, stage, operation } = await setup();
    expect(await update(operation, false, stage)).toMatchObject({
      state: "available",
      notes: ["note 2"],
    });
    expect(deps.write).not.toHaveBeenCalled();
    expect(await update(operation, true, stage)).toMatchObject({ stage: { stageId: "s" } });
    const [, writes] = deps.write.mock.calls[0]! as unknown as [unknown, { path: string }[]];
    expect(writes.map((write) => write.path)).toEqual([
      "a.ts",
      "c.ts",
      "world.json",
      "migrations/update-to-2.sql",
    ]);
    expect(stage).toHaveBeenCalledWith({
      "workshop-island/dataset.json": "workshop-island/migrations/update-to-2.sql",
    });
  });

  it("refuses while a crate is open when the update changes world.json", async () => {
    const { update, deps, stage, operation } = await setup();
    deps.crateOpen.mockResolvedValue(true);
    expect(await update(operation, false, stage)).toMatchObject({ refusal: CRATE_OPEN });
    await expect(update(operation, true, stage)).rejects.toThrow(CRATE_OPEN);
    expect(deps.write).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
  });

  it("updates code past an open crate, with no migration, when the Collection stays the same", async () => {
    const installed = { ...FILES_2, "a.ts": "mine", "world.json": MY_WORLD };
    const { update, deps, stage, operation } = await setup({
      record: SHARED,
      approved: "collection-2",
      shipped: FILES_3,
      installed,
    });
    deps.crateOpen.mockResolvedValue(true);
    const result = await update(operation, true, stage);
    expect(result).toMatchObject({
      state: "available",
      changed: ["a.ts"],
      stage: { stageId: "s" },
    });
    expect(result).not.toHaveProperty("refusal");
    const [, writes] = deps.write.mock.calls[0]! as unknown as [unknown, { path: string }[]];
    expect(writes.map((write) => write.path)).toEqual(["a.ts", "c.ts", "d.ts"]);
    // No world.json and no migration among the writes, and no migration to stage.
    expect(stage).toHaveBeenCalledWith(undefined);
  });

  it("passes on the workspace's own refusal", async () => {
    const { update, deps, stage, operation } = await setup();
    deps.refusal.mockResolvedValue("Switch to Main to update Workshop Island.");
    await expect(update(operation, true, stage)).rejects.toThrow("Switch to Main");
  });

  it("has nothing to offer when the island was never approved", async () => {
    const { update, deps, stage, operation } = await setup();
    deps.approvedCollection.mockResolvedValue(null);
    expect(await update(operation, false, stage)).toEqual({ kind: "islandUpdate", state: "none" });
  });
});

describe("workshopIslandUpdateRefusal", () => {
  it("refuses unavailable compilers, shared or multi-member workspaces, and non-Main versions", async () => {
    const deps = {
      appCompilerRefusal: vi.fn(async (): Promise<string | undefined> => undefined),
      readMembers: vi.fn(async () => ({
        status: "ready" as const,
        view: {
          people: [{ state: "active" as const, role: "owner" as const }],
        },
      })),
      activeVersion: vi.fn(async () => "main"),
    };
    await expect(
      workshopIslandUpdateRefusal(deps as never, { workspace: {} }),
    ).resolves.toBeUndefined();

    await expect(
      workshopIslandUpdateRefusal(deps as never, { workspace: { remote: {} } }),
    ).resolves.toBeUndefined();

    deps.readMembers.mockResolvedValueOnce({
      status: "ready",
      view: {
        people: [
          { state: "active", role: "owner" },
          { state: "active", role: "member" as never },
        ],
      },
    });
    await expect(
      workshopIslandUpdateRefusal(deps as never, { workspace: { remote: {} } }),
    ).resolves.toMatch(/without other members/);

    await expect(
      workshopIslandUpdateRefusal(deps as never, { workspace: { shareView: {} } }),
    ).resolves.toMatch(/your own workspace/);

    deps.activeVersion.mockResolvedValueOnce("draft");
    await expect(workshopIslandUpdateRefusal(deps as never, { workspace: {} })).resolves.toMatch(
      /Switch to Main/,
    );

    deps.appCompilerRefusal.mockResolvedValueOnce("no compiler");
    await expect(workshopIslandUpdateRefusal(deps as never, { workspace: {} })).resolves.toMatch(
      /local apps/,
    );
  });
});
