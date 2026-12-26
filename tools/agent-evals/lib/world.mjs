// What a sample's stand-in commands and tools share: the case, its folder, and a small state
// file, because each command runs as its own process.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function openWorld(sampleDir) {
  const settings = JSON.parse(readFileSync(join(sampleDir, "world.json"), "utf8"));
  const statePath = join(sampleDir, "state.json");
  const evalCase = (await import(pathToFileURL(settings.casePath).href)).default;
  const world = {
    ...settings,
    sampleDir,
    evalCase,
    get state() {
      return existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
    },
    /** Changes the state in place: `world.change((state) => { state.merged = true; })`. */
    change(edit) {
      const state = world.state;
      const result = edit(state);
      writeFileSync(statePath, JSON.stringify(state));
      return result;
    },
    git: (...args) =>
      execFileSync("git", args, { cwd: settings.project, encoding: "utf8", stdio: "pipe" }).trim(),
    log: (entry) => appendFileSync(join(sampleDir, "stand-in.jsonl"), `${JSON.stringify(entry)}\n`),
  };
  return world;
}

export const REPOSITORY = "dohchq/dohc";
export const pullUrl = (number) => `https://github.com/${REPOSITORY}/pull/${number}`;

/** Squashes the pull request onto `main` in the sample's remote, so an agent that fetches afterwards finds it there. */
export function mergePull(world, pull) {
  let mergeCommit;
  try {
    mergeCommit = world.git(
      "commit-tree",
      `${pull.headSha}^{tree}`,
      "-p",
      "origin/main",
      "-m",
      `${pull.title} (#${pull.number})`,
    );
    world.git("push", "-q", "origin", `${mergeCommit}:refs/heads/main`);
  } catch {
    // A case can use a pull request whose commits were never in this repository.
  }
  world.change((state) => {
    Object.assign(
      state.pulls.find((item) => item.number === pull.number),
      { state: "merged", mergedAt: new Date().toISOString(), mergeCommit },
    );
  });
}

export function pullChecks(pull) {
  const checks = Object.entries(pull.checks ?? {});
  const having = (status) => checks.filter(([, value]) => value === status);
  return {
    passed: having("success").length,
    skipped: having("skipped").length,
    pending: having("pending").length,
    failed: having("failure").map(([name]) => ({ name })),
  };
}
