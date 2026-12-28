import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { runDownloading } from "./run-downloading.mjs";

/** Runs a tool whose tries end with these errors in turn, or succeed on undefined. */
async function tool(...outcomes) {
  const tries = [];
  const result = await runDownloading("cargo", ["audit"], {
    attempts: 3,
    execute: async (_command, _args, { env }) => {
      tries.push(env);
      const error = outcomes[tries.length - 1];
      if (error) throw Object.assign(new Error("cargo failed"), error);
    },
  });
  return { result, tries };
}
const stalled = { timedOut: true, exitCode: null };

test("a stalled download starts again with an empty Cargo home", async () => {
  const { result, tries } = await tool(stalled);
  assert.deepEqual(result, { status: 0 });
  assert.equal(tries.length, 2);
  assert.equal(tries[0].CARGO_HOME, process.env.CARGO_HOME);
  assert.notEqual(tries[1].CARGO_HOME, tries[0].CARGO_HOME);
  assert.equal(existsSync(tries[1].CARGO_HOME), false);
});

test("a tool that reports a failure is not run again", async () => {
  const { result, tries } = await tool({ exitCode: 1, commandExitFailure: true });
  assert.deepEqual(result, { status: 1, error: undefined });
  assert.equal(tries.length, 1);
});

test("a download that stalls every time fails", async () => {
  const { result, tries } = await tool(stalled, stalled, stalled);
  assert.ok(result.error.timedOut);
  assert.equal(tries.length, 3);
});

test("Git's low-speed limit does not cut the download short", async (t) => {
  const before = process.env.GIT_HTTP_LOW_SPEED_LIMIT;
  t.after(() => {
    if (before === undefined) delete process.env.GIT_HTTP_LOW_SPEED_LIMIT;
    else process.env.GIT_HTTP_LOW_SPEED_LIMIT = before;
  });
  process.env.GIT_HTTP_LOW_SPEED_LIMIT = "262144";
  const { tries } = await tool();
  assert.equal("GIT_HTTP_LOW_SPEED_LIMIT" in tries[0], false);
});
