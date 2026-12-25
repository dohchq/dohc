import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  gateInputMessage,
  isGateReader,
  scriptCommand,
  uncoveredGateInputs,
} from "./selection.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("canonical repository checks include every script contract except the Docker proofs", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const command = (name) => scriptCommand(scripts, name);
  const tree = command("test:repo:tree");
  for (const script of ["test:repo", "test:repo:tree"])
    assert.ok(
      command(script).startsWith("pnpm test:repo:source && "),
      `${script} runs the source checks first`,
    );
  for (const [path] of tree.matchAll(/[^\s]+\.test\.mjs/gu))
    assert.ok(command("test:repo").split(/\s+/u).includes(path), `test:repo omits ${path}`);
  const listed = new Set(
    [
      ...command("test:repo").matchAll(/[^\s]+\.test\.mjs/gu),
      ...command("test:repo:source").matchAll(/[^\s]+\.test\.mjs/gu),
    ].map(([path]) => path),
  );
  const optIn = new Set([
    "scripts/self-host/accounts.docker.test.mjs",
    "scripts/self-host/recovery.docker.test.mjs",
    "scripts/self-host/drill.docker.test.mjs",
    "scripts/self-host/snapshot.docker.test.mjs",
  ]);
  const tracked = execFileSync(
    "git",
    ["ls-files", "-z", "--", ":(glob)scripts/**/*.test.mjs", ":(glob)tools/**/*.test.mjs"],
    { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
  assert.ok(tracked.includes("scripts/self-host-compose.test.mjs"));
  assert.ok(tracked.includes("scripts/verification/selection.test.mjs"));
  for (const path of tracked) {
    assert.ok(
      listed.has(path) || optIn.has(path),
      `Missing canonical repository contract: ${path}`,
    );
  }
});

test("current workspace literal gate inputs are covered", () => {
  const paths = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const files = paths
    .filter(isGateReader)
    .map((path) => ({ path, source: readFileSync(resolve(root, path), "utf8") }));
  const workflow = readFileSync(join(root, ".github/workflows/pr-checks.yml"), "utf8");
  const findings = uncoveredGateInputs(files, paths, workflow);
  assert.deepEqual(findings, [], findings.map(gateInputMessage).join("\n"));
});
