import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runProfilingScenarios } from "./run-profiles.mjs";
import { seedProfilingWorkspaces } from "./seed-workspaces.mjs";

test("a failed profile leaves unrelated workspaces and later results intact", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "dohc-profiles-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const personal = join(output, "workspaces", "personal");
  await mkdir(personal, { recursive: true });
  const draft = join(personal, "draft.md");
  await writeFile(draft, "keep");

  const failures = await runProfilingScenarios({
    output,
    scenarios: [
      { artifact: "first", spec: "first.spec.ts" },
      { artifact: "second", spec: "second.spec.ts" },
    ],
    execute: async (_, args) => {
      if (args.includes("e2e/profiling/first.spec.ts")) throw new Error("interrupted");
      await writeFile(join(output, "second.json"), "{}");
    },
  });
  assert.deepEqual(failures, [{ scenario: "first", error: "interrupted" }]);
  assert.equal(await readFile(draft, "utf8"), "keep");
  await assert.rejects(
    seedProfilingWorkspaces({ output, scale: "tiny", seed: 1 }),
    /already exists/,
  );
  assert.equal(await readFile(join(output, "second.json"), "utf8"), "{}");
});
