import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runLanes, sourceCheckLanes } from "./source-checks.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a failing source check fails the run, and every other check still runs", async () => {
  const started = [];
  const output = [];
  const running = new Set();
  const lane = (...names) => names.map((name) => ({ name, lane: names }));
  const failed = await runLanes([lane("a", "b", "c"), lane("d", "e")], {
    write: (text) => output.push(text),
    run: async ({ name, lane: names }) => {
      assert.ok(!names.some((other) => running.has(other)), `${name} overlaps its own lane`);
      started.push(name);
      running.add(name);
      await tick();
      running.delete(name);
      return { passed: name !== "b" && name !== "e", output: `${name} says`, seconds: 0 };
    },
  });
  assert.deepEqual(started.slice(0, 2), ["a", "d"]);
  assert.deepEqual(started.toSorted(), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(failed, ["b", "e"]);
  assert.ok(output.includes("== b: FAILED in 0.0 s\nb says\n"));
});

test("a check that cannot start or exits non-zero fails the run", async () => {
  const failed = await runLanes(
    [
      [
        { name: "missing", command: "dohc-no-such-command" },
        { name: "exit", command: 'node -e "process.exit(3)"' },
        { name: "fine", command: 'node -e ""' },
      ],
    ],
    { write: () => {} },
  );
  assert.deepEqual(failed, ["missing", "exit"]);
});

test("a failing check fails the command when the scripts folder is reached through a link", () => {
  const scratch = mkdtempSync(join(tmpdir(), "dohc-source-checks-"));
  try {
    mkdirSync(join(scratch, "real"));
    copyFileSync(
      new URL("source-checks.mjs", import.meta.url),
      join(scratch, "real/source-checks.mjs"),
    );
    writeFileSync(
      join(scratch, "package.json"),
      JSON.stringify({ scripts: { "test:repo:source:run": "node --version && node missing.mjs" } }),
    );
    symlinkSync(join(scratch, "real"), join(scratch, "scripts"), "junction");
    const { status, stdout } = spawnSync(process.execPath, ["scripts/source-checks.mjs"], {
      cwd: scratch,
      encoding: "utf8",
    });
    assert.match(stdout, /1 of 2 source checks failed: node missing\.mjs/u);
    assert.equal(status, 1);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the lanes run every listed check once and keep the two heavy ones apart", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const [heavy, light] = sourceCheckLanes().map((lane) => lane.map(({ command }) => command));
  assert.deepEqual(heavy.toSorted(), ["pnpm check:exports", "pnpm lint"]);
  assert.deepEqual(
    [...heavy, ...light].toSorted(),
    scripts["test:repo:source:run"].split(" && ").toSorted(),
  );
});
