import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  fchmodSync,
  mkdirSync,
  openSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { promisify } from "node:util";
import { killChildTreeWin32, resolveSpawnCommand } from "../process/windowsSpawn";
import { MAX_ADMISSION_BYTES, ownerEnvironment, type WindowsProbeOwner } from "./agentProbeProcess";
import {
  agentProfileArguments,
  ownFlagsProblem,
  profileTool,
  tokenizeRunnerCommand,
  type AgentLaunchProfile,
} from "./agentToolCatalog";
import { OPENCODE_RUN_NAME } from "./openCodeTool";
import type { MemoryTurn } from "./agentMemory";
import { resolveDohcNodeExecutable } from "./dohcNodeExecutable";
import {
  type CodexConfigFiles,
  codexConfigFiles,
  codexRequirementsRefuseReadOnly,
  codexRunConfig,
} from "./codexRunConfig";

export const RUNNER_KILL_GRACE_MS = 10_000;

// The dohc MCP tools a profile's run gets: every tool dohc-mcp offers a local
// workspace, or only the reply tool. A reply-only run also gets none of the
// agent's own tools that write (claudeCodeTool.ts, codexRunConfig.ts).
export type RunDohcTools = "all" | "reply";

export const APP_QUIT_KILL_GRACE_MS = 1_500;

export interface RunnerProcess {
  readonly pid: number | undefined;
  hasExited(): boolean;
  onExit(listener: (exitCode: number | null, signal: NodeJS.Signals | null) => void): void;
  onError(listener: (error: Error) => void): void;
  // Windows only. SIGTERM ends the run's job through its owner, which exits
  // once the job is empty. SIGKILL also ends the owner, and closing its job
  // ends the rest.
  stop?(signal: NodeJS.Signals): void;
}

export interface RunnerSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached: boolean;
  stdio: ["pipe", number, number];
  windowsHide: true;
  windowsVerbatimArguments?: boolean;
  // The prompt. It rides stdin rather than argv because it carries the
  // rendered thread, unbounded in length and content, and a cmd.exe command
  // line can carry neither (~8191 characters, and no safe representation for
  // a double quote).
  input: string;
}

export type SpawnRunner = (
  command: string,
  args: string[],
  options: RunnerSpawnOptions,
) => RunnerProcess;

function defaultSpawnRunner(
  command: string,
  args: string[],
  options: RunnerSpawnOptions,
): RunnerProcess {
  const spawnOptions: SpawnOptions = {
    cwd: options.cwd,
    env: options.env,
    detached: options.detached,
    stdio: options.stdio,
    windowsHide: options.windowsHide,
    ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  };
  const child = spawn(command, args, spawnOptions);
  // A runner that exits before reading its prompt breaks this pipe. That is
  // the runner's outcome, reported through its exit code and log, not a
  // dispatch-time crash.
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(options.input);
  return runnerProcess(child);
}

function runnerProcess(child: ChildProcess, stop?: RunnerProcess["stop"]): RunnerProcess {
  return {
    get pid() {
      return child.pid;
    },
    hasExited: () => child.exitCode !== null || child.signalCode !== null,
    onExit: (listener) => {
      child.once("exit", listener);
    },
    onError: (listener) => {
      child.once("error", listener);
    },
    ...(stop ? { stop } : {}),
  };
}

// On Windows a run starts under the agent owner (agentProbeOwner.cs), in a
// kill-on-close job without breakaway. Everything the runner starts stays in
// the job, which ends when the runner exits, when dohc stops the run, and when
// dohc exits or is killed.
export function spawnOwnedRunner(
  owner: WindowsProbeOwner,
  command: string,
  args: string[],
  options: RunnerSpawnOptions,
  spawnProcess: typeof spawn = spawn,
): RunnerProcess {
  // The environment carries credentials and the prompt carries the thread,
  // so both travel over stdin, never a command line.
  const admission = Buffer.from(
    JSON.stringify({
      command,
      args,
      windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
      cwd: options.cwd,
      env: options.env,
      input: options.input,
    }),
  );
  if (admission.byteLength > MAX_ADMISSION_BYTES)
    throw new Error("This chat is too long to send to an agent. Start a new chat with the agent.");
  const child = spawnProcess(
    owner.executable,
    [owner.node, owner.relay, String(admission.byteLength)],
    {
      cwd: owner.root,
      env: ownerEnvironment(),
      windowsHide: true,
      stdio: options.stdio,
    },
  );
  // An owner that exits early breaks this pipe; its exit code and log say why.
  child.stdin?.on("error", () => undefined);
  // After the admission the owner waits for end of input, so this pipe stays
  // open while the run lives. dohc's exit closes it too.
  child.stdin?.write(admission);
  return runnerProcess(child, (signal) => {
    child.stdin?.destroy();
    if (signal === "SIGKILL") child.kill();
  });
}

function validPid(pid: number | undefined): pid is number {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 0;
}

// The runner starts in the workspace folder, so an empty or relative PATH
// entry would let a program the workspace carries run in place of a real one.
// Windows allows a quoted entry, such as "C:\Program Files\x"; keep it
// unquoted. Elsewhere a quote is part of the name, so the entry is relative.
// A run of a tool whose Windows sandbox cannot start an app execution alias
// skips the folders that hold them (skipsWindowsAppAliases).
const WINDOWS_APP_ALIAS_DIRECTORY = /[\\/]Microsoft[\\/]WindowsApps(?:[\\/]|$)/iu;

function runnerSearchPath(
  prefix: string,
  current: string | undefined,
  platform: NodeJS.Platform,
  skipAppAliases: boolean,
): string {
  const entries = (current ?? "")
    .split(delimiter)
    .map((entry) => (platform === "win32" ? entry.replace(/^"(.*)"$/u, "$1") : entry))
    .filter(
      (entry) => isAbsolute(entry) && !(skipAppAliases && WINDOWS_APP_ALIAS_DIRECTORY.test(entry)),
    );
  return [prefix, ...entries].join(delimiter);
}

function runnerNodeAvailable(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [""];
  const searchPath = platform === "win32" ? (env.Path ?? env.PATH) : env.PATH;
  return (searchPath ?? "")
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .some((directory) =>
      extensions.some((extension) => {
        const candidate = join(directory, `node${extension}`);
        try {
          if (!statSync(candidate).isFile()) return false;
          accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
    );
}

export interface ReplyRuntimeAvailability {
  source: "bundled" | "path";
  available: boolean;
}

// Older records describe PATH. New records name the selected reply runtime.
export async function readRunnerNodeAvailable(
  logPath: string,
): Promise<ReplyRuntimeAvailability | undefined> {
  try {
    const saved = await readFile(`${logPath}.node`, "utf8");
    if (saved === "true\n" || saved === "false\n")
      return { source: "path", available: saved === "true\n" };
    const record: unknown = JSON.parse(saved);
    if (
      typeof record === "object" &&
      record !== null &&
      "source" in record &&
      "available" in record &&
      (record.source === "bundled" || record.source === "path") &&
      typeof record.available === "boolean"
    ) {
      return { source: record.source, available: record.available };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveDohcCliBinDirectory(input: {
  appRoot: string;
  isPackaged: boolean;
  resourcesPath?: string;
}): string {
  if (!input.isPackaged) {
    return resolve(input.appRoot, "node_modules", ".bin");
  }
  return resolve(input.resourcesPath ?? dirname(process.execPath), "cli-bin");
}

// A TOML string for a Codex config value. A literal string needs no escapes
// and no double quote, which a cmd.exe command line cannot carry. Its
// multi-line form can hold an apostrophe, as in C:\Users\O'Brien.
function tomlString(value: string): string {
  if (/\p{Cc}|'''/u.test(value)) return JSON.stringify(value);
  return value.includes("'") ? `'''${value}'''` : `'${value}'`;
}

// A run replies through the dohc MCP server, which its agent starts outside
// any sandbox; Codex's sandbox cannot connect to the desktop app, and Claude
// Code's Bash needs Git Bash on Windows. The server offers the run's dohc
// tools, and they run without approval.
// Packaged launchers use dohc's own Node. Codex starts the server in cli-bin;
// Claude Code starts it in the workspace. Keep the workspace executable-search
// protections for the agent and its other commands.
type ReplyServerInput = {
  dohcTools: RunDohcTools;
  cliBin: string;
  platform: NodeJS.Platform;
  rootPath: string;
  stateDir: string;
};

function replyServer(input: ReplyServerInput): { command: string; args: string[] } {
  return {
    command: join(input.cliBin, input.platform === "win32" ? "dohc-mcp.cmd" : "dohc-mcp"),
    args: [
      "--workspace",
      input.rootPath,
      "--home",
      input.stateDir,
      ...(input.dohcTools === "reply" ? ["--tool", "dohc_reply_to_chat"] : []),
    ],
  };
}

function replyServerArguments(
  input: ReplyServerInput & { tool: "claude" | "codex"; logPath: string },
): string[] {
  const { command, args } = replyServer(input);
  if (input.tool === "claude") {
    const configPath = `${input.logPath}.mcp.json`;
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { dohc: { type: "stdio", command, args } } }),
      { mode: 0o600 },
    );
    return ["--mcp-config", configPath];
  }
  return [
    `mcp_servers.dohc.command=${tomlString(command)}`,
    `mcp_servers.dohc.args=[${args.map(tomlString).join(",")}]`,
    `mcp_servers.dohc.cwd=${tomlString(input.cliBin)}`,
    "mcp_servers.dohc.required=true",
    // Codex passes an MCP server only the variables it names.
    "mcp_servers.dohc.env_vars=['DOHC_RUN_SECRET']",
    // approval_policy=never refuses a tool that would ask, so every dohc tool,
    // including one added later, is approved.
    "mcp_servers.dohc.default_tools_approval_mode='approve'",
  ].flatMap((entry) => ["--config", entry]);
}

function spellings(name: string): string[] {
  return [...name].reduce<string[]>(
    (names, letter) =>
      names.flatMap((start) =>
        [...new Set([letter.toLowerCase(), letter.toUpperCase()])].map((next) => start + next),
      ),
    [""],
  );
}

const execFileAsync = promisify(execFile);
const AGENT_CHECK_TIMEOUT_MS = 15_000;

// OpenCode asks Git from the closest .git entry's parent, and uses the
// checkout Git reports as the base for its edit rules.
async function openCodeEditFolder(rootPath: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const root = await realpath(rootPath);
    let folder = root;
    while (
      !(await access(join(folder, ".git")).then(
        () => true,
        () => false,
      ))
    ) {
      const parent = dirname(folder);
      if (parent === folder) return "";
      folder = parent;
    }
    const { command } = resolveSpawnCommand(process.platform === "win32" ? "git.exe" : "git", [], {
      env,
    });
    if (process.platform === "win32" && !isAbsolute(command)) return "";
    const revParse = (...args: string[]) =>
      execFileAsync(command, ["-C", folder, "rev-parse", ...args], {
        env: { ...env, DOHC_RUN_SECRET: undefined },
        timeout: AGENT_CHECK_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
      });
    const checkout = await revParse("--show-toplevel").then(
      ({ stdout }) => stdout.replace(/[\r\n]+$/u, ""),
      async (error: unknown) => {
        if (!(error instanceof Error && "code" in error && typeof error.code === "number"))
          throw error;
        await revParse("--git-dir", "--git-common-dir");
        return folder;
      },
    );
    if (!isAbsolute(checkout)) return "";
    const path = relative(await realpath(checkout), root);
    return isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)
      ? ""
      : path.split(sep).join("/");
  } catch {
    return "";
  }
}

/**
 * What an OpenCode run reads from its environment: dohc's MCP server, and an
 * agent whose rules match a Claude Code run's. The run refuses anything that
 * would ask, so each rule allows or denies, and the last that matches wins.
 * The workspace folder's own instructions stay out, and startRunner refuses a
 * folder with OpenCode settings of its own (refuseOpenCodeSettings).
 * `others` names the person's own servers a reply-only run turns off.
 */
function openCodeRunEnvironment(
  input: ReplyServerInput & { shell: boolean; editFolder: string; others?: readonly string[] },
): NodeJS.ProcessEnv {
  const name = OPENCODE_RUN_NAME;
  const readOnly = input.dohcTools === "reply";
  const { command, args } = replyServer(input);
  const folder = input.editFolder;
  const edit = {
    "*": folder ? "deny" : "allow",
    ...(folder ? { [`${folder}/*`]: "allow" } : {}),
    // In every letter case: a Mac disk reads .DOHC as .dohc, and OpenCode
    // ignores case only on Windows.
    ...Object.fromEntries(
      [".dohc", ".codex"].flatMap(spellings).flatMap((name) => [
        [`${name}/*`, "deny"],
        [`*/${name}/*`, "deny"],
      ]),
    ),
    // Settings that would load the workspace's own plugins on the next run.
    ...Object.fromEntries(
      OPENCODE_WORKSPACE_SETTINGS.flatMap((name) => {
        const pattern = name === ".opencode" ? `${name}/*` : name;
        return [
          [pattern, "deny"],
          [`*/${pattern}`, "deny"],
        ];
      }),
    ),
  };
  const config = {
    mcp: {
      ...Object.fromEntries((input.others ?? []).map((other) => [other, { enabled: false }])),
      // Started in cli-bin, as Codex starts it, away from the workspace's programs.
      [name]: { type: "local", command: [command, ...args], cwd: input.cliBin, enabled: true },
    },
    // Language servers and formatters can start programs from the workspace.
    ...(readOnly || !input.shell ? { lsp: false, formatter: false } : {}),
    agent: {
      [name]: {
        mode: "primary",
        disable: false,
        permission: {
          "*": "deny",
          read: { "*": "allow", "mcp:*": "deny" },
          glob: "allow",
          grep: "allow",
          ...(readOnly ? {} : { todowrite: "allow", edit, bash: input.shell ? "allow" : "deny" }),
          [`${name}_*`]: "allow",
        },
      },
    },
  };
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    // Code mode hides MCP tools behind one tool of its own.
    OPENCODE_EXPERIMENTAL_CODE_MODE: "0",
    // OpenCode takes its folder from PWD before its working directory.
    PWD: input.rootPath,
    // Skips the person's own plugins and keeps no session, as a reply-only
    // Claude Code or Codex run does.
    ...(readOnly ? { OPENCODE_PURE: "1", OPENCODE_DB: ":memory:" } : {}),
  };
}

// OpenCode 1.19.6 still loads these, with their plugins, agents and permission
// policies, when project config is off. It looks in the folder it runs in and
// each folder above it, up to the Git checkout's top, or the drive's root when
// Git can't say.
const OPENCODE_WORKSPACE_SETTINGS = [".opencode", "opencode.json", "opencode.jsonc"] as const;

// Refuses a run while OpenCode could find any of them, up to the drive's root,
// since a shared parent workspace could supply one too. OpenCode's installer
// keeps its own files in the home folder's .opencode, which is the person's,
// unless the workspace sits inside it.
function refuseOpenCodeSettings(rootPath: string, agentName: string): void {
  const root = resolve(rootPath);
  const installed = join(homedir(), ".opencode");
  const insideInstalled = !relative(installed, root).startsWith("..");
  for (let folder = root; ; folder = dirname(folder)) {
    for (const name of OPENCODE_WORKSPACE_SETTINGS) {
      const path = join(folder, name);
      // relative() ignores letter case on Windows.
      if (relative(installed, path) === "" && !insideInstalled) continue;
      try {
        lstatSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      }
      throw new Error(
        `dohc did not start ${agentName}. OpenCode would load \`${folder === root ? name : path}\` and the plugins it names. Move it to use OpenCode here.`,
      );
    }
    if (dirname(folder) === folder) return;
  }
}

// A relative OpenCode config or data path would be read from the workspace.
function withoutRelativeOpenCodeConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = { ...env };
  // Windows reads a variable's name in any case.
  for (const key of Object.keys(kept))
    if (
      /^(OPENCODE_CONFIG|OPENCODE_CONFIG_DIR|XDG_CONFIG_HOME|XDG_DATA_HOME)$/iu.test(key) &&
      kept[key] &&
      !isAbsolute(kept[key])
    )
      delete kept[key];
  return kept;
}

export interface ChatRunnerProcessOptions {
  stateDir(): string;
  appRoot(): string;
  isPackaged(): boolean;
  resourcesPath?: () => string | undefined;
  spawnRunner?: SpawnRunner;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  platform?: NodeJS.Platform;
  arch?: string;
  // The person's Codex config files, which a Codex run reads (codexRunConfig.ts).
  codexConfigFiles?: () => CodexConfigFiles | null;
  // Windows: the installed agent owner, chosen by Electron main.
  agentOwner?: () => WindowsProbeOwner;
  // Runs Codex once without a model call and returns its standard output.
  runCodexCheck?: CodexCheck;
}

export type CodexCheck = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean },
) => Promise<string>;

// On Windows an npm-installed Codex runs behind cmd.exe, so a check that
// takes too long ends the whole process tree, as stopping a run does.
export function codexCheckWithTimeout(timeoutMs: number): CodexCheck {
  return (command, args, options) =>
    new Promise((resolveCheck, rejectCheck) => {
      const child = execFile(
        command,
        args,
        {
          cwd: options.cwd,
          env: options.env,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
        (error, stdout) => {
          clearTimeout(timer);
          if (error) rejectCheck(error);
          else resolveCheck(stdout);
        },
      );
      const timer = setTimeout(() => {
        rejectCheck(new Error("Codex took too long to list its MCP servers."));
        if (process.platform === "win32") void killChildTreeWin32(child).catch(() => undefined);
        else child.kill();
      }, timeoutMs);
      child.stdin?.end();
    });
}

// A reply-only Codex run starts only when, with the run's own arguments,
// Codex would start dohc's MCP server and no other.
function enabledCodexServers(stdout: string): string[] | null {
  try {
    const servers: unknown = JSON.parse(stdout);
    if (!Array.isArray(servers)) return null;
    const names: string[] = [];
    for (const server of servers) {
      if (typeof server !== "object" || server === null) return null;
      const { name, enabled } = server as { name?: unknown; enabled?: unknown };
      if (typeof name !== "string" || typeof enabled !== "boolean") return null;
      if (enabled) names.push(name);
    }
    return names;
  } catch {
    return null;
  }
}

export function createChatRunnerProcess(
  options: ChatRunnerProcessOptions,
  reportError: (error: unknown) => void,
) {
  const platform = options.platform ?? process.platform;
  const spawnRunner: SpawnRunner =
    options.spawnRunner ??
    (platform === "win32"
      ? (command, args, spawnOptions) => spawnOwnedRunner(runOwner(), command, args, spawnOptions)
      : defaultSpawnRunner);

  function runOwner(): WindowsProbeOwner {
    try {
      if (options.agentOwner) return options.agentOwner();
    } catch (error) {
      // The person gets the reinstall words; the log keeps what is missing.
      reportError(error);
    }
    throw new Error(
      "dohc is missing a file it needs to run agents. Reinstall dohc, then try again.",
    );
  }

  function prepareLog(logPath: string): number {
    const directory = dirname(logPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const fd = openSync(logPath, "a", 0o600);
    try {
      fchmodSync(fd, 0o600);
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  function runnerEnvironment(input: {
    cliBin: string;
    threadId?: string;
    runId: string;
    runSecret: string;
    profile?: AgentLaunchProfile;
  }): NodeJS.ProcessEnv {
    const { cliBin } = input;
    const skipAppAliases =
      platform === "win32" &&
      input.profile !== undefined &&
      profileTool(input.profile.tool).skipsWindowsAppAliases;
    return {
      ...process.env,
      DOHC_CHAT_THREAD: input.threadId,
      DOHC_CHAT_ACTOR: "agent",
      DOHC_RUN_ID: input.runId,
      // Proves a request comes from this run. dohc keeps it in memory and
      // forgets it when the run ends.
      DOHC_RUN_SECRET: input.runSecret,
      DOHC_STATE_DIR: options.stateDir(),
      PATH: runnerSearchPath(cliBin, process.env.PATH, platform, skipAppAliases),
      ...(process.env.Path
        ? { Path: runnerSearchPath(cliBin, process.env.Path, platform, skipAppAliases) }
        : {}),
      // cmd.exe looks in the current directory before PATH, so an npm shim's
      // bare `node` would run a node.cmd at the workspace root. This turns
      // that search off for the shim and for anything the agent starts.
      ...(platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
    };
  }

  async function spawnConfiguredRunner(input: {
    rootPath: string;
    threadId?: string;
    runId: string;
    // The agent's name from dohc's settings.
    agentName: string;
    logPath: string;
    command: string;
    profile?: AgentLaunchProfile;
    // The dohc MCP tools a profile's run gets. A custom command uses the CLI.
    dohcTools: RunDohcTools;
    shell?: boolean;
    memory?: MemoryTurn;
    prompt: string;
    runSecret: string;
    // Throws unless the runner may still start, such as when the workspace
    // lost its trust. Nothing awaits between it and spawn.
    assertMayStart: () => void;
  }): Promise<RunnerProcess> {
    const logFd = prepareLog(input.logPath);
    try {
      return await startRunner(input, logFd);
    } catch (error) {
      // The run's log says why too. A failed write must not hide the reason.
      try {
        writeSync(logFd, `${error instanceof Error ? error.message : String(error)}\n`);
      } catch {}
      throw error;
    } finally {
      closeSync(logFd);
    }
  }

  async function startRunner(
    input: Parameters<typeof spawnConfiguredRunner>[0],
    logFd: number,
  ): Promise<RunnerProcess> {
    const problem = input.profile ? ownFlagsProblem(input.profile) : null;
    if (problem)
      throw new Error(
        `dohc did not start ${input.agentName}. ${problem} Change the command in Settings › Agents.`,
      );
    const bundledNode = options.isPackaged()
      ? resolveDohcNodeExecutable({
          resourcesPath: options.resourcesPath?.() ?? dirname(process.execPath),
          platform,
          arch: options.arch,
        })
      : null;
    if (bundledNode !== null) {
      try {
        if (!statSync(bundledNode).isFile()) throw new Error("Not a regular file");
        accessSync(bundledNode, platform === "win32" ? constants.F_OK : constants.X_OK);
      } catch {
        throw new Error(
          "dohc is missing a file it needs to run agents. Reinstall dohc, then try again.",
        );
      }
    }
    const cliBin = resolveDohcCliBinDirectory({
      appRoot: options.appRoot(),
      isPackaged: options.isPackaged(),
      resourcesPath: options.resourcesPath?.(),
    });
    const shared = runnerEnvironment({
      cliBin,
      threadId: input.threadId,
      runId: input.runId,
      runSecret: input.runSecret,
      profile: input.profile,
    });
    const server = {
      dohcTools: input.dohcTools,
      cliBin,
      platform,
      rootPath: input.rootPath,
      stateDir: options.stateDir(),
    };
    const shell = input.shell === true;
    const openCode = input.profile?.tool === "opencode";
    if (openCode) refuseOpenCodeSettings(input.rootPath, input.agentName);
    const readOnly = input.dohcTools === "reply";
    let env = shared;
    if (openCode) {
      env = withoutRelativeOpenCodeConfig(shared);
      const editFolder = readOnly ? "" : await openCodeEditFolder(input.rootPath, env);
      env = { ...env, ...openCodeRunEnvironment({ ...server, shell, editFolder }) };
    }
    // An npm-installed Codex starts behind cmd.exe, which can't carry double quotes.
    const codexBehindCmd =
      input.profile?.tool === "codex" &&
      resolveSpawnCommand(input.profile.executable, [], { env, platform, cwd: input.rootPath })
        .windowsVerbatimArguments === true;
    const codexFiles =
      input.profile?.tool === "codex"
        ? options.codexConfigFiles
          ? options.codexConfigFiles()
          : codexConfigFiles(process.env, platform)
        : null;
    const tool = input.profile?.tool;
    const runArguments =
      tool === "claude" || tool === "codex"
        ? [
            ...replyServerArguments({ ...server, tool, logPath: input.logPath }),
            ...(tool === "codex"
              ? codexRunConfig({
                  rootPath: input.rootPath,
                  runId: input.runId,
                  platform,
                  files: codexFiles,
                  behindCmd: codexBehindCmd,
                  readOnly,
                  replyOnly: input.dohcTools === "reply",
                })
              : []),
          ]
        : [];
    const commandParts = input.profile
      ? [
          input.profile.executable,
          ...agentProfileArguments(
            input.profile,
            runArguments,
            readOnly,
            shell,
            readOnly ? undefined : input.memory,
          ),
        ]
      : tokenizeRunnerCommand(input.command);
    const executable = commandParts[0]!;
    // The prompt is DATA and rides stdin, never argv. It carries the rendered
    // thread, so it is unbounded in both length and content, and a command
    // line can carry neither safely:
    //   - Length. A .cmd/.bat runner (the npm -g layout on Windows) must run
    //     behind cmd.exe, which hard-fails past ~8191 characters with "The
    //     command line is too long." Any thread of real size exceeds that, so
    //     no amount of quoting would have made argv work.
    //   - Content. quoteForCmd refuses a double quote outright, and the
    //     dispatch prompt always contains one (`--as-agent "<report>"`), so
    //     every dispatch through a shimmed runner threw before it spawned.
    // stdin has neither limit and needs no escaping at all.
    const args = commandParts.slice(1);
    // An apostrophe in the folder's path puts double quotes in a Codex run's
    // trust entry (codexRunConfig.ts).
    if (codexBehindCmd && args.some((arg) => arg.includes('"'))) {
      throw new Error(
        "Codex cannot start here because this folder's path has an apostrophe and Codex was installed with npm. Rename the folder, or install Codex with OpenAI's installer.",
      );
    }
    const resolved = resolveSpawnCommand(executable, args, {
      env,
      platform,
      cwd: input.rootPath,
    });
    // libuv searches the child's cwd for a bare name before PATH, and only
    // the parent's environment can turn that off. Refuse instead.
    if (platform === "win32" && !win32.isAbsolute(resolved.command)) {
      throw new Error(
        resolved.windowsVerbatimArguments
          ? "Windows' command interpreter, ComSpec, is not set to a full path. Set ComSpec to the full path of cmd.exe, then restart dohc."
          : /[\\/]/u.test(executable)
            ? `${executable} does not exist. Use its full path in the runner command.`
            : `dohc could not find ${executable} on PATH. Use its full path in the runner command.`,
      );
    }
    if (readOnly && input.profile?.tool === "codex") {
      if (codexRequirementsRefuseReadOnly(codexFiles, platform)) {
        throw new Error(
          "Your organization's Codex settings do not allow automations to start this agent.",
        );
      }
      await checkCodexServers(executable, runArguments, env, input.rootPath);
    }
    if (readOnly && openCode) {
      const others = Object.keys(await openCodeServers(executable, env, input.rootPath)).filter(
        (name) => name !== OPENCODE_RUN_NAME,
      );
      env = { ...env, ...openCodeRunEnvironment({ ...server, shell, editFolder: "", others }) };
      // An organization's settings load after dohc's and can turn a server back on.
      const on = others.length
        ? Object.entries(await openCodeServers(executable, env, input.rootPath)).find(
            ([name, entry]) =>
              name !== OPENCODE_RUN_NAME &&
              (entry as { enabled?: unknown } | null)?.enabled !== false,
          )
        : undefined;
      if (on)
        throw new Error(
          `OpenCode would also start \`${on[0]}\`, so dohc did not start it. Your organization's OpenCode settings keep it on.`,
        );
    }
    try {
      const runtime: ReplyRuntimeAvailability =
        bundledNode !== null
          ? { source: "bundled", available: true }
          : { source: "path", available: runnerNodeAvailable(env, platform) };
      writeFileSync(`${input.logPath}.node`, `${JSON.stringify(runtime)}\n`, { mode: 0o600 });
    } catch {}
    input.assertMayStart();
    // Again, as close to the start as dohc can: sync may have added one since.
    // OpenCode reads them a moment later, so a narrow gap remains.
    if (openCode) refuseOpenCodeSettings(input.rootPath, input.agentName);
    const child = spawnRunner(resolved.command, resolved.args, {
      cwd: input.rootPath,
      env,
      // Detached cmd.exe shims can leave their child waiting for stdin on Windows.
      // Windows cleanup uses taskkill; only POSIX needs a separate process group.
      detached: platform !== "win32",
      stdio: ["pipe", logFd, logFd],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      input: input.prompt,
    });
    return child;
  }

  // Asks Codex, with the run's own configuration and features, which MCP
  // servers it would start. It reads the same CODEX_HOME and makes no model call.
  async function checkCodexServers(
    executable: string,
    runArguments: string[],
    env: NodeJS.ProcessEnv,
    rootPath: string,
  ): Promise<void> {
    const check = resolveSpawnCommand(executable, ["mcp", "list", "--json", ...runArguments], {
      env,
      platform,
      cwd: rootPath,
    });
    let stdout: string;
    try {
      stdout = await (options.runCodexCheck ?? codexCheckWithTimeout(AGENT_CHECK_TIMEOUT_MS))(
        check.command,
        check.args,
        {
          cwd: rootPath,
          env,
          ...(check.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
      );
    } catch {
      throw new Error(
        "Codex could not list its MCP servers, so dohc did not start it. Run `codex mcp list` to see why.",
      );
    }
    const enabled = enabledCodexServers(stdout);
    if (enabled === null || !enabled.includes("dohc")) {
      throw new Error("Codex did not list dohc's MCP server, so dohc did not start it.");
    }
    const others = enabled.filter((name) => name !== "dohc");
    if (others.length > 0) {
      throw new Error(
        `Codex would also start ${others.map((name) => `\`${name}\``).join(", ")}, so dohc did not start it. dohc turns off only the MCP servers named in your Codex config.toml.`,
      );
    }
  }

  // The person's own MCP servers in OpenCode's settings for the run, which a
  // reply-only run turns off by name, as OpenCode has no other way.
  async function openCodeServers(
    executable: string,
    env: NodeJS.ProcessEnv,
    rootPath: string,
  ): Promise<Record<string, unknown>> {
    const check = resolveSpawnCommand(executable, ["debug", "config"], {
      env,
      platform,
      cwd: rootPath,
    });
    let servers: unknown;
    try {
      const stdout = await (options.runCodexCheck ?? codexCheckWithTimeout(AGENT_CHECK_TIMEOUT_MS))(
        check.command,
        check.args,
        {
          cwd: rootPath,
          env,
          ...(check.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
      );
      servers = (JSON.parse(stdout) as { mcp?: unknown }).mcp ?? {};
    } catch {
      throw new Error(
        "OpenCode could not read its settings, so dohc did not start it. Run `opencode debug config` to see why.",
      );
    }
    if (typeof servers !== "object" || servers === null)
      throw new Error("OpenCode did not list its MCP servers, so dohc did not start it.");
    return servers as Record<string, unknown>;
  }

  function signalOwnedProcess(processHandle: RunnerProcess, signal: NodeJS.Signals): void {
    if (processHandle.hasExited() || !validPid(processHandle.pid)) return;
    if (platform === "win32") {
      processHandle.stop?.(signal);
      return;
    }
    try {
      (options.killProcessGroup ?? ((pid, nextSignal) => process.kill(pid, nextSignal)))(
        -processHandle.pid,
        signal,
      );
    } catch (error) {
      reportError(error);
    }
  }

  function terminateWithEscalation(
    processHandle: RunnerProcess,
    existing: ReturnType<typeof setTimeout> | null,
  ): ReturnType<typeof setTimeout> | null {
    if (existing || processHandle.hasExited()) return existing;
    signalOwnedProcess(processHandle, "SIGTERM");
    return setTimeout(() => {
      if (!processHandle.hasExited()) signalOwnedProcess(processHandle, "SIGKILL");
    }, RUNNER_KILL_GRACE_MS);
  }

  function terminateForAppQuit(processHandle: RunnerProcess): Promise<void> {
    if (processHandle.hasExited()) return Promise.resolve();
    signalOwnedProcess(processHandle, "SIGTERM");
    return new Promise<void>((resolveTermination) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(escalation);
        resolveTermination();
      };
      const escalation = setTimeout(() => {
        if (!processHandle.hasExited()) {
          signalOwnedProcess(processHandle, "SIGKILL");
        }
        finish();
      }, APP_QUIT_KILL_GRACE_MS);
      processHandle.onExit(() => finish());
    });
  }

  return { spawnConfiguredRunner, terminateWithEscalation, terminateForAppQuit };
}
