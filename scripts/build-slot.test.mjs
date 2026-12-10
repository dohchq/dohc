import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireBuildSlot,
  acquireExclusiveSlot,
  acquireVerificationSlot,
  capBuildParallelism,
  reclaimStaleSlots,
  resolveBuildBudget,
} from "../tools/rust-engine-program/build-slot.mjs";

const slotRoot = () => mkdtempSync(join(tmpdir(), "dohc-build-slot-"));
const verifier = fileURLToPath(new URL("../scripts/verification/verify.mjs", import.meta.url));
const verifierLane = (env, options) =>
  acquireVerificationSlot(env, { entry: verifier, ...options });

test("exclusive local ownership rejects live owners without creating a queue", (t) => {
  const root = slotRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = {
    root,
    kind: "checkout",
    metadata: { purpose: "PR verification", checkout: "fixture-checkout", commit: "fixture-sha" },
  };
  const owner = acquireExclusiveSlot(options);
  t.after(() => owner.release());
  assert.throws(
    () => acquireExclusiveSlot(options),
    new RegExp(`pid ${process.pid}.*PR verification.*fixture-checkout.*fixture-sha`),
  );
  assert.equal(existsSync(join(root, "checkout-queue")), false);
  owner.release();
  const next = acquireExclusiveSlot(options);
  next.release();
});

test("exclusive local ownership recovers a dead PID but protects incomplete claims", (t) => {
  const root = slotRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "checkout-1");
  mkdirSync(dir);
  assert.throws(() => acquireExclusiveSlot({ root, kind: "checkout" }), /Another run owns/);
  writeFileSync(
    join(dir, "owner.json"),
    JSON.stringify({ pid: deadPid(), start: new Date().toISOString() }),
  );
  const owner = acquireExclusiveSlot({ root, kind: "checkout" });
  owner.release();
  assert.equal(existsSync(dir), false);
});

function queueProbe(root, script, timeout = 5000) {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import timers from "node:timers/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { acquireBuildSlot } from ${JSON.stringify(new URL("../tools/rust-engine-program/build-slot.mjs", import.meta.url).href)};
    const root = process.argv[1];
    ${script}
  `,
      root,
    ],
    { encoding: "utf8", timeout },
  );
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
}

test("readable but unwritable roots and queues fail before polling", () => {
  const root = slotRoot();
  try {
    for (const code of ["EPERM", "EACCES"]) {
      for (const directory of [root, join(root, "build-slot-queue")]) {
        queueProbe(
          root,
          `
          fs.mkdirSync(join(root, "build-slot-queue"), { recursive: true });
          const mkdir = fs.mkdirSync;
          const write = fs.writeFileSync;
          const directory = ${JSON.stringify(directory)};
          fs.mkdirSync = (path, ...args) => {
            if ((directory === root && path.startsWith(join(root, ".access-probe-"))) || path === join(root, "reclaim.lock")) {
              throw Object.assign(new Error("directory unwritable"), { code: ${JSON.stringify(code)} });
            }
            return mkdir(path, ...args);
          };
          fs.writeFileSync = (path, ...args) => {
            if (directory !== root && (path.endsWith(".json.tmp") || path.startsWith(join(directory, ".access-probe-")))) {
              throw Object.assign(new Error("queue unwritable"), { code: ${JSON.stringify(code)} });
            }
            return write(path, ...args);
          };
          timers.setTimeout = async () => { assert.fail("root faults must not poll"); };
          syncBuiltinESMExports();
          await assert.rejects(acquireBuildSlot({ root, slots: 1, waitMs: 6 * 60 * 60_000 }), { code: ${JSON.stringify(code)} });
        `,
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function deadPid() {
  const res = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  assert.equal(res.status, 0);
  return res.pid;
}

function plantSlot(root, i, { pid, heartbeatAgeMs, kind = "build-slot" }) {
  const dir = join(root, `${kind}-${i}`);
  mkdirSync(dir, { recursive: true });
  const ownerPath = join(dir, "owner.json");
  writeFileSync(ownerPath, JSON.stringify({ pid, start: new Date().toISOString() }));
  const then = new Date(Date.now() - heartbeatAgeMs);
  utimesSync(ownerPath, then, then);
  return dir;
}

test("the budget is an even share of the cores across four slots", () => {
  const budget = resolveBuildBudget({ DOHC_BUILD_SLOT_ROOT: "X:\\locks" }, { cores: 32 });
  assert.deepEqual(budget, {
    root: "X:\\locks",
    slots: 4,
    jobs: 8,
    diskFloorGb: 40,
  });

  assert.equal(resolveBuildBudget({ DOHC_BUILD_SLOT_ROOT: "X:" }, { cores: 4 }).jobs, 1);

  assert.equal(resolveBuildBudget({}, { platform: "linux", cores: 32 }), null);
  assert.equal(
    resolveBuildBudget({ DOHC_BUILD_SLOT_ROOT: "" }, { platform: "linux", cores: 32 }),
    null,
  );
});

test("inherited compiler and test settings cannot exceed a lane's budget", () => {
  const source = {
    CARGO_BUILD_JOBS: "64",
    RUST_TEST_THREADS: "2",
    NEXTEST_TEST_THREADS: "num-cpus",
    OTHER: "keep",
  };
  assert.deepEqual(capBuildParallelism(source, 8), {
    CARGO_BUILD_JOBS: "8",
    RUST_TEST_THREADS: "2",
    NEXTEST_TEST_THREADS: "8",
    OTHER: "keep",
  });
  assert.equal(source.CARGO_BUILD_JOBS, "64");
  assert.equal(capBuildParallelism({ RUST_TEST_THREADS: "2" }, 8).NEXTEST_TEST_THREADS, "2");
  const capped = capBuildParallelism(
    { cargo_build_jobs: "2", CARGO_BUILD_JOBS: "99", RUST_TEST_THREADS: "-1" },
    4,
  );
  assert.equal(capped.CARGO_BUILD_JOBS, "4");
  assert.equal(capped.cargo_build_jobs, undefined);
  assert.equal(capped.RUST_TEST_THREADS, "4");
  assert.throws(() => capBuildParallelism({}, 0), /positive integer/);
});

test("a hold that throws after its slot was created gives the slot back", async () => {
  const root = slotRoot();
  try {
    let looks = 0;
    const hold = () => {
      looks += 1;
      if (looks > 1) throw new Error("the deadline passed");
      return null;
    };
    await assert.rejects(
      acquireBuildSlot({ root, slots: 1, waitMs: 5000, pollMs: 1, hold }),
      /the deadline passed/,
    );
    assert.equal(looks, 2);
    assert.deepEqual(
      readdirSync(root).filter((name) => /^build-slot-\d$/u.test(name)),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cooperative budget cancellation stops its child before releasing the slot and running caller finally", () => {
  for (const [signal, status] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    const root = slotRoot();
    const childRecord = join(root, "child.json");
    let childStopped = false;
    try {
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import { existsSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        import { withBuildBudget } from ${JSON.stringify(new URL("verification/build.mjs", import.meta.url).href)};
        import { run } from ${JSON.stringify(new URL("verification/process.mjs", import.meta.url).href)};
        const root = process.argv[1];
        const signal = process.argv[2];
        const slot = join(root, "build-slot-1");
        let child;
        let heldAfterSignal = false;
        let rejected = false;
        try {
          await withBuildBudget(env => run(process.execPath, ["-e", "setInterval(() => {}, 1000); console.log('child-ready');"], {
            env,
            onSpawn: spawned => {
              child = spawned;
              writeFileSync(join(root, "child.json"), JSON.stringify({ pid: child.pid }));
              let output = "";
              child.stdout.on("data", function ready(chunk) {
                output += String(chunk);
                if (!output.includes("child-ready")) return;
                child.stdout.off("data", ready);
                assert.equal(existsSync(slot), true);
                process.emit(signal);
                heldAfterSignal = existsSync(slot);
              });
            },
          }));
        } catch (error) {
          assert.match(error.message, /interrupted/);
          rejected = true;
        } finally {
          writeFileSync(join(root, "finally.json"), JSON.stringify({
            rejected, heldAfterSignal, slotExists: existsSync(slot),
            childStopped: Boolean(child && (child.exitCode !== null || child.signalCode !== null)),
          }));
        }
      `,
          root,
          signal,
        ],
        {
          encoding: "utf8",
          timeout: 20_000,
          killSignal: "SIGKILL",
          env: { ...process.env, DOHC_BUILD_SLOT_ROOT: root, DOHC_GATE_DISK_FLOOR_GB: "0" },
        },
      );
      const finallyPath = join(root, "finally.json");
      const cleanup = existsSync(finallyPath)
        ? JSON.parse(readFileSync(finallyPath, "utf8"))
        : null;
      childStopped = cleanup?.childStopped === true;
      assert.equal(result.error, undefined);
      assert.equal(result.status, status, result.stderr);
      assert.deepEqual(cleanup, {
        rejected: true,
        heldAfterSignal: true,
        slotExists: false,
        childStopped: true,
      });
      assert.equal(existsSync(join(root, "build-slot-1")), false);
    } finally {
      if (!childStopped && existsSync(childRecord)) {
        const { pid } = JSON.parse(readFileSync(childRecord, "utf8"));
        if (Number.isInteger(pid) && pid > 0) {
          if (process.platform === "win32") {
            const stopped = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
              timeout: 5000,
              windowsHide: true,
            });
            if (stopped.status !== 0) {
              try {
                process.kill(pid, "SIGKILL");
              } catch (error) {
                if (error.code !== "ESRCH") throw error;
              }
            }
          } else {
            try {
              process.kill(-pid, "SIGKILL");
            } catch (error) {
              if (error.code !== "ESRCH") throw error;
            }
          }
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("acquire takes a free slot, writes its owner, and release frees it", async () => {
  const root = slotRoot();
  try {
    const slot = await acquireBuildSlot({ root, slots: 1, waitMs: 0 });
    assert.equal(slot.name, "build-slot-1");
    const owner = JSON.parse(readFileSync(join(slot.dir, "owner.json"), "utf8"));
    assert.equal(owner.pid, process.pid);
    slot.release();
    assert.equal(existsSync(slot.dir), false);
    slot.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release removes nothing when the slot no longer holds this claim", async () => {
  const root = slotRoot();
  const events = ["exit", "SIGINT", "SIGTERM"];
  const listenersBefore = events.map((event) => process.listeners(event));
  try {
    const slot = await acquireBuildSlot({ root, slots: 1, waitMs: 0 });
    writeFileSync(
      join(slot.dir, "owner.json"),
      JSON.stringify({ pid: 99999, start: "someone else" }),
    );
    slot.release();
    assert.deepEqual(
      events.map((event) => process.listeners(event)),
      listenersBefore,
    );
    assert.equal(existsSync(slot.dir), true, "release must not delete a slot it no longer owns");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only this checkout's PR verifier can take a verification lane", async (t) => {
  const root = slotRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { DOHC_BUILD_SLOT_ROOT: root };
  assert.throws(() => acquireVerificationSlot(env), /Only the PR verifier/);
  for (const entry of [
    "",
    join(root, "run-admitted-host.mjs"),
    join(root, "scripts/verification/verify.mjs"),
  ]) {
    assert.throws(() => acquireVerificationSlot(env, { entry }), /Only the PR verifier/);
  }
  assert.deepEqual(readdirSync(root), []);
  const lane = await verifierLane(env);
  assert.equal(lane.name, "verification-slot-1");
  lane.release();
});

test("a full house is refused with the constraint, the limit, and the holders", async () => {
  const root = slotRoot();
  try {
    plantSlot(root, 1, { pid: process.pid, heartbeatAgeMs: 0 });
    await assert.rejects(acquireBuildSlot({ root, slots: 1, waitMs: 0 }), (error) => {
      assert.match(error.message, /concurrency budget is 1 concurrent cargo lane/);
      assert.match(error.message, new RegExp(`pid ${process.pid}`));
      return true;
    });
    assert.match(readFileSync(join(root, "events.log"), "utf8"), /denied: pid/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale slot with a dead owner is reclaimed; acquisition proceeds", async () => {
  const root = slotRoot();
  try {
    plantSlot(root, 1, { pid: deadPid(), heartbeatAgeMs: 45 * 60_000 });
    const slot = await acquireBuildSlot({
      root,
      slots: 1,
      waitMs: 0,
      staleMs: 30 * 60_000,
    });
    assert.equal(slot.name, "build-slot-1");
    slot.release();
    assert.match(readFileSync(join(root, "events.log"), "utf8"), /reclaimed build-slot-1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live owner is never reclaimed: fresh heartbeat or alive pid protects it", () => {
  const root = slotRoot();
  try {
    // Dead owner, fresh heartbeat: the OS may have reused the pid.
    plantSlot(root, 1, { pid: deadPid(), heartbeatAgeMs: 0 });
    // Live owner, stale heartbeat: a wedged-but-alive lane still owns it.
    plantSlot(root, 2, { pid: process.pid, heartbeatAgeMs: 45 * 60_000 });
    assert.equal(reclaimStaleSlots({ root, slots: 2, staleMs: 30 * 60_000 }), 0);
    assert.equal(existsSync(join(root, "build-slot-1")), true);
    assert.equal(existsSync(join(root, "build-slot-2")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function plantOwner(root, i, owner, heartbeatAgeMs, kind = "build-slot") {
  const dir = join(root, `${kind}-${i}`);
  mkdirSync(dir, { recursive: true });
  const ownerPath = join(dir, "owner.json");
  writeFileSync(ownerPath, JSON.stringify({ start: new Date().toISOString(), ...owner }));
  const then = new Date(Date.now() - heartbeatAgeMs);
  utimesSync(ownerPath, then, then);
  return dir;
}

for (const [when, successorOwner] of [
  ["after it wrote its owner", "successor"],
  ["before it wrote its owner", null],
]) {
  test(`a sweep that lost its lock stops and leaves a successor's lock taken ${when}`, () => {
    const root = slotRoot();
    try {
      plantOwner(root, 1, { pid: process.pid, created: "lost-lock-claimer" }, 3 * 60_000);
      const lock = join(root, "reclaim.lock");
      const identify = () => {
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
        if (successorOwner) writeFileSync(join(lock, "owner"), successorOwner);
        return "later process";
      };
      assert.equal(reclaimStaleSlots({ root, slots: 1, staleMs: 30 * 60_000, identify }), 0);
      assert.equal(existsSync(join(root, "build-slot-1")), true);
      assert.deepEqual(readdirSync(lock), successorOwner ? ["owner"] : []);
      if (successorOwner) assert.equal(readFileSync(join(lock, "owner"), "utf8"), successorOwner);
      assert.deepEqual(
        readdirSync(root).filter((name) => name.startsWith("reclaim.lock.")),
        [],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
