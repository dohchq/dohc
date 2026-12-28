import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseCLI } from "vitest/node";
import { checkLimit, checkRoot, focusedRun, stopTree, vitestPlan } from "./heavy-check.mjs";
import { processTable } from "./queue-supervisor.mjs";

const repoRoot = resolve(import.meta.dirname, "../..");
const wrapper = join(import.meta.dirname, "heavy-check.mjs");
const slotCode = new URL("../../tools/rust-engine-program/build-slot.mjs", import.meta.url).href;
// These commands also stop once their test's folder is gone, so a failed test leaves nothing running.
// This one reports that it runs, then exits once the test creates its release file.
const holdCommand = `
  const { existsSync, writeFileSync } = require("node:fs");
  const { dirname } = require("node:path");
  const [name, code] = process.argv.slice(1);
  writeFileSync(name + ".started", String(process.pid));
  setInterval(() => existsSync(name + ".release") && process.exit(Number(code ?? 0)), 20);
  setInterval(() => existsSync(dirname(name)) || process.exit(), 1000);
`;

// Counts the signals it gets, and takes a moment to clean up after the first.
const workerCommand = `
  const { existsSync, writeFileSync } = require("node:fs");
  const { dirname } = require("node:path");
  const [name, code] = process.argv.slice(1);
  const signals = [];
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => {
      signals.push(signal);
      writeFileSync(name + ".signals", "");
      if (signals.length === 1)
        setTimeout(() => {
          writeFileSync(name + ".cleaned", signals.length + " " + signals.join(" "));
          process.exit(Number(code ?? 0));
        }, 700);
    });
  writeFileSync(name + ".started", String(process.pid));
  setInterval(() => existsSync(dirname(name)) || process.exit(), 1000);
`;
// Starts a worker and stops at a signal without passing it on.
const parentCommand = `
  const { existsSync } = require("node:fs");
  const { dirname } = require("node:path");
  const [name, worker] = process.argv.slice(1);
  require("node:child_process").spawn(process.execPath, ["-e", worker, name], { stdio: "ignore" });
  setInterval(() => existsSync(dirname(name)) || process.exit(), 1000);
`;
const posix = {
  skip: process.platform === "win32" && "Windows cannot send a signal to one process",
};

const linuxTerminal = {
  skip: process.platform !== "linux" && "uses the Linux script command for a terminal",
};

// A stopped process stays in the table as a zombie until its new parent collects it.
const alive = (pid) => processTable().some((row) => row.pid === pid && !row.zombie);

async function until(condition, what) {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}.`);
    await sleep(20);
  }
}

/** A private slot root, and commands that use it. Nothing here can see the host's own slots. */
function fixture(t, limit = 1) {
  const root = mkdtempSync(join(tmpdir(), "dohc-heavy-check-"));
  const slots = join(root, "slots");
  const children = [];
  mkdirSync(slots);
  writeFileSync(join(slots, "heavy-checks"), `${limit}\n`);
  const env = {
    ...process.env,
    CI: "",
    DOHC_BUILD_SLOT_ROOT: slots,
    DOHC_CHECK_SLOT: "",
    npm_lifecycle_event: "fixture-check",
  };
  const start = (args, extra = {}, program = process.execPath) => {
    const child = spawn(program, args, {
      cwd: root,
      env: { ...env, ...extra },
      // A process group of its own, so an interrupted check does not wait for another test's processes.
      detached: process.platform !== "win32",
    });
    const run = { child, stdout: "", stderr: "", closed: once(child, "close") };
    child.stdout.on("data", (chunk) => (run.stdout += chunk));
    child.stderr.on("data", (chunk) => (run.stderr += chunk));
    children.push(run);
    return run;
  };
  t.after(async () => {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      await closed;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    root,
    slots,
    start,
    terminal: (args) => {
      const quoted = [process.execPath, ...args].map((arg) => `'${arg.replaceAll("'", "'\\''")}'`);
      return start(["-qec", quoted.join(" "), "/dev/null"], {}, "script");
    },
    check: (args, extra) => start([wrapper, "node", ...args], extra),
    hold: (name, code = 0) =>
      start([wrapper, "node", "-e", holdCommand, join(root, name), String(code)]),
    started: (name) => existsSync(join(root, `${name}.started`)),
    release: (name) => writeFileSync(join(root, `${name}.release`), ""),
    held: () => readdirSync(slots).filter((name) => /^check-slot-\d+$/u.test(name)),
  };
}

// Each test has its own slot root, so they run side by side.
describe("heavy check slots", { concurrency: 4 }, () => {
  test("only the configured number of checks run at once, and a waiter says who holds the slots", async (t) => {
    const host = fixture(t, 2);
    const [first, second] = [host.hold("first"), host.hold("second")];
    await until(() => host.started("first") && host.started("second"), "two checks");
    const third = host.hold("third");
    await until(() => /waiting for a check slot/u.test(third.stderr), "the third check to wait");
    assert.match(third.stderr, /check-slot-1: pid \d+.*fixture-check/u);
    assert.equal(third.stdout, "");
    assert.equal(host.started("third"), false);
    assert.equal(host.held().length, 2);
    host.release("first");
    await until(() => host.started("third"), "the third check to start");
    host.release("second");
    host.release("third");
    await Promise.all([first.closed, second.closed, third.closed]);
    assert.deepEqual(host.held(), []);
  });

  test("the command's arguments, output, and exit code pass through, and a failure frees the slot", async (t) => {
    const host = fixture(t);
    const script =
      "console.log(JSON.stringify(process.argv.slice(1)));console.error('err');process.exit(7)";
    const run = host.check(["-e", script, "two words", "--grep=@a|@b"]);
    assert.deepEqual(await run.closed, [7, null]);
    assert.deepEqual(JSON.parse(run.stdout), ["two words", "--grep=@a|@b"]);
    assert.equal(run.stderr.trim(), "err");
    assert.deepEqual(host.held(), []);
  });

  test("a check started by a check shares its slot", async (t) => {
    const host = fixture(t);
    const run = host.check([wrapper, "node", wrapper, "node", "-e", "console.log('inner')"]);
    assert.deepEqual(await run.closed, [0, null]);
    assert.equal(run.stdout.trim(), "inner");
    assert.doesNotMatch(run.stderr, /waiting/u);
  });

  test("an inherited marker counts only while its owner lives and holds the slot", async (t) => {
    const host = fixture(t);
    const holder = host.hold("holder");
    await until(() => host.started("holder"), "the holder");
    const gone = host.start(["-e", ""]);
    await gone.closed;
    const slot = join(host.slots, "check-slot-1");
    const stale = [
      { pid: gone.child.pid }, // Its process ended.
      { pid: process.pid, slot }, // Another process owns the slot now.
      { pid: process.pid, slot: join(host.slots, "check-slot-2") }, // The slot was released.
    ].map((marker, index) =>
      host.check(["-e", holdCommand, join(host.root, `stale-${index}`)], {
        DOHC_CHECK_SLOT: JSON.stringify(marker),
      }),
    );
    await until(() => stale.every((run) => /waiting/u.test(run.stderr)), "stale markers to wait");
    // The verifier's marker names no slot: its lane is its admission.
    const lane = host.check(["-e", "console.log('lane')"], {
      DOHC_CHECK_SLOT: JSON.stringify({ pid: process.pid }),
    });
    assert.deepEqual(await lane.closed, [0, null]);
    assert.equal(lane.stdout.trim(), "lane");
    for (const name of ["holder", "stale-0", "stale-1", "stale-2"]) host.release(name);
    await Promise.all([holder, ...stale].map((run) => run.closed));
  });

  test("a crashed check's slot goes to the next check", async (t) => {
    const host = fixture(t);
    const crashed = host.hold("crashed");
    await until(() => host.started("crashed"), "the check that crashes");
    crashed.child.kill("SIGKILL");
    await once(crashed.child, "exit");
    host.release("crashed"); // Its own command may outlive it.
    const owner = join(host.slots, "check-slot-1", "owner.json");
    assert.ok(existsSync(owner), "a crash leaves the slot behind");
    const past = new Date(Date.now() - 10 * 60_000);
    utimesSync(owner, past, past);
    const next = host.check(["-e", "console.log('next')"]);
    assert.deepEqual(await next.closed, [0, null]);
    assert.equal(next.stdout.trim(), "next");
  });

  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ])
    test(
      `${signal} to the wrapper alone stops every process its command started before the slot is freed`,
      posix,
      async (t) => {
        const host = fixture(t);
        const run = host.check(["-e", parentCommand, join(host.root, "worker"), workerCommand]);
        await until(() => host.started("worker"), "the worker");
        const worker = Number(readFileSync(join(host.root, "worker.started"), "utf8"));
        t.after(() => alive(worker) && process.kill(worker, "SIGKILL"));
        run.child.kill(signal);
        await until(() => existsSync(join(host.root, "worker.signals")), "the worker's signal");
        assert.equal(host.held().length, 1, "the slot is held while the worker cleans up");
        assert.deepEqual(await run.closed, [code, null]);
        assert.equal(readFileSync(join(host.root, "worker.cleaned"), "utf8"), `1 ${signal}`);
        assert.equal(alive(worker), false);
        assert.deepEqual(host.held(), signal === "SIGHUP" ? ["check-slot-1"] : []);
      },
    );

  test("a nested check's command gets a signal once", posix, async (t) => {
    const host = fixture(t);
    const run = host.check([wrapper, "node", "-e", workerCommand, join(host.root, "worker"), "7"]);
    await until(() => host.started("worker"), "the worker");
    run.child.kill("SIGTERM");
    assert.deepEqual(await run.closed, [7, null]);
    assert.equal(readFileSync(join(host.root, "worker.cleaned"), "utf8"), "1 SIGTERM");
    assert.deepEqual(host.held(), []);
  });

  test("a process that ignores the signal is killed after the grace", posix, async (t) => {
    const host = fixture(t);
    const before = new Set(processTable().map((row) => row.pid));
    const ignores = `process.on("SIGTERM", () => {}); ${holdCommand}`;
    const child = spawn(process.execPath, [
      "-e",
      parentCommand,
      join(host.root, "worker"),
      ignores,
    ]);
    await until(() => host.started("worker"), "the worker");
    const worker = Number(readFileSync(join(host.root, "worker.started"), "utf8"));
    t.after(() => alive(worker) && process.kill(worker, "SIGKILL"));
    const began = Date.now();
    await stopTree(child, "SIGTERM", { graceMs: 1000, before });
    assert.ok(Date.now() - began >= 1000);
    assert.equal(child.signalCode, "SIGTERM");
    assert.equal(alive(worker), false);
  });

  test(
    "Ctrl+C in a terminal reaches the command once, and its cleanup and exit code stand",
    linuxTerminal,
    async (t) => {
      const host = fixture(t);
      const terminal = host.terminal([
        wrapper,
        "node",
        "-e",
        workerCommand,
        join(host.root, "worker"),
        "7",
      ]);
      await until(() => host.started("worker"), "the command");
      terminal.child.stdin.write("\x03");
      assert.deepEqual(await terminal.closed, [7, null]);
      assert.equal(readFileSync(join(host.root, "worker.cleaned"), "utf8"), "1 SIGINT");
      assert.deepEqual(host.held(), []);
    },
  );

  test(
    "Ctrl+C keeps the slot for a process whose parent stopped at once",
    linuxTerminal,
    async (t) => {
      const host = fixture(t);
      const terminal = host.terminal([
        wrapper,
        "node",
        "-e",
        parentCommand,
        join(host.root, "worker"),
        workerCommand,
      ]);
      await until(() => host.started("worker"), "the worker");
      terminal.child.stdin.write("\x03");
      await until(() => existsSync(join(host.root, "worker.signals")), "the worker's signal");
      assert.deepEqual(await terminal.closed, [130, null]);
      assert.equal(readFileSync(join(host.root, "worker.cleaned"), "utf8"), "1 SIGINT");
      assert.deepEqual(host.held(), []);
    },
  );

  test(
    "a closed terminal leaves the slot to the stale sweep, since detached commands can outlive it",
    posix,
    async (t) => {
      const host = fixture(t);
      const detaches = parentCommand.replace('stdio: "ignore"', 'stdio: "ignore", detached: true');
      const run = host.check(["-e", detaches, join(host.root, "worker"), workerCommand]);
      await until(() => host.started("worker"), "the worker");
      const worker = Number(readFileSync(join(host.root, "worker.started"), "utf8"));
      t.after(() => alive(worker) && process.kill(worker, "SIGKILL"));
      process.kill(-Number(run.child.pid), "SIGHUP");
      assert.deepEqual(await run.closed, [129, null]);
      assert.equal(alive(worker), true);
      assert.deepEqual(host.held(), ["check-slot-1"]);
    },
  );

  test(
    "a check that cannot confirm its command stopped leaves its slot to the stale sweep",
    posix,
    async (t) => {
      const host = fixture(t);
      mkdirSync(join(host.root, "bin"));
      writeFileSync(join(host.root, "bin/ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const run = host.check(["-e", holdCommand, join(host.root, "held")], {
        PATH: `${join(host.root, "bin")}:${process.env.PATH}`,
      });
      await until(() => host.started("held"), "the command");
      run.child.kill("SIGTERM");
      assert.deepEqual(await run.closed, [143, null]);
      assert.match(run.stderr, /Could not confirm/u);
      assert.deepEqual(host.held(), ["check-slot-1"]);
    },
  );

  test("a check that waits for a build slot does not deadlock with the build", async (t) => {
    const host = fixture(t);
    const takeBuildSlot = `
    const { acquireBuildSlot } = await import(${JSON.stringify(slotCode)});
    const slot = await acquireBuildSlot({ root: ${JSON.stringify(host.slots)}, slots: 1 });
  `;
    const build = host.start([
      "--input-type=module",
      "-e",
      `${takeBuildSlot}
     const { existsSync, writeFileSync } = await import("node:fs");
     writeFileSync("build.started", "");
     const timer = setInterval(() => {
       if (!existsSync("build.release")) return;
       clearInterval(timer);
       slot.release();
     }, 20);`,
    ]);
    await until(() => host.started("build"), "the build");
    const check = host.check([
      "--input-type=module",
      "-e",
      `${takeBuildSlot} slot.release(); console.log("checked");`,
    ]);
    await until(() => /waiting for a build slot/u.test(check.stdout), "the check to wait");
    assert.equal(host.held().length, 1);
    host.release("build");
    assert.deepEqual(await build.closed, [0, null]);
    assert.deepEqual(await check.closed, [0, null]);
    assert.match(check.stdout, /checked/u);
  });

  test("a check that gets no slot in time does not run and says so", async (t) => {
    const host = fixture(t);
    const holder = host.hold("holder");
    await until(() => host.started("holder"), "the holder");
    const late = host.start([
      "--input-type=module",
      "-e",
      `const { takeCheckSlot } = await import(${JSON.stringify(new URL("./heavy-check.mjs", import.meta.url).href)});
     await takeCheckSlot("late check", { wait: 200 }).catch((error) => {
       console.error(error.message);
     });`,
    ]);
    assert.deepEqual(await late.closed, [75, null]);
    assert.match(late.stderr, /late check did not run, so it has no result/u);
    assert.match(late.stderr, /check-slot-1: pid \d+/u);
    host.release("holder");
    await holder.closed;
  });

  test("CI, a computer without the queue, and a limit of 0 take no slot", async (t) => {
    const host = fixture(t);
    const holder = host.hold("holder");
    await until(() => host.started("holder"), "the holder");
    const ci = host.check(["-e", "console.log('ci')"], { CI: "true" });
    assert.deepEqual(await ci.closed, [0, null]);
    assert.equal(ci.stdout.trim(), "ci");
    assert.equal(ci.stderr, "");
    const windows = (installed) => checkRoot({}, { platform: "win32", installed: () => installed });
    assert.equal(windows(false), null);
    assert.equal(windows(true), "C:\\w\\_locks");
    assert.equal(checkRoot({ CI: "true" }, { platform: "win32", installed: () => true }), null);
    writeFileSync(join(host.slots, "heavy-checks"), "0");
    const unlimited = host.check(["-e", "console.log('unlimited')"]);
    assert.deepEqual(await unlimited.closed, [0, null]);
    assert.deepEqual(host.held(), ["check-slot-1"]);
    host.release("holder");
    await holder.closed;
  });

  test("the limit is 3 unless the slot root says otherwise", (t) => {
    const root = mkdtempSync(join(tmpdir(), "dohc-heavy-limit-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    t.mock.method(console, "error", () => {});
    assert.equal(checkLimit(root), 3);
    for (const [setting, limit] of [
      ["5\n", 5],
      ["0", 0],
      ["9", 3],
      ["many", 3],
    ]) {
      writeFileSync(join(root, "heavy-checks"), setting);
      assert.equal(checkLimit(root), limit, setting);
    }
  });

  test("vitest's arguments are read as vitest reads them", () => {
    // Each was checked against vitest itself, in a terminal and without one.
    for (const [line, terminal, otherwise = terminal] of [
      ["", true, false],
      ["-t run", true, false],
      ["src/run.test.ts", true, false],
      ["run", false],
      ["list", false],
      ["--retry 0 run", false],
      ["--run --watch", false],
      ["watch --run", false],
      ["watch", true],
      ["--retry 0 watch", true],
      ["dev", true],
      ["run --watch", true],
    ]) {
      const args = line.split(" ").filter(Boolean);
      assert.equal(vitestPlan(parseCLI, args, true).watching, terminal, `"${line}" in a terminal`);
      assert.equal(vitestPlan(parseCLI, args, false).watching, otherwise, `"${line}" without one`);
    }
    const filters = (...args) => vitestPlan(parseCLI, args, false).filters;
    assert.deepEqual(filters("list", "src/a.test.ts"), ["src/a.test.ts"]);
    assert.deepEqual(filters("--retry", "0", "run", "-t", "a name", "src/a.test.ts"), [
      "src/a.test.ts",
    ]);
    assert.deepEqual(
      filters("related", "src/a.test.ts"),
      [],
      "a file's dependents can be a whole suite",
    );
  });

  test("a run is focused when its names match at most five test files", (t) => {
    const root = mkdtempSync(join(tmpdir(), "dohc-heavy-focus-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const folder of ["src/few", "src/five", "src/many", "node_modules/few", "e2e", "scripts"])
      mkdirSync(join(root, folder), { recursive: true });
    for (let index = 0; index < 6; index += 1)
      writeFileSync(join(root, `src/many/${index}.test.ts`), "");
    for (let index = 0; index < 5; index += 1)
      writeFileSync(join(root, `src/five/${index}.test.ts`), "");
    // Playwright and node:test run these, not vitest.
    for (const file of ["e2e/five.spec.ts", "scripts/five.test.mjs"])
      writeFileSync(join(root, file), "");
    for (const file of ["src/few/Note.test.tsx", "node_modules/few/x.test.ts", "src/few/Note.tsx"])
      writeFileSync(join(root, file), "");
    for (const names of [
      ["src/few/Note.test.tsx"],
      ["src/few/Note.test.tsx:12"],
      ["./src/few/Note.test.tsx"],
      [join(root, "src/few/Note.test.tsx")],
      ["note", "src/many/0.test.ts"],
      ["src/few"],
      ["five"],
    ])
      assert.equal(focusedRun(names, root, root), true, names.join(" "));
    for (const names of [
      [],
      ["."],
      ["src"],
      ["src/many/"],
      [".test.ts"],
      ["note", "many"],
      ["typo"],
      ["e2e/five.spec.ts"],
    ])
      assert.equal(focusedRun(names, root, root), false, names.join(" "));
    // A trailing slash keeps a folder's name whole: "man/" is one file, and "man" is also the six in "many".
    mkdirSync(join(root, "src/man"));
    writeFileSync(join(root, "src/man/0.test.ts"), "");
    for (const name of ["man", "src/man", "./src/man", join(root, "src/man")]) {
      assert.equal(focusedRun([name], root, root), false, name);
      assert.equal(focusedRun([`${name}/`], root, root), true, `${name}/`);
    }
    // vitest reads backslashes in a filter as slashes on Windows only.
    assert.equal(focusedRun(["src\\man\\"], root, root), process.platform === "win32");
    // vitest resolves a filter against the working directory, not its root.
    const [parent, folder] = [dirname(root), basename(root)];
    assert.equal(focusedRun([`${folder}/src/many`], root, parent), false);
    assert.equal(focusedRun([`${folder}/src/few`], root, parent), true);
    // A config can include test files from outside its root.
    const outside = ["../../examples/a/a.test.mts", "../../examples/b/b.test.mts"];
    for (const names of [[outside[0]], outside, ["examples/b/b.test.mts"]])
      assert.equal(focusedRun(names, root, root, outside), true, names.join(" "));
    for (const names of [[".test."], ["examples", "many"], ["typo"]])
      assert.equal(focusedRun(names, root, root, outside), false, names.join(" "));
  });

  /** Stands in for vitest's own entry, which loads a config in the process that runs the suite. */
  const suiteFixture = (t) => {
    const host = fixture(t);
    mkdirSync(join(host.root, "cli"));
    mkdirSync(join(host.root, "src"));
    for (let index = 0; index < 6; index += 1)
      writeFileSync(join(host.root, `src/${index}.test.ts`), "");
    const cli = join(host.root, "cli/vitest.mjs");
    writeFileSync(
      cli,
      `import { existsSync, writeFileSync } from "node:fs";
     import { checkWorkers } from ${JSON.stringify(new URL("./heavy-check.mjs", import.meta.url).href)};
     console.log("workers", await checkWorkers(8, { outside: ["../../examples/a/a.test.mts"] }));
     if (existsSync("hold")) {
       writeFileSync("suite.started", "");
       const timer = setInterval(() => existsSync("suite.release") && clearInterval(timer), 20);
     }`,
    );
    return { ...host, vitest: (args, extra) => host.start([cli, ...args], extra) };
  };

  test("a vitest suite holds a slot until vitest exits; a focused run takes none and gets two workers", async (t) => {
    const host = suiteFixture(t);
    writeFileSync(join(host.root, "hold"), "");
    const suite = host.vitest(["run"]);
    await until(() => host.started("suite"), "the suite");
    rmSync(join(host.root, "hold"));
    assert.match(suite.stdout, /workers 8/u);
    const quick = [
      ["run", "src/1.test.ts"],
      ["--run", "1.test"],
      ["run", "-t", "a name", "src/1.test.ts"],
      ["run", "../../examples/a/a.test.mts"],
      ["watch"],
      ["--retry", "0", "watch"],
    ];
    const suites = [
      ["run"],
      ["--run"],
      ["--retry", "0", "run"],
      [],
      ["run", ".test.ts"],
      ["run", "-t", "a name"],
    ];
    const small = quick.map((args) => host.vitest(args));
    for (const [index, run] of small.entries()) {
      assert.deepEqual(await run.closed, [0, null]);
      assert.match(run.stdout, /workers 2/u, quick[index].join(" "));
    }
    const large = suites.map((args) => host.vitest(args));
    for (const [index, run] of large.entries())
      await until(
        () => /waiting for a check slot/u.test(run.stderr),
        `"${suites[index].join(" ")}" to wait`,
      );
    host.release("suite");
    assert.deepEqual(await suite.closed, [0, null]);
    for (const run of large) {
      assert.deepEqual(await run.closed, [0, null]);
      assert.match(run.stdout, /workers 8/u);
    }
    assert.deepEqual(host.held(), []);
    const ci = host.vitest(["run", "src/1.test.ts"], { CI: "true" });
    await ci.closed;
    assert.match(ci.stdout, /workers 8/u);
  });

  test(
    "an interrupted vitest suite stops at once and leaves its slot to the stale sweep",
    posix,
    async (t) => {
      for (const [signal, code] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ]) {
        const host = suiteFixture(t);
        writeFileSync(join(host.root, "hold"), "");
        const suite = host.vitest(["run"]);
        await until(() => host.started("suite"), "the suite");
        suite.child.kill(signal);
        assert.deepEqual(await suite.closed, [code, null]);
        assert.deepEqual(host.held(), ["check-slot-1"]);
      }
    },
  );

  test("pnpm test queues suites but still handles file arguments while the slot is busy", async (t) => {
    const host = fixture(t);
    const { scripts } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    const [node, entry, ...options] = scripts.test.split(" ");
    assert.equal(node, "node");
    const invoke = (...args) => host.start([join(repoRoot, entry), ...options, ...args]);
    host.hold("suite");
    await until(() => host.started("suite"), "the suite");
    const bad = invoke("missing.test.ts");
    await until(
      () =>
        bad.stderr.includes("Expected an existing Vitest file") ||
        bad.stderr.includes("waiting for a check slot"),
      "the file argument",
    );
    assert.match(bad.stderr, /Expected an existing Vitest file/);
    assert.deepEqual(await bad.closed, [1, null]);
    for (const args of [[], ["--package", "@dohc/workspace-core"]]) {
      const suite = invoke(...args);
      await until(() => suite.stderr.includes("waiting for a check slot"), "the suite to queue");
    }
  });

  test("the commands agents run take a slot, and the verifier's lane is exempt", () => {
    const { scripts } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    for (const name of [
      "typecheck",
      "qa:smoke",
      "qa:e2e",
      "test:repo",
      "test:repo:tree",
      "test:repo:source",
    ])
      assert.match(scripts[name], /^node scripts\/verification\/heavy-check\.mjs (?:node|pnpm) /u);
    assert.match(
      readFileSync(join(import.meta.dirname, "verify.mjs"), "utf8"),
      /process\.env\.DOHC_CHECK_SLOT = JSON\.stringify\(\{ pid: process\.pid \}\)/u,
    );
  });
});
