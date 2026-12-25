import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  mkdirSync,
  openSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { killChildTreeWin32, resolveSpawnCommand } from "../process/windowsSpawn";
import { MAX_ADMISSION_BYTES, ownerEnvironment, type WindowsProbeOwner } from "./agentProbeProcess";
import {
  ownFlagsProblem,
  profileTool,
  tokenizeRunnerCommand,
  type AgentLaunchProfile,
} from "./agentToolCatalog";
import { agentToolDriver, type ToolLaunch } from "./agentToolDriver";
import type { MemoryTurn } from "./agentMemory";
import { resolveDohcNodeExecutable } from "./dohcNodeExecutable";
import type { CodexConfigFiles } from "./codexRunConfig";
import { spawnRunnerGroup } from "./runnerGroup";
import type { RunCopies } from "../workspaces/privateCopies";

export const RUNNER_KILL_GRACE_MS = 10_000;

// The dohc MCP tools a profile's run gets: every tool dohc-mcp offers a local
// workspace, or only the reply tool. A reply-only run also gets none of the
// agent's own tools that write (claudeCodeTool.ts, codexRunConfig.ts,
// openCodeDriver.ts).
export type RunDohcTools =
  | "all"
  | "reply"
  | { ask: string; access: "owner" | "view" | "comment" | "edit"; allowEdits: boolean };

export const APP_QUIT_KILL_GRACE_MS = 1_500;

export interface RunnerProcess {
  readonly stdout?: ChildProcess["stdout"];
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
  stdio: ["pipe", number, number] | ["pipe", "pipe", "ignore"];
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
  reportError: (error: unknown) => void,
): RunnerProcess {
  const spawnOptions: SpawnOptions = {
    cwd: options.cwd,
    env: options.env,
    detached: options.detached,
    stdio: options.stdio,
    windowsHide: options.windowsHide,
    ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  };
  const child = spawnRunnerGroup(command, args, spawnOptions, reportError);
  // A runner that exits before reading its prompt breaks this pipe. That is
  // the runner's outcome, reported through its exit code and log, not a
  // dispatch-time crash.
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(options.input);
  return runnerProcess(child);
}

function runnerProcess(child: ChildProcess, stop?: RunnerProcess["stop"]): RunnerProcess {
  return {
    stdout: child.stdout,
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
  const tools = input.dohcTools;
  return {
    command: join(input.cliBin, input.platform === "win32" ? "dohc-mcp.cmd" : "dohc-mcp"),
    args: [
      "--workspace",
      input.rootPath,
      "--home",
      input.stateDir,
      ...(input.dohcTools === "reply" ? ["--tool", "dohc_reply_to_chat"] : []),
      ...(typeof tools === "object"
        ? [
            "--private-ask",
            tools.ask,
            ...(tools.access === "owner" ? [] : ["--share-access", tools.access]),
            "--tool",
            "dohc_read_document",
            ...(tools.allowEdits && (tools.access === "owner" || tools.access === "edit")
              ? ["--tool", "dohc_edit_document"]
              : []),
            "--tool",
            tools.access !== "owner" ? "dohc_collection_access" : "dohc_dataset",
          ]
        : []),
    ],
  };
}

const AGENT_CHECK_TIMEOUT_MS = 15_000;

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

export function createChatRunnerProcess(
  options: ChatRunnerProcessOptions,
  reportError: (error: unknown) => void,
) {
  const platform = options.platform ?? process.platform;
  const spawnRunner: SpawnRunner =
    options.spawnRunner ??
    (platform === "win32"
      ? (command, args, spawnOptions) => spawnOwnedRunner(runOwner(), command, args, spawnOptions)
      : (command, args, spawnOptions) =>
          defaultSpawnRunner(command, args, spawnOptions, reportError));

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
      // A run proves itself with its run secret alone.
      DOHC_AGENT_SECRET: undefined,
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
    // True for automation-chained runs (depth > 0); false for owner runs and self-tests.
    chained?: boolean;
    // A Room's own run, which leaves out the person's own dohc MCP entries.
    room?: boolean;
    shell?: boolean;
    memory?: MemoryTurn;
    // Replaces the profile's own model for this run only.
    model?: string;
    // Where the run may work in its workspace's private copies.
    copies?: RunCopies;
    prompt: string;
    runSecret: string;
    // Throws unless the runner may still start, such as when the workspace
    // lost its trust. Nothing awaits between it and spawn.
    assertMayStart: () => void;
    beforePrivateAsk?: () => Promise<void>;
  }): Promise<RunnerProcess> {
    if (typeof input.dohcTools === "object") {
      if (input.profile?.tool !== "claude" && input.profile?.tool !== "codex")
        throw new Error("Choose Claude Code or Codex for this question.");
      mkdirSync(dirname(input.logPath), { recursive: true, mode: 0o700 });
      return startRunner(input, null);
    }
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
    logFd: number | null,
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
    const readOnly = input.dohcTools !== "all";
    const profile = input.profile;
    // What the tool adds: its refusals, environment, files, and arguments.
    const launch: ToolLaunch = profile
      ? await agentToolDriver(profile.tool).launch({
          profile,
          agentName: input.agentName,
          rootPath: input.rootPath,
          runId: input.runId,
          logPath: input.logPath,
          platform,
          readOnly,
          privateAsk: typeof input.dohcTools === "object",
          chained: input.chained === true,
          room: input.room === true,
          shell: input.shell === true,
          memory: readOnly ? undefined : input.memory,
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.copies === undefined ? {} : { copies: input.copies }),
          env: shared,
          server: {
            ...replyServer({
              dohcTools: input.dohcTools,
              cliBin,
              platform,
              rootPath: input.rootPath,
              stateDir: options.stateDir(),
            }),
            cliBin,
          },
          check: (args, env, failure) =>
            runCheck(profile.executable, args, env, input.rootPath, failure),
          codexConfigFiles: options.codexConfigFiles,
        })
      : { args: [], env: shared };
    const commandParts = profile
      ? [profile.executable, ...launch.args]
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
    let env = launch.env;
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
    if (launch.confirm) env = await launch.confirm();
    if (logFd !== null)
      try {
        const runtime: ReplyRuntimeAvailability =
          bundledNode !== null
            ? { source: "bundled", available: true }
            : { source: "path", available: runnerNodeAvailable(env, platform) };
        writeFileSync(`${input.logPath}.node`, `${JSON.stringify(runtime)}\n`, { mode: 0o600 });
      } catch {}
    if (input.beforePrivateAsk) await input.beforePrivateAsk();
    input.assertMayStart();
    launch.beforeSpawn?.();
    const child = spawnRunner(resolved.command, resolved.args, {
      cwd: input.rootPath,
      env,
      // Detached cmd.exe shims can leave their child waiting for stdin on Windows.
      // Windows cleanup uses taskkill; only POSIX needs a separate process group.
      detached: platform !== "win32",
      stdio: logFd === null ? ["pipe", "pipe", "ignore"] : ["pipe", logFd, logFd],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      input: input.prompt,
    });
    return child;
  }

  // Runs the profile's program once without a model call and returns its standard output.
  async function runCheck(
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    rootPath: string,
    failure: string,
  ): Promise<string> {
    const check = resolveSpawnCommand(executable, args, { env, platform, cwd: rootPath });
    try {
      return await (options.runCodexCheck ?? codexCheckWithTimeout(AGENT_CHECK_TIMEOUT_MS))(
        check.command,
        check.args,
        {
          cwd: rootPath,
          env,
          ...(check.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
      );
    } catch {
      throw new Error(failure);
    }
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

  // The run's process group ends when the run exits, before its slot frees, as
  // Windows's job ends it there.
  function endProcessGroup(processHandle: RunnerProcess): void {
    if (platform === "win32" || !validPid(processHandle.pid)) return;
    try {
      (options.killProcessGroup ?? ((pid, nextSignal) => process.kill(pid, nextSignal)))(
        -processHandle.pid,
        "SIGKILL",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") reportError(error);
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

  return { spawnConfiguredRunner, terminateWithEscalation, terminateForAppQuit, endProcessGroup };
}
