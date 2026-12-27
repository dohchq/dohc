import { spawnSync } from "node:child_process";
import { repoRootFromScript } from "./resolve-desktop-release.mjs";

export function capture(command, args, { cwd = repoRootFromScript(), env = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.error ? null : result.status,
    stdout: result.stdout ?? "",
    stderr: result.error?.message ?? result.stderr ?? "",
  };
}

export function read(run, command, args) {
  const result = run(command, args);
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed:\n${result.stderr.trim()}`);
  return result.stdout;
}

// gh --paginate with --jq prints one JSON value per line across every page.
export const jsonLines = (text) =>
  text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

export function readMainCommit(run, repo) {
  return read(run, "gh", ["api", `repos/${repo}/git/ref/heads/main`, "--jq", ".object.sha"]).trim();
}

export function readTagCommit(run, repo, tag) {
  return read(run, "gh", ["api", `repos/${repo}/commits/refs/tags/${tag}`, "--jq", ".sha"]).trim();
}
