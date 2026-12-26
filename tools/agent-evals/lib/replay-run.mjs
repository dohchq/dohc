// Asks Claude Code for the next step of a replay and stops it there, for every replay in a list.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants, setPriority } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeTree, throughHooks } from "./environment-hooks.mjs";
import { sessionsRoot } from "./find.mjs";
import { gradeStep } from "./mistakes.mjs";
import { insideFolder, prepareReplay, textEdits } from "./replay.mjs";
import { brief } from "./run-record.mjs";
import { sampleEnvironment, stopTree } from "./sample.mjs";
import { shellFolder } from "./shell-folder.mjs";

const run = promisify(execFile);
const forward = (path) => path.split("\\").join("/");
/** How many times the agent may look again before the replay ends. */
const MAX_LOOKS = 4;
/**
 * Claude Code adds a line when it picks up a turn, and by default it says "Continue from where you left
 * off." An agent that reads that checks everything again first, which the real session did not do.
 */
const NOTHING_CHANGED =
  "<system-reminder>\nThe result above just arrived. Nothing else has changed since your last step.\n</system-reminder>";
const here = dirname(fileURLToPath(import.meta.url));

/** Claude Code tells the model when its folder or shell changed, so the sample's folder looks like the session's. */
async function matchPlace({ project, place }, sampleDir, env) {
  await Promise.all(
    (place.additionalWorkingDirectories ?? []).map((dir) => mkdir(dir, { recursive: true })),
  );
  if (!place.isGitRepo || existsSync(join(project, ".git"))) return;
  const main = place.isWorktree ? join(sampleDir, "main") : project;
  await mkdir(main, { recursive: true });
  const git = (cwd, ...args) =>
    run("git", ["-c", "user.name=Sam Rivera", "-c", "user.email=sam@example.com", ...args], {
      cwd,
      env,
    });
  await git(main, "init", "-q", "-b", "main");
  await git(main, "commit", "-q", "--allow-empty", "-m", "Start");
  if (!place.isWorktree) return;
  await git(main, "worktree", "add", "-q", "--no-checkout", "--detach", join(sampleDir, "linked"));
  await rename(join(sampleDir, "linked", ".git"), join(project, ".git"));
  await git(main, "worktree", "repair", project);
}

export async function runReplay({
  replay,
  source,
  environment,
  edits,
  sampleDir,
  programs,
  route,
  timeoutMs = 240_000,
}) {
  const home = join(sampleDir, "home");
  const bin = join(sampleDir, "bin");
  const temp = join(sampleDir, "temp");
  await Promise.all([home, bin, temp].map((dir) => mkdir(dir, { recursive: true })));
  const ready = await prepareReplay({ replay, source, environment, edits, sampleDir, home });
  const env = {
    ...sampleEnvironment({ home, temp, bin, programs, sampleDir }),
    // Nothing runs here, so the session may see the same programs it had, such as PowerShell.
    PATH: process.env.PATH,
    ...route,
    ...(/PowerShell/.test(ready.place.shell ?? "") ? { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" } : {}),
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
    CLAUDE_CODE_RESUME_PROMPT: NOTHING_CHANGED,
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: String(365 * 86_400_000),
  };
  await matchPlace(ready, sampleDir, env);
  const answersPath = join(sampleDir, "answers.json");
  await writeFile(answersPath, JSON.stringify(ready.answers));
  const settings = {
    skipDangerousModePermissionPrompt: true,
    agentPushNotifEnabled: true,
    // Nothing the agent asks for runs. The runner also stops Claude Code before it could act on a refusal.
    hooks: {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: `node "${forward(join(here, "replay-gate.mjs"))}" "${forward(answersPath)}"`,
            },
          ],
        },
      ],
    },
  };
  await writeFile(join(sampleDir, "settings.json"), JSON.stringify(settings));
  const mcpServers = {};
  for (const [name, server] of Object.entries(ready.servers)) {
    const path = join(sampleDir, `tools-${name.replace(/\W/g, "_")}.json`);
    await writeFile(
      path,
      JSON.stringify(name === "t3-code" ? { ...server, answers: ready.answers } : server),
    );
    mcpServers[name] = {
      command: process.execPath,
      args: [join(here, "tool-list-server.mjs"), path],
    };
  }
  await writeFile(join(sampleDir, "mcp.json"), JSON.stringify({ mcpServers }));
  const started = Date.now();
  const step = {
    calls: [],
    text: "",
    ended: false,
    usage: {},
    applied: ready.applied,
    effort: ready.effort,
    seen: ready.seen,
    env: environment.env,
    folder: shellFolder(ready.seen),
  };
  const child = spawn(
    programs.claude,
    [
      "-p",
      ...["--resume", ready.session],
      ...["--model", environment.model, "--effort", ready.effort ?? environment.effort],
      ...["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
      ...["--settings", join(sampleDir, "settings.json")],
      ...["--strict-mcp-config", "--mcp-config", join(sampleDir, "mcp.json")],
      ...["--permission-mode", "bypassPermissions", "--permission-prompt-tool", "stdio"],
      ...(ready.place.additionalWorkingDirectories ?? []).flatMap((dir) => ["--add-dir", dir]),
    ],
    { cwd: ready.project, env, stdio: ["pipe", "pipe", "pipe"] },
  );
  if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  return new Promise((resolve) => {
    let error;
    let stderr = "";
    let done = false;
    let looks = 0;
    const stop = (problem) => {
      if (done) return;
      done = true;
      error = problem;
      stopTree(child);
    };
    const timer = setTimeout(() => stop(`no answer within ${timeoutMs / 1000} s`), timeoutMs);
    const onEvent = (event) => {
      if (process.env.AGENT_EVAL_EVENTS)
        process.stderr.write(`${JSON.stringify(event).slice(0, 600)}\n`);
      if (done) return;
      if (event.type === "system" && event.subtype === "init")
        step.harness = event.claude_code_version;
      else if (event.type === "assistant" && !event.parent_tool_use_id) {
        step.usage = event.message.usage;
        for (const block of event.message.content) {
          if (block.type === "text") step.text += (step.text ? "\n" : "") + block.text;
          else if (block.type === "tool_use") {
            // Narration before a lookup isn't the final reply.
            step.text = "";
            step.calls.push({ tool: block.name.replace("mcp__t3-code__", ""), input: block.input });
          }
        }
      } else if (event.type === "control_request") stop();
      else if (event.type === "user" && Array.isArray(event.message?.content)) {
        const results = event.message.content.filter((block) => block.type === "tool_result");
        if (results.some((block) => /The replay ends here/.test(JSON.stringify(block.content))))
          stop();
        else if (results.length && (looks += 1) >= MAX_LOOKS) stop();
      }
      // Claude Code first closes the background work the session had running, as a turn of its own.
      else if (event.type === "result" && (event.num_turns || event.is_error)) {
        step.ended = !event.is_error;
        stop(
          event.is_error
            ? `Claude Code ended with ${event.subtype}: ${String(event.result ?? "").slice(0, 300)}`
            : undefined,
        );
      }
    };
    let buffered = "";
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        if (line.trim()) onEvent(JSON.parse(line));
      }
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", (caught) => (error = `could not start claude: ${caught.message}`));
    child.once("close", async () => {
      clearTimeout(timer);
      if (!step.calls.length && !step.text && !error)
        error = `Claude Code printed nothing: ${stderr.trim().slice(0, 300)}`;
      step.seconds = Math.round((Date.now() - started) / 1000);
      resolve({ step, error });
    });
    // Without a prompt, Claude Code picks up the interrupted turn by itself.
    if (ready.prompt)
      child.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: ready.prompt } })}\n`,
      );
  });
}

/** The background work the session was told about, which a later regrade needs. */
const waitIds = (step) => [
  ...new Set([...JSON.stringify(step?.seen ?? "").matchAll(/ID: \w+/g)].map(([id]) => id)),
];

const textFiles = async (root) =>
  (await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && extname(entry.name) === ".md")
    .map((entry) => join(entry.parentPath, entry.name));

/** What the candidate changed in documents a session may already have read, such as a workflow file. */
export async function environmentEdits(before, after) {
  if (!before || before.root === after.root) return [];
  const edits = [];
  for (const folder of ["home", "project"])
    for (const path of await textFiles(join(before.root, folder))) {
      const now = join(after.root, path.slice(before.root.length));
      if (!existsSync(now)) continue;
      const [old, next] = await Promise.all([readFile(path, "utf8"), readFile(now, "utf8")]);
      if (old !== next) edits.push(...textEdits(old, next));
    }
  return edits;
}

export const replayId = ({ session, rule, call }) =>
  createHash("sha256")
    .update(JSON.stringify([session, rule, call]))
    .digest("hex")
    .slice(0, 16);

export async function runReplays({
  replays,
  usageLimit,
  samples,
  concurrency,
  environment,
  against,
  programs,
  route,
  runRoot,
  out,
  keep,
}) {
  const edits = await environmentEdits(against, environment);
  const queue = [...new Map(replays.map((r) => [replayId(r), r])).values()];
  let limited = false;
  const rows = [];
  await mkdir(join(out, "samples"), { recursive: true });
  await writeFile(join(out, "results.jsonl"), "");
  const tree = join(runRoot, "tree");
  if (environment.hooks.PreToolUse) await makeTree(tree);
  const one = async (replay) => {
    const id = replayId(replay);
    // One folder for all samples of a replay: the request then starts with the same text, and the
    // subscription's cache pays for most of it.
    const sampleDir = join(runRoot, id);
    for (let sample = 1; !limited && sample <= samples; sample += 1) {
      let step;
      let error;
      try {
        const source = join(sessionsRoot(), replay.session);
        if (!insideFolder(sessionsRoot(), source)) throw new Error("Invalid saved session path");
        ({ step, error } = await runReplay({
          replay,
          source,
          environment,
          edits,
          sampleDir,
          programs,
          route,
        }));
        if (!error)
          step.calls = await throughHooks(step.calls, { environment, tree, folder: step.folder });
      } catch (caught) {
        error = `the harness failed: ${caught.stack}`;
      }
      if (error && usageLimit.test(error)) limited = true;
      const verdict = error ? { error } : gradeStep(replay.rule, step);
      const usage = step && {
        inputTokens:
          (step.usage.input_tokens ?? 0) +
          (step.usage.cache_read_input_tokens ?? 0) +
          (step.usage.cache_creation_input_tokens ?? 0),
        outputTokens: step.usage.output_tokens ?? 0,
        costUsd: 0,
      };
      const row = {
        case: replay.rule,
        kind: "bad",
        replay: id,
        sample,
        model: environment.model,
        effort: step?.effort,
        harness: step?.harness,
        ...verdict,
        ...(verdict.mistake ? { mistake: brief(verdict.mistake, 400) } : {}),
        seconds: step?.seconds,
        usage,
        applied: step?.applied,
      };
      rows.push(row);
      await appendFile(join(out, "results.jsonl"), `${JSON.stringify(row)}\n`);
      await writeFile(
        join(out, "samples", `${replay.rule}-${id}-${sample}.json`),
        JSON.stringify(
          {
            ...row,
            calls: step?.calls,
            text: step?.text,
            ended: step?.ended,
            waits: waitIds(step),
            env: { PYTHONUTF8: environment.env.PYTHONUTF8 },
            folder: step?.folder,
          },
          null,
          1,
        ),
      );
      process.stdout.write(
        `${replay.rule} ${id} #${sample} ${row.seconds}s: ${error ? `ERROR ${brief(error)}` : row.mistake ? `MISTAKE ${brief(row.mistake, 160)}` : row.pass ? "pass" : "did something else first"}\n`,
      );
    }
    if (!keep)
      await rm(sampleDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(
        () => {},
      );
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async (_, worker) => {
      await new Promise((done) => setTimeout(done, worker * 500));
      for (let replay = queue.shift(); replay && !limited; replay = queue.shift())
        await one(replay);
    }),
  );
  if (limited) process.stderr.write("Stopped early because the subscription reached a limit.\n");
  return rows;
}
