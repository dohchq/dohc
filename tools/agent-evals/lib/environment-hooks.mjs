// Runs the environment's own PreToolUse hooks on the shell commands of a replayed step. Nothing runs in a
// replay, so a hook that repairs or refuses a command would otherwise look as if it did nothing.

import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterCommand } from "./shell-folder.mjs";

const repository = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// System32/bash.exe opens WSL and ignores the sample's Windows home.
let shell;
function hookShell() {
  if (process.platform !== "win32") return "bash";
  if (!shell) {
    const git = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    shell = join(git, "..", "..", "..", "bin", "bash.exe");
  }
  return shell;
}

/** This repository's folders with no files in them, so a hook can tell which paths exist. */
export async function makeTree(tree) {
  const { stdout } = await promisify(execFile)(
    "git",
    ["-C", repository, "ls-tree", "-rd", "--name-only", "HEAD"],
    { maxBuffer: 64e6 },
  );
  const folders = stdout.split("\n").filter(Boolean);
  await mkdir(join(tree, ".git"), { recursive: true });
  // A folder is listed before the ones inside it, so only the deepest ones need making.
  const deepest = folders.filter((folder, index) => !folders[index + 1]?.startsWith(`${folder}/`));
  await Promise.all(deepest.map((folder) => mkdir(join(tree, folder), { recursive: true })));
}

/** `Bash(cd *)` applies when any part of the command starts that way, as in Claude Code. */
const applies = (condition, tool, command) => {
  const [, name, prefix] = /^(\w+)\((.*?)\s*\*?\)$/.exec(condition ?? "") ?? [];
  return (
    !name ||
    (name === tool &&
      command.split(/&&|\|\||[;|&\n(]/).some((part) => part.trim().startsWith(prefix)))
  );
};

const runHook = (command, input, home) =>
  new Promise((resolve, reject) => {
    const child = spawn(hookShell(), ["-c", command], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home, BASH_ENV: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let problem = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (problem += chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0)
        return reject(new Error(`the hook ${command} failed: ${problem.trim().slice(0, 300)}`));
      try {
        resolve(out.trim() ? JSON.parse(out).hookSpecificOutput : undefined);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });

async function throughHook(call, { environment, tree, folder }) {
  const { command } = call.input;
  const groups = environment.hooks.PreToolUse ?? [];
  const hooks = groups
    .filter(({ matcher }) => !matcher || new RegExp(`^(?:${matcher})$`).test(call.tool))
    .flatMap((group) => group.hooks);
  for (const hook of hooks.filter((item) => applies(item.if, call.tool, command))) {
    const answer = await runHook(
      hook.command,
      {
        hook_event_name: "PreToolUse",
        tool_name: call.tool,
        tool_input: call.input,
        cwd: join(tree, folder),
      },
      join(environment.root, "home"),
    );
    if (answer?.updatedInput) return { ...call, input: answer.updatedInput, asked: call.input };
    if (answer?.permissionDecision === "deny")
      return { ...call, refused: answer.permissionDecisionReason || "denied by hook" };
  }
  return call;
}

/** The step's calls as they would have run. A changed call keeps what the agent asked for in `asked`. */
export async function throughHooks(calls, { environment, tree, folder }) {
  const next = [];
  for (const call of calls) {
    const shell = call.tool === "Bash" && typeof call.input.command === "string";
    const ran = shell ? await throughHook(call, { environment, tree, folder }) : call;
    if (shell && !ran.refused) folder = afterCommand(ran.input.command, folder).folder;
    next.push(ran);
  }
  return next;
}
