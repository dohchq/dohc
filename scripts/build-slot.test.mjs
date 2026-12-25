import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { acquireBuildSlot, cargoMemoryFloorGb } from "../tools/rust-engine-program/build-slot.mjs";

const minute = 60_000;

/** A private slot root with fake free memory and a fake clock that moves `stepMs` at each look. */
function host(t, { freeGb = 32, stepMs = 0, slots = 4 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dohc-build-slot-"));
  const held = [];
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line.trim()));
  t.after(() => {
    for (const slot of held) slot.release();
    rmSync(root, { recursive: true, force: true });
  });
  const state = { root, lines, freeGb, clock: 0, looks: 0 };
  state.acquire = async (options = {}) => {
    const slot = await acquireBuildSlot({
      root,
      slots,
      pollMs: 1,
      waitMs: 20_000,
      memoryFloorGb: 6,
      freeMemory: () => {
        state.looks += 1;
        return state.freeGb;
      },
      now: () => (state.clock += stepMs),
      ...options,
    });
    held.push(slot);
    return slot;
  };
  state.tickets = () =>
    existsSync(join(root, "build-slot-queue"))
      ? readdirSync(join(root, "build-slot-queue")).filter((name) => name.endsWith(".json"))
      : [];
  state.until = async (condition) => {
    const deadline = performance.now() + 10_000;
    while (!condition()) {
      assert.ok(performance.now() < deadline, "the condition was not reached");
      await setImmediate();
    }
  };
  return state;
}

const memoryLines = (lines) => lines.filter((line) => /^Cargo (waits|continues)/u.test(line));

test("a lone build starts at once however little memory is free", async (t) => {
  const h = host(t, { freeGb: 0.5 });
  const slot = await h.acquire({ waitMs: 0 });
  assert.equal(slot.name, "build-slot-1");
  assert.deepEqual(memoryLines(h.lines), []);
});

test("another build waits for memory, then starts, and says each once", async (t) => {
  const h = host(t);
  await h.acquire();
  h.freeGb = 5.9;
  let second;
  // No wait for a slot is left, so only the hold keeps it waiting, and the hold must not use that wait up.
  const waiting = h.acquire({ waitMs: 0 }).then((slot) => (second = slot));
  await h.until(() => h.looks > 5);
  assert.equal(second, undefined);
  h.freeGb = 6;
  await waiting;
  assert.equal(second.name, "build-slot-2");
  const lines = memoryLines(h.lines);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Cargo waits for memory beside another build: 5\.9 GB free, 6\.0 GB/u);
  assert.match(lines[1], /^Cargo continues after \d+s of waiting for memory: 6\.0 GB free\.$/u);
});

test("a build waits for memory at most ten minutes in all", async (t) => {
  const h = host(t);
  await h.acquire();
  Object.assign(h, { freeGb: 1, looks: 0 });
  let clock = 0;
  const slot = await h.acquire({ now: () => (clock += minute) });
  assert.equal(slot.name, "build-slot-2");
  assert.ok(clock >= 11 * minute && clock <= 13 * minute, `stopped waiting at ${clock} ms`);
  assert.match(memoryLines(h.lines).at(-1), /^Cargo continues after 600s/u);
});

test("builds held for memory start in the order they came", async (t) => {
  const h = host(t, { slots: 2 });
  await h.acquire();
  h.freeGb = 1;
  const order = [];
  const first = h.acquire({ pollMs: 40 }).then((slot) => order.push("first") && slot);
  await h.until(() => h.tickets().length === 1);
  // It looks far more often, so it would win the free slot if a hold gave up its place.
  const second = h.acquire({ pollMs: 1 }).then((slot) => order.push("second") && slot);
  await h.until(() => h.tickets().length === 2);
  h.freeGb = 32;
  (await first).release();
  await second;
  assert.deepEqual(order, ["first", "second"]);
});

test("time held for memory does not use up the wait for a slot", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = host(t, { slots: 2 });
  await h.acquire();
  Object.assign(h, { freeGb: 1, looks: 0 });
  const waiting = h.acquire({ waitMs: minute });
  await h.until(() => h.looks > 2);
  // The wait only yields while it sleeps, so these two minutes pass while the build is held.
  t.mock.timers.tick(2 * minute);
  await h.until(() => h.looks > 5);
  // With the last slot taken by someone else, the build is waiting for a slot, no longer for memory.
  mkdirSync(join(h.root, "build-slot-2"));
  const taken = h.looks;
  await h.until(() => h.looks > taken + 3);
  Object.assign(h, { freeGb: 32 });
  rmSync(join(h.root, "build-slot-2"), { recursive: true });
  assert.equal((await waiting).name, "build-slot-2");
});

test("a caller's own hold replaces the memory wait", async (t) => {
  const h = host(t);
  await h.acquire();
  Object.assign(h, { freeGb: 1, looks: 0 });
  let asked = 0;
  await h.acquire({ hold: () => (++asked < 3 ? "The Linux job waits." : null) });
  assert.equal(h.looks, 0);
  assert.ok(asked >= 3);
  assert.deepEqual(memoryLines(h.lines), []);
});

test("a small machine waits for a fifth of its memory", () => {
  assert.equal(cargoMemoryFloorGb(64 * 1024 ** 3), 6);
  assert.equal(cargoMemoryFloorGb(16 * 1024 ** 3), 3.2);
});
