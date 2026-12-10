import { lstat, lutimes, mkdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch, scratchParentProblem, sweepScratchParent } from "./testTemp";

const HOUR_MS = 60 * 60 * 1_000;
// The run doing the sweeping. Run-shaped, so the sweep's decision about
// every other entry is about that entry, never about the current run's name.
const THIS_RUN = "current-run-4821-0000000000000003";

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function age(path: string, nowMs: number, hours: number): Promise<void> {
  const when = new Date(nowMs - hours * HOUR_MS);
  await utimes(path, when, when);
}

describe("test scratch", () => {
  it("sweeps aged runs without removing recent or current runs", async () => {
    const harness = await createTestScratch("sweep-test-");
    const parent = join(harness, "runs");
    const old = join(parent, "old-run-4821-0000000000000001");
    const live = join(parent, `live-run-${process.pid}-0000000000000002`);
    const current = join(parent, THIS_RUN);
    await Promise.all([
      mkdir(old, { recursive: true }),
      mkdir(live, { recursive: true }),
      mkdir(current, { recursive: true }),
    ]);
    const nowMs = Date.now();
    await age(old, nowMs, 49);

    await sweepScratchParent(parent, current, nowMs);

    expect(await pathExists(old), "the sweep must remove an aged run").toBe(false);
    expect(await pathExists(live), "the sweep removed a recent run").toBe(true);
    expect(await pathExists(current), "the sweep removed the current run").toBe(true);
  });

  // A link is a leaf, not a door. Reading through one asks about a tree the
  // abandoned run does not own, and the answer pins it: an external target
  // still being written to reads as recent work, so the dead run is never
  // swept. The Rust twin uses `symlink_metadata` and this must match it.
  // `symlink(..., "junction")` is a junction on Windows — no privilege needed —
  // and an ordinary symlink everywhere else, where the type argument is ignored.
  it("does not follow a link out of an abandoned run", async () => {
    const harness = await createTestScratch("linked-activity-");
    const parent = join(harness, "runs");
    const abandoned = join(parent, "killed-run-4821-00000000000000dd");
    const outside = join(harness, "someone-elses-workspace");
    await mkdir(abandoned, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "engine.db"), "live");
    const link = join(abandoned, "link-to-live-work");
    await symlink(outside, link, "junction");

    const nowMs = Date.now();
    const when = new Date(nowMs - 49 * HOUR_MS);
    await lutimes(link, when, when);
    await age(abandoned, nowMs, 49);

    await sweepScratchParent(parent, join(parent, THIS_RUN), nowMs);

    expect(
      await pathExists(abandoned),
      "recent work behind a link is not this run's work, so the run is idle",
    ).toBe(false);
    expect(
      await pathExists(join(outside, "engine.db")),
      "the sweep must never delete through a link",
    ).toBe(true);
  });

  // Every account on a Mac or Linux host shares /tmp, so each user gets a
  // parent of their own that no other account may enter.
  describe.skipIf(process.platform === "win32")("per-user scratch parent", () => {
    const uid = process.getuid?.() ?? -1;

    it("refuses a parent another user owns", async () => {
      const parent = join(await createTestScratch("other-owner-"), "parent");
      await mkdir(parent, { mode: 0o700 });
      expect(scratchParentProblem(parent, await lstat(parent), uid + 1)).toMatch(/belongs to user/);
    });

    it("refuses a link in place of the parent", async () => {
      const harness = await createTestScratch("linked-parent-");
      const target = join(harness, "target");
      const parent = join(harness, "parent");
      await mkdir(target, { mode: 0o700 });
      await symlink(target, parent);
      expect(scratchParentProblem(parent, await lstat(parent), uid)).toMatch(/is not a directory/);
    });
  });

  // The parent this sweep walks is a shared directory in the platform temp
  // dir, and anything can land in it. Age says nothing about who made a
  // directory, and what follows the decision is a recursive delete — so only
  // names carrying the run shape are swept. The Rust twin holds the same line
  // in `sweep_refuses_an_aged_directory_that_is_not_run_shaped`.
  it("removes an aged run root, and never an aged directory of somebody else's", async () => {
    const harness = await createTestScratch("shape-guard-");
    const parent = join(harness, "runs");
    const mine = join(parent, "process-4821-0f3a1c0d5e2b7648");
    const theirs = join(parent, "notes-from-a-conference");
    await mkdir(mine, { recursive: true });
    await mkdir(theirs, { recursive: true });
    const theirFile = join(theirs, "do-not-delete.md");
    await writeFile(theirFile, "a year of work");

    const nowMs = Date.now();
    await age(theirFile, nowMs, 49);
    await age(theirs, nowMs, 49);
    await age(mine, nowMs, 49);

    await sweepScratchParent(parent, join(parent, THIS_RUN), nowMs);

    expect(
      await pathExists(theirFile),
      "an aged directory that is not run-shaped is not this sweep's to remove",
    ).toBe(true);
    expect(await pathExists(mine), "an aged run-shaped root must still be swept").toBe(false);
  });
});
