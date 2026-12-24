import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { describeDevEvent, DevUsageError, parseDevArgs, runDevCommand } from "./devCommand";
import type { DevEvent } from "./devRunner";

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
  const check = start(
    "personal-control-tower",
    "--check",
    "--json",
    ...["--call", TEA, "--call", "expenses.listExpenses"],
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

it("rebuilds on save at the same link, and starts empty only when the tables change", async () => {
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
  expect(await dev.next("rebuilt")).not.toHaveProperty("emptied");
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
  expect(await dev.next("rebuilt")).toMatchObject({ emptied: true });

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

it.each([
  [["one", "two"], "Choose one app folder, not 2."],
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

it("keeps an app's own words from controlling the terminal", () => {
  expect(describeDevEvent({ event: "crashed", message: "\u001b[2Jgone\u0007\nsecond line" })).toBe(
    "The page stopped working: [2Jgone\nsecond line",
  );
});
