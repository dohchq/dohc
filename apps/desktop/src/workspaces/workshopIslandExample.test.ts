import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { afterEach, expect, it } from "vitest";
import { compileClosedApp } from "./closedAppCompiler";
import { createLocalDatasetHost, type LocalDatasetHost } from "./localDatasetHost";
import { createLocalStagedApps } from "./localStagedApps";
import { islandChange } from "./workshopIsland";
import { readLocalStateFrom } from "./workspaceLocalState";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";

const EXAMPLE_ROOT = resolve(import.meta.dirname, "../../../../examples/workshop-island");
const WORD = "2257a409-09a6-54f4-88a0-74069dae9a13";
const WHERE = "02aada63-86da-54f3-ada1-6934a4b25c2b";
const LINES = "c495d56a-a573-5333-9f47-95923ab0c268";
const STOOD = "a8f3620e-b8d5-5800-b46f-8de80fac645e";
const SINCE = "01e9ac04-bc5e-5b76-9118-b0bd8c9774cd";
const roots: string[] = [];
const hosts: LocalDatasetHost[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  readLocalStateFrom(null);
  for (const host of hosts.splice(0)) {
    try {
      await host.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0)) {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
});

async function exampleFiles(
  directory = EXAMPLE_ROOT,
  files = new Map<string, string>(),
): Promise<Map<string, string>> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await exampleFiles(path, files);
    else if (!entry.name.endsWith(".test.mts") && entry.name !== "README.md")
      files.set(
        `workshop-island/${relative(EXAMPLE_ROOT, path).replaceAll("\\", "/")}`,
        await readFile(path, "utf8"),
      );
  }
  return files;
}

interface Row {
  id: number;
  version: number;
  values: Record<string, unknown>;
}

async function islandWorkspace() {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-workshop-island-"));
  roots.push(workspaceRoot);
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    localPersonId: () => "owner-1",
    workspaceId: "w",
    workspaceRoot,
    capacityBytes: 8 * 1024 * 1024,
    compile: createDatasetFixtureCompiler(),
    holder: unguardedCollections,
  });
  hosts.push(host);
  const staged = createLocalStagedApps({
    workspaceId: "w",
    workspaceRoot,
    assertCurrent() {},
    compile: compileClosedApp,
    preflightCreate: (input) => host.preflightCreate(input),
    tryApprovedArtifacts: async (datasetId) => {
      try {
        return host.approvedArtifacts(datasetId);
      } catch {
        return null;
      }
    },
    prepareCreate: (input) => host.prepare(input),
    approveCreate: (input) => host.approve(input),
    discardCreate: (id) => host.discard(id),
    prepareMigrationCandidate: (input) => host.prepareMigrationCandidate(input),
    approveMigrationCandidate: (input) => host.approveMigrationCandidate(input),
    discardMigrationCandidate: (input) => host.discardMigrationCandidate(input),
    activateApp: (prepared, signal, agent) => host.apps.activate(prepared, signal, agent),
    withExclusiveDatasets: (datasetIds, signal, work) =>
      host.withExclusiveDatasets(datasetIds, signal, (exclusive) =>
        work({
          approveCreate: (input) => exclusive.approve(input),
          approveMigrationCandidate: (input) => exclusive.approveMigrationCandidate(input),
        }),
      ),
  });
  return { host, staged };
}

it("approves the island as dohc ships it, and refuses a changed copy, an existing Collection, or an active approval", async () => {
  const { host, staged } = await islandWorkspace();
  const signal = new AbortController().signal;
  const stage = async (change?: [path: string, text: string]) => {
    const files = await exampleFiles();
    if (change) files.set(`workshop-island/${change[0]}`, change[1]);
    return staged.stage({
      appRoot: "workshop-island",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });
  };
  const approve = (
    summary: Awaited<ReturnType<typeof stage>>,
    approvals: readonly { active: boolean }[] = host.apps.list("workshop-island", "main"),
  ) =>
    staged.approve({
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      signal,
      fromWindow: true,
      refuse: (proposal) => islandChange(EXAMPLE_ROOT)(proposal, approvals),
    });
  const world = await readFile(join(EXAMPLE_ROOT, "world.json"), "utf8");
  const operations = await readFile(join(EXAMPLE_ROOT, "operations.js"), "utf8");

  await expect(approve(await stage(["world.json", world + "\n"]))).rejects.toThrow(
    "workshop-island/world.json differs from the shipped island",
  );
  await expect(approve(await stage(["operations.js", operations + "\n"]))).rejects.toThrow(
    "its Collection differs from the shipped island",
  );
  await expect(approve(await stage(), [{ active: true }])).rejects.toThrow(
    "it is already approved",
  );
  // A refusal approves nothing and leaves the stage for Review app.
  expect(host.apps.list("workshop-island", "main")).toEqual([]);
  expect(await staged.list("workshop-island")).toHaveLength(1);

  const approved = await approve(await stage());
  expect(approved.collectionsApplied).toMatchObject([{ action: "create", revision: 1 }]);
  expect(host.apps.list("workshop-island", "main")).toMatchObject([{ active: true }]);
  // The island's Collection now exists, so a second copy goes to Review app even with no approval here.
  await expect(approve(await stage(), [])).rejects.toThrow("its Collection already exists");
});

it("stages Workshop Island, and its grant lets the app move, rewrite, read bottles and bring crates but not write things", async () => {
  const { host, staged } = await islandWorkspace();
  const signal = new AbortController().signal;
  const summary = await staged.stage({
    appRoot: "workshop-island",
    deferredWrites: [],
    adapter: sourceCaptureAdapter(await exampleFiles()),
    signal,
  });
  // The island reads the work summary, so only the dohc window approves it.
  await expect(
    staged.approve({ stageId: summary.stageId, reviewDigest: summary.reviewDigest, signal }),
  ).rejects.toThrow(
    "This app reads the daily work summary. Approve it in the dohc window: open the app and choose Review.",
  );
  const approved = await staged.approve({
    stageId: summary.stageId,
    reviewDigest: summary.reviewDigest,
    signal,
    fromWindow: true,
  });

  let callSeq = 0;
  const invoke = async <T>(operation: string, input: unknown = {}): Promise<T> =>
    (
      (await host.apps.request(approved.publicationId, "invoke", {
        authorityRevision: approved.authorityRevision,
        operation,
        idempotencyKey: `island-${++callSeq}`,
        input,
      })) as { result: T }
    ).result;
  const things = async () => (await invoke<{ rows: Row[] }>("things", { limit: 100 })).rows;
  const line = async (id: number) => (await things()).find((row) => row.id === id)!;

  const seeds = await things();
  expect(seeds.map((row) => `${row.id} ${row.values[WORD]} ${row.values[WHERE]}`)).toContain(
    "13 tree bank",
  );
  expect(seeds).toHaveLength(14);

  // A move changes Where and leaves the version alone, so a Word edit or an Undo never goes stale over it.
  const plank = await line(2);
  await invoke("move", { line: 2, version: plank.version, from: "beach", to: "bay" });
  expect(await line(2)).toMatchObject({ version: plank.version, values: { [WHERE]: "bay" } });
  await expect(
    invoke("move", { line: 2, version: plank.version, from: "beach", to: "cove" }),
  ).rejects.toMatchObject({
    refusal: { code: "stale_record" },
  });
  await expect(
    invoke("move", { line: 6, version: 1, from: "sky", to: "beach" }),
  ).rejects.toMatchObject({
    refusal: { code: "invalid_input" },
  });
  // Gull Rock and the sea floors take only what the water or the visitor's hands bring, as the laws move things.
  const refused = (from: string, to: string) =>
    expect(invoke("move", { line: 2, version: plank.version, from, to })).rejects.toMatchObject({
      refusal: { code: "invalid_input" },
    });
  await refused("bay", "nest");
  await refused("bay", "strait-floor-1");
  await invoke("move", { line: 2, version: plank.version, from: "bay", to: "ledge" });
  await refused("ledge", "bay-floor");
  await expect(
    invoke("move", { line: 2, version: plank.version, from: "ledge", to: "pack" }),
  ).rejects.toMatchObject({ refusal: { message: "Hands can't reach that from here." } });
  await invoke("move", { line: 2, version: plank.version, from: "ledge", to: "bay" });
  await invoke("move", { line: 2, version: plank.version, from: "bay", to: "bay-floor" });
  await refused("bay-floor", "pack");
  await invoke("move", { line: 2, version: plank.version, from: "bay-floor", to: "bay" });

  const tree = await line(13);
  await invoke("rewrite", {
    id: 13,
    expectedVersion: tree.version,
    values: { [WORD]: "  big   stone " },
  });
  expect(await line(13)).toMatchObject({
    version: tree.version + 1,
    values: { [WORD]: "big stone" },
  });

  // Only a bottle opens. It's opened once, then read: its Word empties, it sinks off its shore, and its count is
  // kept.
  await expect(invoke("open", { line: 3 })).rejects.toMatchObject({
    refusal: { code: "invalid_input" },
  });
  await invoke("rewrite", {
    id: 3,
    expectedVersion: (await line(3)).version,
    values: { [WORD]: "Half empty Bottle!" },
  });
  await expect(invoke("open", { line: 3 })).resolves.toEqual({ bottle: 1, line: 3 });
  await expect(invoke("open", { line: 2 })).rejects.toMatchObject({
    refusal: { code: "bottle_open" },
  });
  // It notes what already sat on Gull Rock and the sea floors, and forgets each one as it moves.
  const stood = async () => (await invoke<{ rows: Row[] }>("bottles", { limit: 100 })).rows[0]!;
  expect((await stood()).values[STOOD]).toBe("4 5 10 11 12 14");
  const lens = await line(14);
  await invoke("move", { line: 14, version: lens.version, from: "strait-floor-2", to: "strait-2" });
  expect((await stood()).values[STOOD]).toBe("4 5 10 11 12");
  // The person's rewrite counts. A law's rewrite is the island's, so it moves Since past itself, and moves are free.
  const since = (await stood()).values[SINCE] as number;
  await invoke("rewrite", {
    id: 13,
    expectedVersion: (await line(13)).version,
    values: { [WORD]: "bell" },
  });
  await invoke("move", { line: 2, version: plank.version, from: "bay", to: "beach" });
  await invoke("move", { line: 2, version: plank.version, from: "beach", to: "pack" });
  await invoke("move", { line: 2, version: plank.version, from: "pack", to: "hearth" });
  // Only what a law makes, where it acts, is the island's: naming a law buys nothing else, and the rewrite counts.
  for (const [word, law] of [
    ["bell", "fire"],
    ["plank", "doused"],
  ])
    await invoke("rewrite", {
      id: 2,
      expectedVersion: (await line(2)).version,
      values: { [WORD]: word },
      law,
    });
  expect((await stood()).values[SINCE]).toBe(since);
  await invoke("rewrite", {
    id: 2,
    expectedVersion: plank.version + 2,
    values: { [WORD]: "ash" },
    law: "fire",
  });
  expect(await line(2)).toMatchObject({ version: plank.version + 3, values: { [WORD]: "ash" } });
  expect((await stood()).values[SINCE]).toBe(since + 1);
  const shell = await line(3);
  await expect(
    invoke("empty", { bottle: 1, line: 3, version: shell.version + 1 }),
  ).rejects.toMatchObject({ refusal: { code: "stale_record" } });
  await expect(invoke("empty", { bottle: 1, line: 3, version: shell.version })).resolves.toEqual({
    bottle: 1,
    lines: 3,
  });
  expect(await line(3)).toMatchObject({
    version: shell.version + 1,
    values: { [WORD]: "empty bottle", [WHERE]: "bay-floor" },
  });
  const [read] = (await invoke<{ rows: Row[] }>("bottles", { limit: 100 })).rows;
  expect(read).toMatchObject({ id: 1, values: { [LINES]: 3 } });
  await expect(invoke("open", { line: 3 })).rejects.toMatchObject({
    refusal: { message: "Only a bottle opens." },
  });
  await invoke("rewrite", {
    id: 3,
    expectedVersion: shell.version + 1,
    values: { [WORD]: "An empty bottle" },
  });
  await expect(invoke("open", { line: 3 })).rejects.toMatchObject({
    refusal: { message: "Only a bottle opens." },
  });
  await invoke("rewrite", {
    id: 3,
    expectedVersion: shell.version + 2,
    values: { [WORD]: "bottle" },
  });
  await expect(invoke("open", { line: 3 })).rejects.toMatchObject({
    refusal: { code: "not_unique" },
  });

  // The app may bring in crates, but only once every bottle is read.
  await expect(invoke("tide", { crate: 1 })).rejects.toMatchObject({
    refusal: { code: "bottles_unread" },
  });

  // Writing a new thing is the person's job: the app's grant leaves it out.
  await expect(invoke("write", { values: { [WORD]: "lantern" } })).rejects.toBeTruthy();
});

it("lets History's Undo edit take back crate 22's Repack, and the Undo of that Undo, and counts both", async () => {
  const { host, staged } = await islandWorkspace();
  const signal = new AbortController().signal;
  // Crate 22 next, as the island suite's ledger has it: every bottle read, the crates before it kept, and the key,
  // the nest and the embers gone from where they began.
  const files = await exampleFiles();
  const schema = files.get("workshop-island/schema.sql")!;
  files.set(
    "workshop-island/schema.sql",
    schema
      .replace("(3, 'shell', 'beach')", "(3, 'fish', 'ledge')")
      .replace("(4, 'key', 'nest')", "(4, 'key', 'shelf')")
      .replace("(5, 'nest', 'nest')", "(5, 'nest', 'shelf')")
      .replace("(9, 'embers', 'hearth')", "(9, 'embers', 'beach')") +
      `INSERT INTO bottles (bottle, line, since, lines) VALUES ${[1, 2, 3, 4, 5]
        .map((bottle) => `(${bottle}, ${100 + bottle}, 0, 2)`)
        .join(", ")};\n` +
      `INSERT INTO crates (crate, line, since, lines) VALUES ${Array.from(
        { length: 21 },
        (_, index) => `(${index + 1}, ${901 + index}, 0, 0)`,
      ).join(", ")};\n`,
  );
  const summary = await staged.stage({
    appRoot: "workshop-island",
    deferredWrites: [],
    adapter: sourceCaptureAdapter(files),
    signal,
  });
  const approved = await staged.approve({
    stageId: summary.stageId,
    reviewDigest: summary.reviewDigest,
    signal,
    fromWindow: true,
  });
  const { datasetId } = approved.collectionsApplied[0]!;
  let callSeq = 0;
  const invoke = async <T>(operation: string, input: unknown = {}): Promise<T> =>
    (
      (await host.apps.request(approved.publicationId, "invoke", {
        authorityRevision: approved.authorityRevision,
        operation,
        idempotencyKey: `island-${++callSeq}`,
        input,
      })) as { result: T }
    ).result;
  const line = async (id: number) =>
    (await invoke<{ rows: Row[] }>("things", { limit: 100 })).rows.find((row) => row.id === id)!;
  const move = async (id: number, to: string) => {
    const thing = await line(id);
    await invoke("move", { line: id, version: thing.version, from: thing.values[WHERE], to });
  };

  const { line: box } = await invoke<{ line: number }>("tide", { crate: 22 });
  await move(box, "pack");
  await move(box, "barrel");
  const { pieces } = await invoke<{ pieces: string }>("unpack", {
    crate: 22,
    line: box,
    world: "w",
  });
  const [map, nest, bottle] = pieces.split(" ").map(Number) as [number, number, number];
  // The helper's two Repacks, marked as the island marks them, then the lens's fall the way the laws play it.
  for (const [id, word] of [
    [bottle, "lantern"],
    [map, "lens"],
  ] as const)
    await invoke("pack", {
      id,
      expectedVersion: (await line(id)).version,
      values: { [WORD]: word },
      helper: true,
    });
  await invoke("rewrite", {
    id: nest,
    expectedVersion: (await line(nest)).version,
    values: { [WORD]: "sticks" },
    law: "high",
  });
  for (const id of [map, bottle, nest]) await move(id, "bay");
  await move(map, "bay-floor");
  await move(bottle, "beach");
  await move(nest, "beach");

  // Undo edit as the History panel sends it, on a row picked the way crate 22's hints name one: its title, the
  // operation, and the word the line had before.
  const undo = async (operation: string, id: number, was: string) => {
    const reverse = host
      .history({ datasetId })
      .entries.find(
        (row) =>
          row.operation === operation &&
          row.undo?.recordId === id &&
          row.undo.fields[0]?.value === was,
      )!.undo!;
    await host.invoke({
      datasetId,
      revision: reverse.revision,
      revisionSha256: reverse.revisionSha256,
      operationId: reverse.operationId,
      idempotencyKey: crypto.randomUUID(),
      input: {
        id: reverse.recordId,
        expectedVersion: reverse.expectedVersion,
        values: Object.fromEntries(reverse.fields.map((field) => [field.fieldId, field.value])),
      },
    });
    return (await line(id)).values[WORD];
  };
  expect(await undo("pack", bottle, "bottle")).toBe("bottle");
  // The Undo of that Undo, from the row the first Undo made.
  expect(await undo("pack", bottle, "lantern")).toBe("lantern");
  expect(await undo("pack", map, "map")).toBe("map");
  expect(await undo("rewrite", nest, "nest")).toBe("nest");
  await move(map, "bay");
  await move(map, "beach");
  // The two Undo edits on the lantern, and one each on the map and the nest: 4 changes, the helper's none.
  await expect(invoke("keep", { crate: 22 })).resolves.toEqual({ crate: 22, lines: 4 });
});

it("ships operations.js with the Collection dataset.json describes", async () => {
  const read = (name: string) => readFile(join(EXAMPLE_ROOT, name), "utf8");
  const want = JSON.parse(
    JSON.stringify(parseDatasetDefinition(JSON.parse(await read("dataset.json")))),
  );
  // The generated copy names each table and field by its id.
  want.name = want.datasetId;
  for (const table of want.tables) {
    table.name = table.tableId;
    for (const field of table.fields) field.name = field.fieldId;
  }
  const source = await read("operations.js");
  const start = source.indexOf("const definition = ");
  const generated = runInNewContext(
    `${source.slice(start, source.indexOf("\n  };\n", start) + 5)} definition`,
  );
  expect(JSON.parse(JSON.stringify(generated))).toEqual(want);
});
