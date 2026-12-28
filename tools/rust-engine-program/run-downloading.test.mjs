import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDownloading } from "./run-downloading.mjs";

/** Runs a tool that logs its Cargo home, then stalls for its first `stalls` runs and exits with `code`. */
function tool(t, { stalls, code }) {
  const directory = mkdtempSync(join(tmpdir(), "run-downloading-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, "runs.log");
  const script = join(directory, "tool.mjs");
  writeFileSync(log, "");
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, (process.env.CARGO_HOME ?? "") + "\\n");
const runs = readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").length - 1;
if (runs <= ${stalls}) setInterval(() => {}, 1000);
else process.exitCode = ${code};
`,
  );
  const result = runDownloading(process.execPath, [script], { timeoutMs: 1500, attempts: 3 });
  return { result, homes: readFileSync(log, "utf8").split("\n").slice(0, -1) };
}

test("a stalled download starts again with an empty Cargo home", (t) => {
  const { result, homes } = tool(t, { stalls: 1, code: 0 });
  assert.equal(result.status, 0);
  assert.equal(homes.length, 2);
  assert.equal(homes[0], process.env.CARGO_HOME ?? "");
  assert.notEqual(homes[1], homes[0]);
});

test("a tool that reports a failure is not run again", (t) => {
  const { result, homes } = tool(t, { stalls: 0, code: 1 });
  assert.equal(result.status, 1);
  assert.equal(homes.length, 1);
});

test("a download that stalls every time fails", (t) => {
  const { result, homes } = tool(t, { stalls: 3, code: 0 });
  assert.notEqual(result.status, 0);
  assert.equal(result.error.code, "ETIMEDOUT");
  assert.equal(homes.length, 3);
});
