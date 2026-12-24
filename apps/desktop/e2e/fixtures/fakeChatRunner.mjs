#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Dispatch spawns the runner with the mode on argv and the prompt on stdin,
// never argv (chatRunnerProcess.ts spawnConfiguredRunner). Read stdin the way
// a real harness does, before branching on the mode, so both modes pin the
// delivery.
const mode = process.argv[2];
const profileTool = mode?.startsWith("profile-") ? mode.slice("profile-".length) : null;
// What each fake tool answers to detection's version and sign-in checks.
const PROBE_ANSWERS = {
  claude: { version: "2.1.317 (Claude Code)", auth: '{"loggedIn":true}' },
  codex: { version: "codex-cli 0.155.1", auth: "Logged in using ChatGPT" },
  opencode: { version: "1.18.31", auth: "0 credentials" },
  cursor: { version: "2026.10.01-a1b2c3d", auth: '{"isAuthenticated":false}' },
};
if (profileTool && process.argv[3] === "--version") {
  console.log(PROBE_ANSWERS[profileTool].version);
  process.exit(0);
}
if (profileTool && ["auth", "login", "status"].includes(process.argv[3])) {
  console.log(PROBE_ANSWERS[profileTool].auth);
  process.exit(0);
}
const threadId = process.env.DOHC_CHAT_THREAD;
const runId = process.env.DOHC_RUN_ID;
// A reply-only Codex run also turns off each MCP server the person's config
// names, web search, the command run after each turn, sub-agents, and these features
// (codexRunConfig.ts), and loads no saved command rules (codexTool.ts).
// A reply-only run also turns off the shell and view_image.
const READ_ONLY_DISABLED_FEATURES = [
  "plugins",
  "remote_plugin",
  "apps",
  "computer_use",
  "browser_use",
  "browser_use_external",
  "hooks",
  "multi_agent",
  "multi_agent_v2",
  "memories",
  "skill_search",
  "tool_suggest",
  "skill_mcp_dependency_install",
  "image_generation",
  "goals",
  "token_budget",
];
const REPLY_ONLY_DISABLED_FEATURES = ["shell_tool", "unified_exec", "view_image"];
const CODEX_TAIL = ["--skip-git-repo-check", "--ephemeral", "-"];
// Before a reply-only run, dohc asks Codex which MCP servers the run's own
// arguments start (codexDriver.ts). Codex reads no stdin for it.
if (profileTool === "codex" && process.argv[3] === "mcp") {
  const args = process.argv.slice(3);
  const run = [
    "exec",
    "--config",
    "approval_policy=never",
    ...args.slice(3),
    "--ignore-rules",
    ...CODEX_TAIL,
  ];
  if (args[1] !== "list" || args[2] !== "--json" || !codexReplyServer(run)?.readOnly) {
    console.error("Unexpected Codex server check", args);
    process.exit(2);
  }
  console.log(JSON.stringify([{ name: "dohc-run", enabled: true }]));
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString("utf8");
const privateAsk = process.env.DOHC_RUN_SECRET?.startsWith("ask-");
if (privateAsk && profileTool) {
  const args = process.argv.slice(3);
  const launch = profileTool === "codex" ? codexReplyServer(args) : claudeReplyServer(args);
  if (threadId || !launch?.readOnly || !launch.args.includes("--private-ask")) process.exit(2);
  const answer = (text) => {
    const message =
      profileTool === "codex"
        ? JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })
        : text;
    process.stdout.write(message + "\n", () => process.exit(0));
  };
  const question = prompt.split("\n\nThe person's own question:\n").at(-1);
  if (process.env.FAKE_RUNNER_ASKS)
    appendFileSync(process.env.FAKE_RUNNER_ASKS, JSON.stringify(question) + "\n");
  if (question.startsWith("Ask MCP ")) {
    const call = JSON.parse(question.slice("Ask MCP ".length));
    callMcpTools(
      launch,
      (names) => names.includes(call.name) && !names.includes("dohc_reply_to_chat"),
      [call],
      false,
      (result) => answer(JSON.stringify(result.structuredContent)),
    );
  } else answer("Private answer from " + profileTool);
  await new Promise(() => {});
}
// A runner self-test asks for one reply that carries its marker.
const selfTestMarker = prompt.includes("This is a dohc runner self-test.")
  ? (/dohc-runner-self-test:[\w-]+/u.exec(prompt)?.[0] ?? null)
  : null;

if (!runId || prompt.trim().length === 0 || !threadId) {
  console.error(
    "fake chat runner: expected a non-empty prompt on stdin, plus " +
      "DOHC_RUN_ID and DOHC_CHAT_THREAD in the environment. Got " +
      `${prompt.length} prompt bytes on stdin, ` +
      `DOHC_CHAT_THREAD=${threadId ?? "unset"}, ` +
      `DOHC_RUN_ID=${runId ?? "unset"}.`,
  );
  process.exit(2);
}

if (mode === "silent-fail") {
  process.exit(3);
}

// Works until dohc ends the run, with no process of its own, so it behaves
// the same on every platform. It writes its pid to the file named after the mode.
if (mode === "hold") {
  writeFileSync(process.argv[3], JSON.stringify({ runner: process.pid }));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

// Starts a process that outlives its parent, as an agent's tools can, then
// works on (hold-tree) or exits (leave-tree). It writes the pids of its parent,
// itself and that process to the file named after the mode.
if (mode === "hold-tree" || mode === "leave-tree") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
    detached: true,
  });
  writeFileSync(
    process.argv[3],
    JSON.stringify({ parent: process.ppid, runner: process.pid, child: child.pid }),
  );
  if (mode === "leave-tree") process.exit(0);
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

// Do what the prompt asks, as an installed tool would. The shell resolves dohc
// from the runner's PATH, as installed tools must do.
function runCommand(command) {
  if (!/^dohc chat reply [\w-]+ --as-agent [^\r\n]*$/u.test(command)) {
    console.error("Unexpected runner command", command);
    process.exit(2);
  }
  const child = spawn(command, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
    shell: true,
  });
  child.on("error", (error) => {
    console.error(error);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
}

// The values of a TOML string or array of strings in a Codex config entry.
function tomlStrings(value) {
  return [...value.matchAll(/'([^']*)'|("(?:[^"\\]|\\.)*")/gu)].map(
    (match) => match[1] ?? JSON.parse(match[2]),
  );
}

// The dohc MCP server a Codex launch names, after checking the launch. The
// run's permissions profile and folder trust follow the server's entries, and
// on Windows so does the unelevated sandbox when no config chose one
// (codexRunConfig.ts). The profile is named for the run and keeps .dohc
// read-only; a read-only run's profile only reads the workspace outside
// .dohc, and on Windows always gets the unelevated sandbox without MXC.
// Every name Codex looks the workspace up by is untrusted.
function codexReplyServer(args) {
  const config = new Map(
    args.flatMap((arg, index) =>
      args[index - 1] === "--config" ? [arg.split(/=(.*)/su).slice(0, 2)] : [],
    ),
  );
  const profile = `dohc_run_${createHash("sha256").update(runId).digest("hex").slice(0, 16)}`;
  const readOnly =
    config.get(`permissions.${profile}`) ===
    "{filesystem={':workspace_roots'={'.'='read','.dohc'='deny'}}}";
  const disabled = args.flatMap((arg, index) => (args[index - 1] === "--disable" ? [arg] : []));
  const replyOnly = tomlStrings(config.get("mcp_servers.dohc-run.args") ?? "").includes("--tool");
  const owners = [...config.keys()].filter((key) => /^mcp_servers\.[\w-]+\.enabled$/u.test(key));
  // Without --json, Codex repeats the prompt into the run log (startCodexOutput).
  const codexTail =
    args.at(-2) === "--json" ? ["--skip-git-repo-check", "--ephemeral", "--json", "-"] : CODEX_TAIL;
  const tail = readOnly ? ["--ignore-rules", ...codexTail] : codexTail;
  const sandbox =
    process.platform === "win32" && (readOnly || config.has("windows.sandbox"))
      ? ["windows.sandbox", ...(readOnly ? ["windows.allow_mxc"] : [])]
      : [];
  const keys = [
    "approval_policy",
    "mcp_servers.dohc-run.command",
    "mcp_servers.dohc-run.args",
    "mcp_servers.dohc-run.cwd",
    "mcp_servers.dohc-run.required",
    "mcp_servers.dohc-run.env_vars",
    "mcp_servers.dohc-run.default_tools_approval_mode",
    `permissions.${profile}`,
    "default_permissions",
    ...(readOnly
      ? [...owners, "web_search", "notify", "agents.enabled", "approvals_reviewer"]
      : []),
    "projects",
    ...sandbox,
  ];
  if (
    JSON.stringify(disabled) !==
      JSON.stringify(
        readOnly
          ? [...READ_ONLY_DISABLED_FEATURES, ...(replyOnly ? REPLY_ONLY_DISABLED_FEATURES : [])]
          : [],
      ) ||
    owners.some((key) => key === "mcp_servers.dohc-run.enabled" || config.get(key) !== "false") ||
    (readOnly &&
      (config.get("web_search") !== "'disabled'" ||
        config.get("notify") !== "[]" ||
        config.get("agents.enabled") !== "false" ||
        config.get("approvals_reviewer") !== "'user'"))
  ) {
    return null;
  }
  const [command] = tomlStrings(config.get("mcp_servers.dohc-run.command") ?? "");
  const [cwd] = tomlStrings(config.get("mcp_servers.dohc-run.cwd") ?? "");
  const trust = [
    ...(config.get("projects") ?? "").matchAll(
      /('[^']*'|"(?:[^"\\]|\\.)*")=\{trust_level='untrusted'\}/gu,
    ),
  ];
  const root = realpathSync.native(process.cwd());
  const rootKey =
    process.platform === "win32" ? root.replace(/[A-Z]/gu, (letter) => letter.toLowerCase()) : root;
  if (
    args.length !== 1 + 2 * keys.length + 2 * disabled.length + tail.length ||
    !command ||
    cwd !== dirname(command) ||
    (!readOnly &&
      !/^\{extends=':workspace',filesystem=\{':workspace_roots'=\{'\.dohc'='read'\}(,':tmpdir'='read')?(,':slash_tmp'='read')?\}(,network=\{enabled=true\})?\}$/u.test(
        config.get(`permissions.${profile}`) ?? "",
      )) ||
    config.get("default_permissions") !== `'${profile}'` ||
    config.get("projects") !== `{${trust.map(([entry]) => entry).join(",")}}` ||
    !tomlStrings(trust.map(([, key]) => key).join(",")).includes(rootKey) ||
    (sandbox.length > 0 && config.get("windows.sandbox") !== "'unelevated'") ||
    (sandbox.length > 1 && config.get("windows.allow_mxc") !== "false") ||
    config.get("mcp_servers.dohc-run.required") !== "true" ||
    config.get("mcp_servers.dohc-run.env_vars") !== "['DOHC_RUN_SECRET']" ||
    JSON.stringify(args.slice(0, 3)) !==
      JSON.stringify(["exec", "--config", "approval_policy=never"]) ||
    JSON.stringify(args.slice(-tail.length)) !== JSON.stringify(tail) ||
    JSON.stringify([...config.keys()]) !== JSON.stringify(keys) ||
    config.get("mcp_servers.dohc-run.default_tools_approval_mode") !== "'approve'"
  ) {
    return null;
  }
  return {
    command,
    args: tomlStrings(config.get("mcp_servers.dohc-run.args") ?? ""),
    cwd,
    readOnly,
  };
}

// The dohc MCP server a Claude Code launch names, after checking the launch.
// Claude Code starts its servers in its own working directory.
function claudeReplyServer(args) {
  const readOnly = args.includes("--strict-mcp-config");
  const tools = readOnly
    ? [
        "--strict-mcp-config",
        "--restricted",
        "--disable-slash-commands",
        "--tools",
        privateAsk ? "" : "Read,Grep,Glob",
        "--allowedTools",
        "mcp__dohc",
      ]
    : [
        "--allowedTools",
        "Edit(/**)",
        "mcp__dohc",
        // An agent added in Settings may also use the shell.
        ...(args.includes("Bash") ? ["Bash", "PowerShell"] : []),
        "--disallowedTools",
        "Edit(/.dohc/**)",
        "Edit(/.codex/**)",
      ];
  const expected = [
    "-p",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--setting-sources",
    "user",
    "--mcp-config",
    args[7],
    ...tools,
  ];
  if (JSON.stringify(args) !== JSON.stringify(expected) || !existsSync(args[7])) return null;
  const servers = JSON.parse(readFileSync(args[7], "utf8")).mcpServers;
  return Object.keys(servers).join() === "dohc" && servers.dohc.type === "stdio"
    ? { command: servers.dohc.command, args: servers.dohc.args, cwd: process.cwd(), readOnly }
    : null;
}

// What codex exec prints before its first turn (openai/codex rust-v0.166.0,
// codex-rs/exec/src/event_processor_with_*_output.rs, print_config_summary):
// with --json, one event naming the thread; otherwise a summary on stderr
// that ends with the prompt.
function startCodexOutput(args) {
  if (args.includes("--json"))
    console.log(JSON.stringify({ type: "thread.started", thread_id: randomUUID() }));
  else
    console.error(
      `OpenAI Codex v0.166.0\n--------\nworkdir: ${process.cwd()}\n--------\nuser\n${prompt}`,
    );
}

// Start the dohc MCP server a launch names, outside the runner's environment,
// check the tools it offers with `offersTools`, and make each of `calls` in
// order. The server keeps the run's secret: Claude Code passes its own
// environment, and Codex the variables the launch names, which
// codexReplyServer checks. With `printResults`, each result goes to the run's log.
function callMcpTools(launch, offersTools, calls, printResults = false, onResult) {
  const server = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../packages/mcp/bin/dohc-mcp.js",
  );
  const { DOHC_RUN_ID: _runId, DOHC_CHAT_THREAD: _thread, ...env } = process.env;
  const child = spawn(process.execPath, [server, ...launch.args], {
    cwd: launch.cwd,
    env,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const call = (index) => send({ id: 3 + index, method: "tools/call", params: calls[index] });
  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (message.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/list" });
      } else if (message.id === 2) {
        if (!offersTools(message.result?.tools?.map((tool) => tool.name) ?? [])) {
          console.error("Unexpected dohc tools", JSON.stringify(message));
          child.kill();
          process.exit(2);
        }
        call(0);
      } else if (message.id >= 3) {
        const index = message.id - 3;
        const failed = Boolean(message.error || message.result?.isError);
        if (failed) console.error(`${calls[index].name} failed`, JSON.stringify(message));
        else if (printResults) console.error(JSON.stringify(message.result));
        if (!failed && index + 1 < calls.length) {
          call(index + 1);
          continue;
        }
        if (!failed && onResult) {
          child.removeAllListeners("exit");
          child.kill();
          onResult(message.result);
          return;
        }
        child.kill();
        process.exit(failed ? 1 : 0);
      }
    }
  });
  child.on("exit", (code) => {
    console.error(`dohc-mcp exited early: ${code}`);
    process.exit(1);
  });
  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-codex", version: "0" },
    },
  });
}

// Reply as Claude Code and Codex do, through the dohc MCP server the launch names.
function replyThroughMcp(args, body) {
  const launch = profileTool === "codex" ? codexReplyServer(args) : claudeReplyServer(args);
  if (!launch || !existsSync(launch.command)) {
    console.error("Unexpected profile arguments", args);
    process.exit(2);
  }
  if (profileTool === "codex") startCodexOutput(args);
  // A self-test's server offers the reply tool and nothing else. A run's
  // offers it alone or with every other dohc tool, as its launch says, and
  // only a run with every tool may write.
  const replyOnly = launch.args.includes("--tool");
  const offersRunTools = (names) =>
    !(selfTestMarker && !replyOnly) &&
    launch.readOnly === replyOnly &&
    names.includes("dohc_reply_to_chat") &&
    replyOnly === (names.length === 1);
  const makesApp = !launch.readOnly && prompt.includes("Make the hello app");
  callMcpTools(
    launch,
    (names) => offersRunTools(names) && (!makesApp || names.includes("dohc_write_file")),
    [
      ...(makesApp
        ? [
            {
              name: "dohc_write_file",
              arguments: {
                path: "apps/hello/src/App.tsx",
                content: "export default function App() {\n  return <h1>Hello</h1>;\n}\n",
              },
            },
          ]
        : []),
      { name: "dohc_reply_to_chat", arguments: { threadId, runId, body } },
    ],
  );
}

// A chat run continues the agent's conversation in the workspace. Write down
// which, then check the rest of the launch as a run that keeps nothing.
function forgetSession(args) {
  let session = null;
  let rest = args;
  if (profileTool === "claude") {
    const at = rest.findIndex((arg) => arg === "--session-id" || arg === "--resume");
    if (at !== -1) {
      session = { flag: rest[at], sessionId: rest[at + 1] };
      rest = [...rest.slice(0, at), "--no-session-persistence", ...rest.slice(at + 2)];
    }
  } else {
    const kept = rest.findIndex(
      (arg, index) => arg === "--config" && rest[index + 1] === "features.memories=false",
    );
    if (kept !== -1) {
      const resume = rest.indexOf("resume");
      session = resume === -1 ? { flag: "new" } : { flag: "resume", sessionId: rest[resume + 1] };
      rest = [...rest.slice(0, kept), "--ephemeral", ...rest.slice(kept + 2)];
      // dohc names the folder too, so Codex doesn't go back to the one the conversation last used.
      if (resume !== -1 && rest[resume - 2] === "--cd" && rest[resume - 1] === ".")
        rest = [...rest.slice(0, resume - 2), ...rest.slice(resume + 2)];
      else if (resume !== -1) session = { flag: "resume without --cd" };
    }
  }
  if (session && process.env.FAKE_RUNNER_SESSIONS)
    appendFileSync(
      process.env.FAKE_RUNNER_SESSIONS,
      `${JSON.stringify({ tool: profileTool, ...session })}\n`,
    );
  return rest;
}

if (profileTool) {
  const args = forgetSession(process.argv.slice(3));
  const body = selfTestMarker ?? "# Done\n\ndone: checked the exports";
  // A profile's self-test asks for the same reply form as its runs, naming
  // the server the launch does.
  const server = profileTool === "codex" ? "dohc-run" : "dohc";
  if (
    !prompt.includes(
      `the \`dohc_reply_to_chat\` tool of the \`${server}\` MCP server with \`threadId\` \`${threadId}\` and \`runId\` \`${runId}\``,
    )
  ) {
    console.error("Unexpected reply form in the prompt");
    process.exit(2);
  }
  replyThroughMcp(args, body);
} else if (selfTestMarker) {
  runCommand(`dohc chat reply ${threadId} --as-agent "${selfTestMarker}"`);
} else if (mode === "write-report") {
  // Leave the run's secret where the test finds it, outside the workspace and
  // dohc's folders. Then write a file and reply as the run, printing each
  // result to the run's log.
  writeFileSync(
    process.env.FAKE_RUNNER_RUN_FILE,
    JSON.stringify({ secret: process.env.DOHC_RUN_SECRET, threadId, runId }),
  );
  callMcpTools(
    {
      args: [
        "--workspace",
        process.cwd(),
        "--home",
        process.env.DOHC_STATE_DIR,
        "--tool",
        "dohc_write_file",
        "--tool",
        "dohc_reply_to_chat",
      ],
      cwd: process.cwd(),
    },
    // The server offers these tools and nothing else.
    (names) =>
      names.length === 2 &&
      names.includes("dohc_write_file") &&
      names.includes("dohc_reply_to_chat"),
    [
      { name: "dohc_write_file", arguments: { path: "notes/run.txt", content: "Run notes.\n" } },
      {
        name: "dohc_reply_to_chat",
        arguments: { threadId, runId, body: "done: checked the exports" },
      },
    ],
    true,
  );
} else if (mode === "write-files") {
  // Write each file the JSON file named after the mode lists, as the run,
  // then reply. An entry with `place` puts that file on the Room's canvas
  // instead. With a gate folder after it, the run first writes `started`
  // there and waits for `go`, so a test can act while the run holds the workspace.
  const entries = JSON.parse(readFileSync(process.argv[3], "utf8"));
  const writes = entries.filter((entry) => entry.place === undefined);
  const gate = process.argv[4];
  if (gate) {
    writeFileSync(resolve(gate, "started"), String(process.pid));
    while (!existsSync(resolve(gate, "go"))) await new Promise((done) => setTimeout(done, 50));
  }
  const cliBin = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../packages/cli/bin/dohc.js",
  );
  const cli = (args) => {
    const out = spawnSync(process.execPath, [cliBin, "--json", ...args], {
      cwd: process.cwd(),
      env: process.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    if (out.status !== 0) process.exit(out.status ?? 1);
    return JSON.parse(out.stdout);
  };
  for (const { place } of entries.filter((entry) => entry.place !== undefined)) {
    cli(["canvas", "place", "--", cli(["chat", "link", "--path", place]).reference]);
  }
  callMcpTools(
    {
      args: [
        "--workspace",
        process.cwd(),
        "--home",
        process.env.DOHC_STATE_DIR,
        "--tool",
        "dohc_write_file",
        "--tool",
        "dohc_reply_to_chat",
      ],
      cwd: process.cwd(),
    },
    (names) =>
      names.length === 2 &&
      names.includes("dohc_write_file") &&
      names.includes("dohc_reply_to_chat"),
    [
      ...writes.map((write) => ({ name: "dohc_write_file", arguments: write })),
      {
        name: "dohc_reply_to_chat",
        arguments: { threadId, runId, body: "done: checked the exports" },
      },
    ],
  );
} else if (mode === "multi-ask") {
  const fixtureDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(fixtureDir, "../../../..");
  const cliBin = resolve(repoRoot, "packages/cli/bin/dohc.js");
  const reply = (args, body) => {
    const out = spawnSync(
      process.execPath,
      [cliBin, "chat", "reply", threadId, "--as-agent", ...args, "-"],
      {
        cwd: process.cwd(),
        env: process.env,
        input: body,
        encoding: "utf8",
        stdio: ["pipe", "inherit", "inherit"],
      },
    );
    if (out.status !== 0) process.exit(out.status ?? 1);
  };
  if (prompt.includes("Declined.")) {
    reply([], "batch declined");
  } else if (prompt.includes("decline money")) {
    reply(["--needs-decision", "--option", "Yes", "--option", "No"], "4. Import CSV?");
    reply(["--needs-decision", "--option", "Yes", "--option", "No"], "5. Set a budget alert?");
  } else if (prompt.includes("Slow startup and cramped filters")) {
    const hasQ1 = prompt.includes("- [x] What you use + main screens");
    const hasQ2 = prompt.includes("Dark mode with compact cards");
    const hasQ3 = prompt.includes("- [x] Synced Money workspace");
    if (!hasQ1 || !hasQ2 || !hasQ3) {
      console.error("multi-ask missing expected answers in prompt", { hasQ1, hasQ2, hasQ3 });
      process.exit(2);
    }
    reply([], "batch received: all 3 answers");
  } else {
    reply(
      [
        "--needs-decision",
        "--option",
        "What you use + main screens",
        "--option",
        "Only what you use",
      ],
      "1. How much of Wallet should Money match?\nA (Recommended). Everything you use, plus Wallet's main screens.",
    );
    reply(
      ["--needs-decision", "--option", "Feel like Wallet", "--option", "A fresh look"],
      "2. How should Money look?",
    );
    reply(
      ["--needs-decision", "--option", "Synced Money workspace", "--option", "This computer only"],
      "3. Where should your real money data live?\nAlso, in a sentence or two: what feels unpleasant about the current app?",
    );
  }
} else {
  if (mode !== "report" && mode !== "ask" && mode !== "react") {
    console.error(`unknown fake chat runner mode: ${mode ?? "missing"}`);
    process.exit(2);
  }

  // In ask mode the prompt decides: a taken choice renders as "- [x] <choice>"
  // in the thread markdown, so the second run reports it; the first run asks.
  // Asked to name the file, it asks an open question with no choices, and the
  // run after the answer says the name it was given.
  const taken = mode === "ask" ? /^- \[x\] (.+)$/mu.exec(prompt)?.[1] : undefined;
  const named = mode === "ask" ? /Call it (\S+)/u.exec(prompt)?.[1] : undefined;
  const replyArgs =
    mode === "report" || mode === "react"
      ? ["done: checked the exports"]
      : taken
        ? [`going with ${taken}`]
        : named
          ? [`calling it ${named}`]
          : prompt.includes("name the file")
            ? ["--needs-decision", "What should I call the file?"]
            : [
                "--needs-decision",
                "--option",
                "Friday",
                "--option",
                "Monday",
                "Which day do we ship?",
              ];

  const fixtureDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(fixtureDir, "../../../..");
  const cliBin = resolve(repoRoot, "packages/cli/bin/dohc.js");
  if (mode === "react") {
    const cli = (args) =>
      spawnSync(process.execPath, [cliBin, ...args], {
        cwd: process.cwd(),
        env: process.env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      });
    const shown = cli(["chat", "show", threadId, "--peek", "--json"]);
    if (shown.status !== 0) process.exit(shown.status ?? 1);
    const asked = JSON.parse(shown.stdout).messages[0].id;
    const reacted = cli(["chat", "react", asked, "👍", "--as-agent"]);
    if (reacted.status !== 0) process.exit(reacted.status ?? 1);
  }
  const child = spawn(
    process.execPath,
    [cliBin, "chat", "reply", threadId, "--as-agent", ...replyArgs.slice(0, -1), "-"],
    {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
  child.stdin.end(replyArgs.at(-1));

  child.once("error", (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
  child.once("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}
