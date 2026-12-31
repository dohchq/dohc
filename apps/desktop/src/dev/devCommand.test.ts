import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeAppDatabase } from "@dohc/app-backend-runtime";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TYPES_CONFIG, writeAppTypes } from "./appTypes";
import { describeDevEvent, DevUsageError, parseDevArgs, runDevCommand } from "./devCommand";
import { openedLocalState } from "../testing/preparedLocalState";
import { takeRecords } from "../workspaces/privateCopyRecords";
import { removeLeftStores, type DevEvent } from "./devRunner";

const EXAMPLE = resolve(import.meta.dirname, "../../../../examples/personal-control-tower");
const TEA =
  'expenses.addExpense={"date":"2026-01-02","merchant":"Tea house","category":"Food","amount":4}';
let root: string, app: string, temporary: string;
const runs: { stop: AbortController; done: Promise<number> }[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dohc-dev-command-")));
  app = join(root, "personal-control-tower");
  temporary = join(root, "temporary");
  await mkdir(temporary);
  await cp(EXAMPLE, app, { recursive: true });
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
});
afterEach(async () => {
  await Promise.all(runs.splice(0).map(({ stop, done }) => (stop.abort(), done)));
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Runs the command as main.ts does, and reads its lines as they come. */
function start(...argv: string[]) {
  const stop = new AbortController(),
    lines: string[] = [],
    errors: string[] = [],
    looks = new Set<() => void>();
  let taken = 0;
  const done = runDevCommand(argv, {
    cwd: root,
    print: (line) => {
      lines.push(line);
      for (const look of looks) look();
    },
    printError: (line) => errors.push(line),
    signal: stop.signal,
  });
  /** The next `--json` event of one of these kinds, after the last one taken. */
  const next = <Kind extends DevEvent["event"]>(...kinds: Kind[]) =>
    new Promise<Extract<DevEvent, { event: Kind }>>((found) => {
      const look = () => {
        const at = lines.findIndex(
          (line, i) => i >= taken && kinds.includes(JSON.parse(line).event),
        );
        if (at < 0) return;
        taken = at + 1;
        looks.delete(look);
        found(JSON.parse(lines[at]!));
      };
      looks.add(look);
      look();
    });
  runs.push({ stop, done });
  return { stop, lines, errors, done, next };
}
const edit = async (file: string, from: string, to: string) => {
  const path = join(app, file),
    text = await readFile(path, "utf8");
  expect(text).toContain(from);
  await writeFile(path, text.replace(from, to));
};

it("checks an app, runs its operations in order, and removes its records", async () => {
  // Whoever passes --call is the person who would say yes in dohc's window.
  await edit(
    "workouts/dataset.json",
    '"kind": "create",',
    '"kind": "action",\n      "needsApproval": true,',
  );
  const check = start(
    "personal-control-tower",
    "--check",
    "--json",
    ...["--call", TEA, "--call", "expenses.listExpenses"],
    "--call",
    'workouts.logWorkout={"date":"2026-01-02","activity":"Run","minutes":30,"effort":"Easy"}',
  );
  expect(await check.done).toBe(0);
  const events = check.lines.map((line) => JSON.parse(line) as DevEvent);
  expect(events).toMatchObject([
    { event: "call", operation: "expenses.addExpense", ok: true },
    {
      event: "call",
      operation: "expenses.listExpenses",
      ok: true,
      result: [{ merchant: "Tea house", amount: 4 }],
    },
    { event: "call", operation: "workouts.logWorkout", ok: true },
    { event: "checked", ok: true, operations: expect.arrayContaining(["workouts.listWorkouts"]) },
  ]);
  expect(await readdir(temporary)).toEqual([]);
  // The check only read the app.
  expect((await readdir(root)).sort()).toEqual(["personal-control-tower", "temporary"]);
}, 240_000); // The first build also bundles the app kit.

it("fails a check whose operation fails, and says what the code threw", async () => {
  await edit("expenses/operations.js", "SELECT id, spent_on", "SELECT id, spent_no");
  const check = start(
    "personal-control-tower",
    "--check",
    ...["--call", "expenses.listExpenses", "--call", "listExpenses"],
  );
  expect(await check.done).toBe(1);
  expect(check.lines.slice(0, 2)).toEqual([
    "expenses.listExpenses failed: App operation failed. Error: no such column: spent_no",
    'listExpenses failed: This app has no operation "listExpenses". Its operations: expenses.addExpense, expenses.deleteExpense, expenses.listExpenses, workouts.deleteWorkout, workouts.logWorkout, workouts.listWorkouts.',
  ]);
}, 60_000);

it("writes a new app that passes its own check, and never over files", async () => {
  await mkdir(join(root, "tasks/.git"), { recursive: true });
  const calls = [
    'addTask={"values":{"Title":"Tea"}}',
    "listTasks",
    'addTask={"values":{"Name":"Tea"}}',
  ].flatMap((call) => ["--call", call]);
  const made = start("tasks", "--new", "--check", "--json", ...calls);
  expect(await made.done).toBe(1);
  expect(await readFile(join(root, "tasks/README.md"), "utf8")).toContain("\ndohc-dev\n");
  expect(made.lines.map((line) => JSON.parse(line) as DevEvent)).toMatchObject([
    { event: "created", folder: join(root, "tasks") },
    { event: "call", operation: "addTask", ok: true },
    {
      event: "call",
      operation: "listTasks",
      ok: true,
      result: { rows: [{ values: { Title: "Tea", Done: false } }] },
    },
    { event: "call", operation: "addTask", ok: false },
    { event: "checked", ok: false },
  ]);

  const page = join(root, "tasks/src/App.tsx");
  await writeFile(page, "mine");
  const again = start("tasks", "--new");
  expect(await again.done).toBe(2);
  expect(again.errors[0]).toBe("--new needs a new or empty folder, and tasks is neither.");
  expect(await readFile(page, "utf8")).toBe("mine");
}, 60_000);

it("makes nothing for a new app it could not build", async () => {
  await symlink(temporary, join(root, "link"), "junction");
  const before = await readdir(root);
  if (process.platform === "darwin") {
    // The absolute folder path fits macOS's 1,023 bytes, but app.publish.json won't.
    const available = 1023 - Buffer.byteLength(join(root, "tasks"));
    const part = "a".repeat(Math.floor(available / 4) - 1);
    const folder = join(part, part, part, part, "tasks");
    const attempt = start(folder, "--root", ".", "--new", "--check");
    expect(await attempt.done).toBe(2);
    expect(attempt.errors[0]).toContain("path is too long");
  }
  for (const refused of [
    ["tasks (1)"],
    ["tasks.env"],
    ["a".repeat(129)],
    ["link"],
    ["tasks", "--root", "personal-control-tower"],
    // The folder fits dohc's relative path limit. Its files would not.
    [`${`${"a".repeat(252)}/`.repeat(4)}tasks`, "--root", "."],
  ])
    expect([refused[0], await start(...refused, "--new", "--check").done]).toEqual([refused[0], 2]);
  expect(await readdir(root)).toEqual(before);
  expect(await readdir(temporary)).toEqual([]);
});

it("tells a new app's reader how to run it where it is", async () => {
  const readme = async (...argv: string[]) => {
    expect(await start(...argv, "--new", "--check").done).toBe(0);
    return readFile(join(root, argv[0]!, "README.md"), "utf8");
  };
  const nested = await readme("apps/tasks", "--root", ".");
  expect(nested).toContain("\ndohc-dev --root ../..\n");
  expect(nested).toContain("Its paths start at `../..`");
}, 60_000);

it("writes editor types only for a tsconfig.json that extends them", async () => {
  const types = { dohc: root, react: root, "react-dom": root };
  const written = async (text: string) => {
    await writeFile(join(app, "tsconfig.json"), text);
    await writeAppTypes(app, types);
    return (await readdir(app)).includes(".dohc");
  };
  expect(await written(`{\n  // "extends": "${TYPES_CONFIG}"\n}`)).toBe(false);
  // As `tsc --init` writes it, a comma can come before many comments, and a comment can hold a bracket.
  const off = `  // "lib": ["ESNext"], /* Off. */ ${"/".repeat(50)}\n`.repeat(20);
  expect(
    await written(
      `{ "compilerOptions": { "strict": true,\n${off} },\n${off} "include": ["//"], // [src]\n "extends": ["${TYPES_CONFIG}"], }`,
    ),
  ).toBe(true);
});

it("rebuilds on save at the same link, and starts over only when the tables change", async () => {
  const dev = start("personal-control-tower", "--json", "--call", TEA);
  const { url } = await dev.next("ready");
  const link = new URL(url),
    // A kept connection would end with the build it belongs to.
    headers = {
      origin: link.origin,
      connection: "close",
      "x-dohc-app-proof": link.hash.slice(1),
    };
  const post = (path: string) => fetch(link.origin + path, { method: "POST", headers });
  const build = async () => (await post("/status")).headers.get("x-dohc-app-build");
  const page = async () => ((await (await post("/resume")).json()) as { html: string }).html;
  const first = await build();
  expect(first).toBeTruthy();

  await edit("index.tsx", 'title="Control Tower"', 'title="Second build"');
  expect(await dev.next("rebuilt")).not.toHaveProperty("restarted");
  const second = await build();
  expect(second).not.toBe(first);
  expect(await page()).toContain("Second build");

  await edit("index.tsx", 'title="Second build"', "title=");
  expect(await dev.next("failed")).toMatchObject({
    running: true,
    message: expect.stringMatching(/personal-control-tower\/index\.tsx:\d+: /),
  });
  expect(await build()).toBe(second);
  await edit("index.tsx", "title=\n", 'title="Third build"\n');
  await dev.next("rebuilt");
  expect(await page()).toContain("Third build");

  await edit("expenses/schema.sql", "merchant TEXT NOT NULL", "merchant TEXT NOT NULL UNIQUE");
  // The Collection starts empty, so the operation runs again.
  expect(await dev.next("call")).toMatchObject({ operation: "expenses.addExpense", ok: true });
  expect(await dev.next("rebuilt")).toMatchObject({ restarted: { records: [] } });

  dev.stop.abort();
  expect(await dev.done).toBe(0);
  await expect(post("/status")).rejects.toThrow();
  expect(await readdir(temporary)).toEqual([]);
}, 90_000);

it("notices a folder that was replaced, and says when a save changes nothing", async () => {
  const dev = start("personal-control-tower", "--json", "--call", "expenses.listExpenses");
  await dev.next("ready");
  await rm(join(app, "expenses"), { recursive: true });
  expect(await dev.next("failed")).toMatchObject({
    message: expect.stringContaining("personal-control-tower/expenses/dataset.json does not exist"),
  });
  await cp(join(EXAMPLE, "expenses"), join(app, "expenses"), { recursive: true });
  await dev.next("rebuilt");
  await edit("expenses/operations.js", "LIMIT 200", "LIMIT 100");
  await dev.next("rebuilt");

  await writeFile(join(app, "notes.md"), "Not part of the app.");
  await dev.next("unchanged");

  // Back at once, as after a checkout. Linux can give the new folder the old one's number.
  await rm(app, { recursive: true, maxRetries: 10, retryDelay: 100 });
  await cp(EXAMPLE, app, { recursive: true });
  await dev.next("rebuilt", "unchanged");
  await edit("index.tsx", 'title="Control Tower"', 'title="After the folder came back"');
  await dev.next("rebuilt");
}, 90_000);

it("stops when the folder that holds the app is gone", async () => {
  const home = join(root, "home");
  await mkdir(join(home, "app"), { recursive: true });
  const dev = start("home/app", "--json");
  await dev.next("failed");
  await rm(home, { recursive: true, maxRetries: 10, retryDelay: 100 });
  expect(await dev.done).toBe(1);
  expect(JSON.parse(dev.lines.at(-1)!).message).toBe(
    `${home} is gone, so there is nothing left to watch.`,
  );
}, 30_000);

it("removes both stores when it stops while a table change runs the operations again", async () => {
  const twice = ["--call", "expenses.listExpenses", "--call", "expenses.listExpenses"];
  const dev = start("personal-control-tower", "--json", ...twice);
  await dev.next("ready");
  await edit("expenses/schema.sql", "merchant TEXT NOT NULL", "merchant TEXT NOT NULL UNIQUE");
  await dev.next("call");
  dev.stop.abort();
  expect(await dev.done).toBe(0);
  expect(await readdir(temporary)).toEqual([]);
}, 60_000);

it("never passes a check that was stopped", async () => {
  const twice = ["--call", "expenses.listExpenses", "--call", "expenses.listExpenses"];
  const check = start("personal-control-tower", "--check", "--json", ...twice);
  await check.next("call");
  check.stop.abort();
  expect(await check.done).toBe(130);
  expect(await readdir(temporary)).toEqual([]);
}, 60_000);

it("runs nothing from files that changed while it read them", async () => {
  const check = start("personal-control-tower", "--check", "--call", "expenses.listExpenses");
  let saves = 0,
    checking = true;
  void check.done.then(() => (checking = false));
  while (checking) await utimes(join(app, "index.tsx"), ++saves, saves);
  expect(await check.done).toBe(1);
  expect(check.lines[0]).toBe(
    "Not built: A file changed while dohc-dev was reading the app. Run it again.",
  );
  expect(check.lines).toHaveLength(2);
}, 60_000);

it("refuses an app that calls outside services instead of half running it", async () => {
  const manifest = JSON.parse(await readFile(join(app, "app.publish.json"), "utf8"));
  await writeFile(
    join(app, "app.publish.json"),
    JSON.stringify({
      ...manifest,
      external: {
        fetchRate: {
          method: "GET",
          url: "https://api.example.com/v1/rates",
          secret: { name: "FX_API_KEY", header: "Authorization", prefix: "Bearer " },
        },
      },
    }),
  );
  const check = start("personal-control-tower", "--check");
  expect(await check.done).toBe(1);
  expect(check.lines[0]).toBe(
    "Not built: personal-control-tower calls outside services, which dohc-dev can't do. Open this app in dohc.",
  );
}, 60_000);

it("stops before building when the port it was given is taken", async () => {
  const other = createServer().listen(0, "127.0.0.1");
  await new Promise((listening) => other.once("listening", listening));
  try {
    const { port } = other.address() as AddressInfo;
    const dev = start("personal-control-tower", "--port", String(port));
    expect(await dev.done).toBe(1);
    expect(dev.errors).toEqual([
      `Port ${port} is in use. Stop what uses it, or choose another with --port.`,
    ]);
    expect(await readdir(temporary)).toEqual([]);
  } finally {
    other.close();
  }
}, 60_000);

it("refuses to let an app with a secret key in it reach the internet", async () => {
  // Joined here, so nothing that scans this file takes it for a real key.
  const key = ["sk", "live", "a1B2".repeat(8)].join("_");
  await edit("index.tsx", 'title="Control Tower"', `title="${key}"`);
  const [isolated, open] = await Promise.all(
    [[], ["--allow-network"]].map(async (flags) => {
      const check = start("personal-control-tower", "--check", ...flags);
      return { code: await check.done, text: check.lines.join("\n") };
    }),
  );
  expect(isolated).toMatchObject({
    code: 0,
    text: expect.stringContaining("Warning: personal-control-tower/index.tsx seems to contain"),
  });
  expect(open).toMatchObject({
    code: 1,
    text: expect.stringContaining("Remove the key, or run without --allow-network."),
  });
}, 60_000);

/** Makes the root a private copy that took this Collection from its workspace. */
async function copyWithRecords(folder: string, seed: (db: DatabaseSync) => void) {
  await mkdir(join(root, ".dohc"));
  await writeFile(join(root, ".dohc", "manifest.json"), "{}");
  const paths = ["dataset.json", "schema.sql", "operations.js"].map((name) => `${folder}/${name}`);
  const [descriptor, schemaSql, operationSource] = await Promise.all(
    paths.map((path) => readFile(join(root, path), "utf8")),
  );
  const revision = describeDatasetRevision({
    definition: parseDatasetDefinition(JSON.parse(descriptor!), { descriptorPath: paths[0]! }),
    ...{ revision: 3, schemaSql: schemaSql!, operationSource: operationSource! },
  });
  const file = join(root, "seed.sqlite");
  await writeFile(
    file,
    await initializeAppDatabase({
      schemaSql: schemaSql!,
      tables: revision.definition.tables.map(({ sqlName }) => sqlName),
      journaled: true,
    }),
  );
  const database = new DatabaseSync(file);
  try {
    seed(database);
  } finally {
    database.close();
  }
  const bytes = await readFile(file);
  await rm(file);
  const copy = { workspaceId: "copy", rootPath: root };
  await openedLocalState(copy);
  const { records } = await takeRecords(
    copy,
    {
      ...{ rootPath: root, paths },
      collections: async () => ({
        local: null,
        synced: true,
        server: async () => ({
          ...{ revision, savedAtMs: 1, archived: false, unsent: 0 },
          records: async () => ({ bytes, savedAtMs: Date.UTC(2026, 0, 3) }),
        }),
      }),
    },
    0,
  );
  return records[0]!.file;
}
function copyWithExpenses(...merchants: string[]) {
  return copyWithRecords("personal-control-tower/expenses", (db) => {
    const add = db.prepare("INSERT INTO expenses VALUES (?, '2026-01-02', ?, 'Food', 4, NULL)");
    for (const merchant of merchants) add.run(merchant, merchant);
  });
}
const LIST = ["--call", "expenses.listExpenses"];
const addPlace = async () => {
  await edit("expenses/schema.sql", "note TEXT\n", "note TEXT,\n  place TEXT\n");
  await edit(
    "expenses/dataset.json",
    '"sqlColumn": "note", "type": "text" }',
    '"sqlColumn": "note", "type": "text" },\n        { "name": "Place", "sqlColumn": "place", "type": "text" }',
  );
};

it("starts from a private copy's records without changing them", async () => {
  const file = await copyWithExpenses("Bakery", "Market");
  const before = await readFile(file);
  const check = start("personal-control-tower", "--check", "--json", "--call", TEA, ...LIST);
  expect(await check.done).toBe(0);
  const [, listed, checked] = check.lines.map((line) => JSON.parse(line));
  expect(listed.result.map(({ merchant }: { merchant: string }) => merchant).sort()).toEqual([
    ...["Bakery", "Market", "Tea house"],
  ]);
  const records = [{ collection: "Expenses", savedAtMs: Date.UTC(2026, 0, 3) }];
  expect(checked).toMatchObject({ event: "checked", records });
  expect(describeDevEvent(checked)).toContain(
    "Records from this private copy: Expenses as of 2026-01-03T00:00:00.000Z.",
  );
  expect(await readFile(file)).toEqual(before);
  expect(await readdir(temporary)).toEqual([]);

  const empty = start("personal-control-tower", "--check", "--json", "--empty", ...LIST);
  expect(await empty.done).toBe(0);
  expect(empty.lines.map((line) => JSON.parse(line))).toMatchObject([
    { result: [] },
    { event: "checked", records: [] },
  ]);

  // The page could send them anywhere.
  const open = start("personal-control-tower", "--json", "--allow-network");
  expect(await open.done).toBe(1);
  expect(JSON.parse(open.lines.at(-1)!).message).toMatch(
    /^This private copy holds the records of "Expenses".* Add --empty/u,
  );
}, 90_000);

it("explains why a second app cannot join and leaves no store", async () => {
  const same = start("personal-control-tower", "--with", "personal-control-tower", "--check");
  expect(await same.done).toBe(2);
  expect(same.errors[0]).toContain("different app folder");
  await cp(resolve(EXAMPLE, "../when-we-can"), join(root, "when-we-can"), { recursive: true });
  const unrelated = start("personal-control-tower", "--with", "when-we-can/guest", "--check");
  expect(await unrelated.done).toBe(1);
  expect(unrelated.lines.join("\n")).toContain("common Data Collection");
  expect(await readdir(temporary)).toEqual([]);
}, 30_000);

it("rejects two paths for the same Collection even on an empty run", async () => {
  const project = join(root, "when-we-can");
  await cp(resolve(EXAMPLE, "../when-we-can"), project, { recursive: true });
  await cp(join(project, "list"), join(project, "guest-list"), { recursive: true });
  const manifest = join(project, "guest/app.publish.json");
  await writeFile(
    manifest,
    (await readFile(manifest, "utf8")).replace("when-we-can/list/", "when-we-can/guest-list/"),
  );
  await writeFile(join(project, "guest-list/schema.sql"), "\n-- different revision\n", {
    flag: "a",
  });
  const check = start(
    "when-we-can/host",
    "--with",
    "when-we-can/guest",
    "--root",
    ".",
    "--check",
    "--empty",
  );
  expect(await check.done).toBe(1);
  expect(check.lines.join("\n")).toContain(
    'Both apps must use the same files and revision of "Gatherings"',
  );
  expect(await readdir(temporary)).toEqual([]);
}, 30_000);

it("explains which app must run first to migrate a companion-only Collection", async () => {
  await copyWithExpenses("Bakery");
  await addPlace();
  const first = join(root, "workouts");
  await cp(app, first, { recursive: true });
  const file = join(first, "app.publish.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  delete manifest.datasets.expenses;
  await writeFile(file, JSON.stringify(manifest));
  const check = start("workouts", "--with", "personal-control-tower", "--check");
  expect(await check.done).toBe(1);
  expect(check.lines.join("\n")).toContain(
    "Run personal-control-tower first with --migration personal-control-tower/expenses/dataset.json",
  );
  expect(await readdir(temporary)).toEqual([]);
}, 30_000);

it("runs two isolated apps on one disposable copy, then starts both over", async () => {
  await cp(resolve(EXAMPLE, "../when-we-can"), join(root, "when-we-can"), { recursive: true });
  const file = await copyWithRecords("when-we-can/list", (db) => {
    db.exec("UPDATE plans SET _record_version = 9");
  });
  const before = await readFile(file);
  const args = ["when-we-can/host", "--with", "when-we-can/guest", "--json"];
  const dev = start(...args);
  const ready = await dev.next("ready", "failed");
  if (ready.event === "failed") throw new Error(ready.message);
  expect(ready.records).toMatchObject([{ collection: "Gatherings" }]);
  expect(ready.companion?.appRoot).toBe("when-we-can/guest");
  expect(ready.companion?.operations.toSorted()).toEqual(["invitation", "offer", "withdraw"]);
  expect(describeDevEvent(ready)).toContain(ready.companion!.url);
  const host = new URL(ready.url);
  const guest = new URL(ready.companion!.url);
  expect(host.origin).not.toBe(guest.origin);
  expect(host.hash).not.toBe(guest.hash);
  const post = (link: URL, path: string, body?: object) =>
    fetch(link.origin + path, {
      method: "POST",
      headers: {
        origin: link.origin,
        "x-dohc-app-proof": link.hash.slice(1),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const call = (link: URL, operation: string, input = {}) =>
    post(link, "/backend", {
      id: "a",
      op: "backend.invoke",
      operation,
      input,
      idempotencyKey: randomUUID(),
    });
  const changedSince = async (link: URL, revision: number) => {
    const events = await post(link, "/events", { since: { "": revision }, holdMs: 0 });
    const { changed } = (await events.json()) as { changed: { revision: number }[] };
    expect(changed).toHaveLength(1);
    return changed[0]!.revision;
  };
  for (const link of [host, guest]) {
    const response = await fetch(link.origin + "/bootstrap");
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'self'");
    expect.soft((await response.text()).includes("Restart dohc-dev")).toBe(true);
    expect(await (await post(link, "/resume")).json()).toMatchObject({ html: expect.any(String) });
  }
  expect((await call(guest, "desk")).ok).toBe(false);
  const terms = { title: "Cinema", details: "Dusk", jobs: ["Screen", "Sound"] };
  expect((await call(host, "openPlan", { version: 9, ...terms })).ok).toBe(true);
  const opened = await changedSince(guest, 0);
  expect(opened).toBeGreaterThan(0);
  const read = await call(guest, "invitation", { ticket: null });
  expect(await read.json()).toMatchObject({ result: { ...terms, edition: 1, covered: 0 } });
  const offer = { id: 1, edition: 1, version: 0, ticket: null, nickname: "Jo", choices: [0] };
  expect((await call(guest, "offer", offer)).ok).toBe(true);
  expect(await changedSince(host, opened)).toBeGreaterThan(opened);
  expect(await (await call(host, "desk")).json()).toMatchObject({
    result: { version: 11, hands: [{ nickname: "Jo" }] },
  });
  const conflict = await call(host, "confirmPlan", { version: 10 });
  expect(conflict.headers.get("x-dohc-app-refusal")).toBe("1");
  expect(await conflict.json()).toMatchObject({ code: "stale" });
  const failed = dev.lines
    .map((line) => JSON.parse(line) as DevEvent)
    .find((e) => e.event === "refused" && e.operation === "confirmPlan");
  expect.soft(failed).toMatchObject({ appRoot: "when-we-can/host" });
  if (failed) expect.soft(describeDevEvent(failed)).toContain("when-we-can/host");
  expect((await post(guest, "/host", { op: "host.crashed", message: "No screen" })).ok).toBe(true);
  const crash = await dev.next("crashed");
  expect.soft(crash).toMatchObject({ appRoot: "when-we-can/guest", message: "No screen" });
  expect.soft(describeDevEvent(crash)).toContain("when-we-can/guest");
  dev.stop.abort();
  expect(await dev.done).toBe(0);
  for (const link of [host, guest]) await expect(post(link, "/resume")).rejects.toThrow();
  expect(await readFile(file)).toEqual(before);
  expect(await readdir(temporary)).toEqual([]);
  const check = start(...args, "--check", "--call", "desk");
  expect(await check.done).toBe(0);
  expect(await check.next("call")).toMatchObject({
    result: { stage: "draft", version: 9, hands: [] },
  });
  expect(await check.next("checked")).toMatchObject({
    ok: true,
    companion: { appRoot: "when-we-can/guest" },
  });
  expect(await readdir(temporary)).toEqual([]);
}, 90_000);

it("tries a migration on a private copy's records", async () => {
  await copyWithExpenses("Bakery");
  const migrate = (note: string) =>
    writeFile(
      join(root, "place.sql"),
      `ALTER TABLE expenses ADD COLUMN place TEXT;\nUPDATE expenses SET note = '${note}';`,
    );
  await migrate("moved");
  const migration = "personal-control-tower\\expenses\\dataset.json=place.sql";
  const dev = start("personal-control-tower", "--json", "--migration", migration, ...LIST);
  expect(await dev.next("failed")).toMatchObject({
    message: expect.stringContaining("Expenses already matches these rules"),
  });
  await addPlace();
  expect(await dev.next("failed")).toMatchObject({
    message: expect.stringContaining('The migration must make the table "expenses" with the same'),
  });
  await edit("expenses/schema.sql", "note TEXT,\n  place TEXT\n", "note TEXT\n, place TEXT");
  expect(await dev.next("call")).toMatchObject({ result: [{ merchant: "Bakery", note: "moved" }] });
  await dev.next("ready");

  await edit("index.tsx", 'title="Control Tower"', 'title="Second build"');
  expect(await dev.next("rebuilt")).not.toHaveProperty("restarted");
  await migrate("again");
  expect(await dev.next("call")).toMatchObject({ result: [{ merchant: "Bakery", note: "again" }] });
  expect(await dev.next("rebuilt")).toMatchObject({
    restarted: { records: [{ collection: "Expenses" }] },
  });
}, 90_000);

it("asks for a migration when new tables don't fit a private copy's records", async () => {
  await copyWithExpenses("Bakery");
  await addPlace();
  const check = start("personal-control-tower", "--check");
  expect(await check.done).toBe(1);
  expect(check.lines[0]).toBe(
    'Not built: The tables of "Expenses" changed, and this private copy holds records for them. Write the SQL that changes the old tables into the new ones in a file, and add --migration personal-control-tower/expenses/dataset.json=<file.sql>. Or add --empty to start without records.',
  );
}, 60_000);

it("removes the records that a killed run left", async () => {
  const ended = spawn(process.execPath, ["-e", ""]);
  await once(ended, "exit");
  const others = [`dohc-dev-${process.pid}-runner`, `dohc-dev-${ended.pid}-notes`, "someone-else"];
  for (const name of [`dohc-dev-${ended.pid}-killed`, ...others])
    await mkdir(join(temporary, name, ".dohc", "local"), { recursive: true });
  // Named like one, but not something dohc-dev made.
  others.push(`dohc-dev-${ended.pid}-photos`);
  await mkdir(join(temporary, others.at(-1)!, "2026"), { recursive: true });
  await removeLeftStores();
  expect((await readdir(temporary)).sort()).toEqual([...others].sort());
});

it.each([
  [["one", "two"], "Choose one app folder, not 2."],
  [["one", "--with", "two", "--with", "three"], "--with needs one companion app folder."],
  [["one", "--new", "--with", "two"], "--with runs two existing apps. Create the new app first."],
  [
    ["one", "--with", "two", "--allow-network"],
    "--with keeps both apps offline. Leave out --allow-network.",
  ],
  [
    ["--migration", "orders.sql"],
    "--migration needs a Collection and a file, for example --migration my-app/dataset.json=my-app/add-notes.sql.",
  ],
  [
    ["--empty", "--migration", "orders=orders.sql"],
    "--empty leaves no records to change, so it takes no --migration.",
  ],
  [["--port", "70000"], '--port needs a number from 1024 to 65535, not "70000".'],
  [["--port", "80"], '--port needs a number from 1024 to 65535, not "80".'],
  [["--check", "--port", "4400"], "--check opens no link, so it takes no --port."],
  [["--call", "=1"], "--call needs an operation's name, for example --call listItems."],
  [["--chekc"], "Unknown option '--chekc'."],
])("explains what is wrong with %j", (argv, message) => {
  expect(() => parseDevArgs(argv)).toThrow(new DevUsageError(message));
});

it("exits 2 for a mistake in the command, in words or as JSON", async () => {
  const words = start("nowhere");
  expect(await words.done).toBe(2);
  expect(words.errors).toEqual([
    "There is no folder at nowhere.",
    "Run dohc-dev --help for the options.",
  ]);
  const json = start("--json", "--call", "addItem={name}");
  expect(await json.done).toBe(2);
  expect(JSON.parse(json.lines[0]!)).toMatchObject({
    event: "failed",
    message: expect.stringContaining("--call addItem has input that is not JSON"),
  });
});

it("keeps companion apps inside one workspace even under a wider root", async () => {
  await mkdir(join(root, "other/.dohc"), { recursive: true });
  await writeFile(join(root, "other/.dohc/manifest.json"), "{}");
  await mkdir(join(root, "other/app"));
  const dev = start("personal-control-tower", "--with", "other/app", "--root", ".");
  expect(await dev.done).toBe(2);
  expect(dev.errors[0]).toContain("same workspace");
  expect(await readdir(temporary)).toEqual([]);
});

it("keeps an app's own words from controlling the terminal", () => {
  expect(describeDevEvent({ event: "crashed", message: "\u001b[2Jgone\u0007\nsecond line" })).toBe(
    "The page stopped working: [2Jgone\nsecond line",
  );
});
