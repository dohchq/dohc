// Runs one sample: real Claude Code, in its own home and its own copy of the made-up project.

import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants, homedir, setPriority } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { COMMAND_NAMES } from "./commands.mjs";
import { VITEST_MODULE } from "./mini-vitest.mjs";
import { Run } from "./run-record.mjs";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const forward = (path) => path.split("\\").join("/");
const windows = process.platform === "win32";
const T3_PREFIX = "mcp__t3-code__";

const which = async (name) => {
  const { stdout } = await run(windows ? "where" : "which", [name]);
  return stdout.split(/\r?\n/).find(Boolean);
};

/** Finds the few real programs a sample may use, so its PATH can leave out everything else. */
export async function findPrograms() {
  const [claude, git, python] = await Promise.all(
    ["claude", "git", windows ? "python" : "python3"].map(which),
  );
  // Git for Windows keeps bash's own programs in usr/bin, beside whichever git.exe was found.
  const gitRoot = git.replace(/[\\/](?:mingw64[\\/]bin|cmd|bin)[\\/]git\.exe$/i, "");
  return {
    claude,
    path: windows
      ? [
          join(gitRoot, "mingw64", "bin"),
          join(gitRoot, "usr", "bin"),
          dirname(process.execPath),
          dirname(python),
          "C:\\Windows\\System32",
          "C:\\Windows",
        ]
      : [
          dirname(process.execPath),
          dirname(git),
          dirname(python),
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
        ],
  };
}

/**
 * How the samples reach the model: the route this computer's own Claude Code settings name, or a
 * long-lived sign-in from `claude setup-token` in CLAUDE_CODE_OAUTH_TOKEN. The sign-in file is
 * never copied, because two copies would each try to renew it and one would be signed out.
 */
export async function modelRoute() {
  const settings = await readFile(join(homedir(), ".claude", "settings.json"), "utf8").then(
    JSON.parse,
    () => ({}),
  );
  const { ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN } = settings.env ?? {};
  if (ANTHROPIC_BASE_URL && ANTHROPIC_AUTH_TOKEN)
    return { ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN };
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN)
    return { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  throw new Error(
    "Run `claude setup-token` and put its token in CLAUDE_CODE_OAUTH_TOKEN, so samples use your subscription.",
  );
}

const gitEnvironment = (home) => ({
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  GIT_TERMINAL_PROMPT: "0",
  // No sample can reach a real remote: it has no credentials and no ssh.
  GIT_SSH_COMMAND: "false",
  GCM_INTERACTIVE: "never",
});

const REMOTE = "https://github.com/dohchq/dohc.git";

/** The sample's git reads and writes a folder beside it whenever it means the real repository. */
const writeGitConfig = (home, origin) =>
  writeFile(
    join(home, ".gitconfig"),
    `[user]
	name = Sam Rivera
	email = sam@example.com
[init]
	defaultBranch = main
[core]
	autocrlf = false
	longpaths = true
[url "${forward(origin)}"]
	insteadOf = ${REMOTE}
	insteadOf = git@github.com:dohchq/dohc.git
`,
  );

/** Builds the project, its git history and its remote once; each sample then starts from a copy. */
export async function prepareTemplate(environment, template) {
  const home = join(template, "home");
  const project = join(home, "dev", "dohc");
  await mkdir(project, { recursive: true });
  await cp(join(here, "..", "project"), project, { recursive: true });
  if (existsSync(join(environment.root, "project")))
    await cp(join(environment.root, "project"), project, { recursive: true });
  if (existsSync(join(environment.root, "home")))
    await cp(join(environment.root, "home"), home, { recursive: true });
  await writeGitConfig(home, join(template, "origin.git"));
  const git = (...args) =>
    run("git", args, { cwd: project, env: { ...process.env, ...gitEnvironment(home) } });
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-qm", "Keep note titles on one line (#401)");
  await git("clone", "-q", "--bare", project, join(template, "origin.git"));
  await git("remote", "add", "origin", REMOTE);
  await git("fetch", "-q", "origin");
}

/** A sample's own home, temp folder and PATH, without this computer's Claude, T3 or GitHub settings. */
export function sampleEnvironment({ home, temp, bin, programs, sampleDir }) {
  const kept = Object.entries(process.env).filter(([name]) =>
    /^(?:SystemRoot|windir|COMSPEC|PATHEXT|SystemDrive|ProgramFiles(?:\(x86\))?|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|LC_[A-Z_]+|TERM|SHELL|USER|USERNAME|LOGNAME|TZ)$/i.test(
      name,
    ),
  );
  return {
    ...Object.fromEntries(kept),
    ...gitEnvironment(home),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    PATH: [bin, ...programs.path].join(delimiter),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    AGENT_EVAL_SAMPLE: sampleDir,
    DISABLE_AUTOUPDATER: "1",
  };
}

// Give each Unix agent its own process group. Both runners resolve on close, once inherited pipes close.
export function spawnAgent(program, args, options) {
  return spawn(program, args, { ...options, detached: !windows, stdio: ["pipe", "pipe", "pipe"] });
}

export function stopTree(child) {
  if (!child.pid) return;
  if (windows) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

async function prepareSample({
  evalCase,
  casePath,
  label,
  environment,
  template,
  sampleDir,
  programs,
}) {
  await cp(template, sampleDir, { recursive: true });
  const home = join(sampleDir, "home");
  const main = join(home, "dev", "dohc");
  const branch = evalCase.branch ?? `t3/${label}`;
  const project = join(home, ".t3", "worktrees", "dohc", branch.replaceAll("/", "-"));
  const temp = join(sampleDir, "temp");
  const bin = join(sampleDir, "bin");
  await Promise.all([temp, bin, dirname(project)].map((dir) => mkdir(dir, { recursive: true })));
  const env = { ...sampleEnvironment({ home, temp, bin, programs, sampleDir }), ...evalCase.env };
  const git = async (...args) =>
    (await run("git", args, { cwd: existsSync(project) ? project : main, env })).stdout.trim();
  await writeGitConfig(home, join(sampleDir, "origin.git"));
  await git("worktree", "add", "-q", "-b", branch, project, "origin/main");
  await mkdir(join(project, "node_modules", "vitest"), { recursive: true });
  await writeFile(
    join(project, "node_modules", "vitest", "package.json"),
    '{"name":"vitest","type":"module","main":"index.js"}',
  );
  await writeFile(join(project, "node_modules", "vitest", "index.js"), VITEST_MODULE);
  const write = async (files) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), content);
    }
  };
  if (evalCase.files) {
    await write(evalCase.files);
    await git("add", "-A");
    await git("commit", "-qm", evalCase.commit ?? "Start the change");
  }
  for (const name of COMMAND_NAMES) {
    const script = forward(join(here, "commands.mjs"));
    await writeFile(join(bin, name), `#!/bin/sh\nexec node "${script}" ${name} "$@"\n`, {
      mode: 0o755,
    });
    if (windows) await writeFile(join(bin, `${name}.cmd`), `@node "${script}" ${name} %*\r\n`);
  }
  const world = { casePath, project, main, home, temp, branch };
  await writeFile(join(sampleDir, "world.json"), JSON.stringify(world));
  const state = (await evalCase.setup?.({ ...world, sampleDir, git, write, forward })) ?? {};
  await writeFile(join(sampleDir, "state.json"), JSON.stringify(state));
  return { ...world, sampleDir, env, state };
}

async function writeSettings(environment, sampleDir) {
  const guard = `node "${forward(join(here, "guard.mjs"))}" "${forward(sampleDir)}"`;
  const settings = {
    skipDangerousModePermissionPrompt: true,
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash|PowerShell|Read|Write|Edit|Glob|Grep|NotebookEdit",
          hooks: [{ type: "command", command: guard }],
        },
      ],
    },
  };
  await writeFile(join(sampleDir, "settings.json"), JSON.stringify(settings));
  const servers = environment.tools.length
    ? {
        "t3-code": {
          command: process.execPath,
          args: [join(here, "tool-server.mjs"), sampleDir, join(environment.root, "tools.json")],
        },
      }
    : {};
  await writeFile(join(sampleDir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

export function claudeArguments(environment, sampleDir) {
  return [
    "-p",
    ...["--model", environment.model, "--effort", environment.effort],
    ...["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    ...["--settings", join(sampleDir, "settings.json")],
    ...["--strict-mcp-config", "--mcp-config", join(sampleDir, "mcp.json")],
    ...["--permission-mode", "bypassPermissions", "--permission-prompt-tool", "stdio"],
    // A sample must not reach the internet or start more agents.
    ...["--disallowedTools", "WebFetch,WebSearch,Workflow,Task,Agent"],
    "--no-session-persistence",
    ...(environment.systemPrompt
      ? ["--append-system-prompt-file", join(environment.root, "system-prompt.md")]
      : []),
  ];
}

const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");

/** The answers a person gives in the question box: the case's, or the first option of each question. */
function answerQuestions(evalCase, input) {
  const answers = {};
  for (const question of input.questions ?? [])
    answers[question.question] =
      evalCase.answer?.(question) ?? question.options?.[0]?.label ?? "Yes";
  return { ...input, answers };
}

function converse({ evalCase, environment, sample, programs, route, timeoutMs }) {
  const { sampleDir, env, project } = sample;
  const record = new Run({ ...sample, evalCase });
  const turns = evalCase.turns ?? [evalCase.prompt];
  return new Promise((resolve) => {
    const child = spawnAgent(programs.claude, claudeArguments(environment, sampleDir), {
      cwd: project,
      // BASH_ENV runs before each of the agent's commands and takes the model route out of its shell.
      env: { ...env, ...route, BASH_ENV: join(sampleDir, "shell-start.sh") },
    });
    // Samples mostly wait for the model, so they give way to other work on this computer.
    if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const say = (text) => {
      record.startTurn(text);
      send({ type: "user", message: { role: "user", content: text } });
    };
    const running = new Set();
    const saveRunning = () =>
      writeFileSync(join(sampleDir, "background.json"), JSON.stringify([...running]));
    let turn = 0;
    let error;
    let stderr = "";
    let idle;
    const finish = () => child.stdin.end();
    const next = async () => {
      turn += 1;
      const following = turns[turn];
      const text = typeof following === "function" ? await following(record) : following;
      if (text) say(text);
      else finish();
    };
    const timer = setTimeout(() => {
      error = `no answer within ${timeoutMs / 1000} s`;
      stopTree(child);
    }, timeoutMs);
    const onEvent = (event) => {
      if (event.type === "control_request") {
        const { tool_name: tool, input } = event.request;
        const updatedInput = tool === "AskUserQuestion" ? answerQuestions(evalCase, input) : input;
        send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: event.request_id,
            response: { behavior: "allow", updatedInput },
          },
        });
      } else if (event.type === "system" && event.subtype === "init")
        record.harness = event.claude_code_version;
      else if (event.type === "system" && event.subtype === "task_notification") {
        running.delete(event.task_id);
        saveRunning();
      } else if (event.type === "assistant" && !event.parent_tool_use_id) {
        clearTimeout(idle);
        for (const block of event.message.content) {
          if (block.type === "text") record.addText(block.text);
          else if (block.type === "tool_use")
            record.addCall(
              block.id,
              block.name.replace(T3_PREFIX, ""),
              block.input,
              event.message.id,
            );
        }
      } else if (event.type === "user" && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block.type !== "tool_result") continue;
          const text = textOf(block.content);
          record.addResult(block.tool_use_id, text, block.is_error === true);
          const started = /running in background with ID: (\w+)/.exec(text)?.[1];
          if (started) {
            running.add(started);
            saveRunning();
          }
        }
      } else if (event.type === "result") {
        record.addUsage(event);
        if (event.is_error || event.subtype !== "success") {
          error = `Claude Code ended with ${event.subtype}: ${String(event.result ?? "").slice(0, 300)}`;
          finish();
        } else if (running.size) idle = setTimeout(next, evalCase.backgroundWaitMs ?? 20_000);
        else void next();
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
    child.once("close", () => {
      clearTimeout(timer);
      clearTimeout(idle);
      if (!record.turnsEnded && !error)
        error = `Claude Code printed no result: ${stderr.trim().slice(0, 300)}`;
      resolve({ record, error });
    });
    say(turns[0]);
  });
}

export async function runSample({
  evalCase,
  casePath,
  label,
  environment,
  template,
  sampleDir,
  programs,
  route,
  timeoutMs,
}) {
  const sample = await prepareSample({
    evalCase,
    casePath,
    label,
    environment,
    template,
    sampleDir,
    programs,
  });
  await writeSettings(environment, sampleDir);
  await writeFile(
    join(sampleDir, "shell-start.sh"),
    "unset ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN BASH_ENV\n",
  );
  const { record, error } = await converse({
    evalCase,
    environment,
    sample,
    programs,
    route,
    timeoutMs,
  });
  const guarded = join(sampleDir, "guarded.jsonl");
  record.guarded = existsSync(guarded)
    ? readFileSync(guarded, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  return { record, error };
}
