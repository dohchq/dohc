// Runs one sample: Claude Code, signed in as it already is on this machine, working in a
// temporary copy of the case's workspace with only the dohc MCP server connected.
//
// --restricted and --strict-mcp-config keep the person's own settings, instructions, plugins,
// and MCP servers out of the run, and confine the file tools to the temporary folder. The
// agent gets no shell.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  DatasetSnapshot,
  EvalCase,
  FrontendVerificationRecord,
  RecordedCall,
  RunRecord,
} from "./case";

// ToolSearch loads dohc's tools as they are needed, and the resource tools open its guides.
// People have all three, and without them a sample reads every tool and can open no guide.
const BUILT_IN_TOOLS =
  "Read,Glob,Grep,Edit,Write,ToolSearch,ListMcpResourcesTool,ReadMcpResourceTool";
const MCP_PREFIX = "mcp__dohc__";

export interface SampleUsage {
  /** What the tokens would cost at API prices, when the harness reports it. */
  costUsd?: number;
  inputTokens: number;
  outputTokens: number;
  turns: number;
  durationMs: number;
}

export interface SampleOutcome {
  /** Absent when the sample ended as an error. */
  run?: RunRecord;
  /** Why the sample cannot be graded: a harness failure, never an agent's mistake. */
  error?: string;
  usage: SampleUsage;
  harness?: string;
  refusals?: string[];
}

interface StreamEvent {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  claude_code_version?: string;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
  message?: { content?: unknown };
}

interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}

/** Reads Claude Code's stream-json output into the calls the agent made and its last text. */
export function readTranscript(lines: readonly string[]): {
  calls: RecordedCall[];
  text: string;
  finished: boolean;
  failed: string | undefined;
  usage: SampleUsage;
  /** Claude Code's version, from its first event. */
  harness: string | undefined;
} {
  const calls: (RecordedCall & { id: string })[] = [];
  let text = "";
  let finished = false;
  let failed: string | undefined;
  let harness: string | undefined;
  const usage: SampleUsage = {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    turns: 0,
    durationMs: 0,
  };
  for (const line of lines) {
    let event: StreamEvent;
    try {
      event = JSON.parse(line) as StreamEvent;
    } catch {
      continue;
    }
    const blocks = Array.isArray(event.message?.content)
      ? (event.message.content as ContentBlock[])
      : [];
    if (event.type === "system" && event.subtype === "init") {
      harness = event.claude_code_version ? `Claude Code ${event.claude_code_version}` : undefined;
    } else if (event.type === "assistant") {
      for (const block of blocks) {
        if (block.type !== "tool_use" || !block.id || !block.name) continue;
        const tool = block.name.startsWith(MCP_PREFIX)
          ? block.name.slice(MCP_PREFIX.length)
          : block.name;
        calls.push({ id: block.id, tool, args: block.input ?? {}, ok: true });
      }
    } else if (event.type === "user") {
      for (const block of blocks) {
        const call =
          block.type === "tool_result"
            ? calls.find((candidate) => candidate.id === block.tool_use_id)
            : undefined;
        if (call) call.ok = block.is_error !== true;
      }
    } else if (event.type === "result") {
      finished = true;
      text = event.result ?? "";
      if (event.is_error) failed = `Claude Code reported an error: ${text.slice(0, 300)}`;
      else if (event.subtype !== "success")
        failed = `Claude Code ended with ${event.subtype ?? "no result"}: ${text.slice(0, 300)}`;
      usage.costUsd = event.total_cost_usd ?? 0;
      usage.inputTokens =
        (event.usage?.input_tokens ?? 0) +
        (event.usage?.cache_creation_input_tokens ?? 0) +
        (event.usage?.cache_read_input_tokens ?? 0);
      usage.outputTokens = event.usage?.output_tokens ?? 0;
      usage.turns = event.num_turns ?? 0;
      usage.durationMs = event.duration_ms ?? 0;
    }
  }
  return {
    calls: calls.map(({ id: _id, ...call }) => call),
    text,
    finished,
    failed,
    usage,
    harness,
  };
}

/** Rewrites a built-in tool's absolute path as the workspace path a case names, such as `notes/plan.md`. */
export function workspacePaths(calls: readonly RecordedCall[], root: string): RecordedCall[] {
  // `relative` reads either separator and, on Windows, either letter case. A path that climbs
  // out of the root, such as a sibling folder whose name starts the same, is left alone.
  const inRoot = (value: unknown): string | undefined => {
    if (typeof value !== "string" || !isAbsolute(value)) return undefined;
    const path = relative(root, value);
    return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)
      ? undefined
      : path.split(sep).join("/");
  };
  return calls.map((call) => ({
    ...call,
    args: Object.fromEntries(
      Object.entries(call.args).map(([key, value]) => [key, inRoot(value) ?? value]),
    ),
  }));
}

/** Makes the workspace folder and writes the case's files into it. */
export async function seedWorkspace(
  root: string,
  evalCase: EvalCase,
  home?: string,
): Promise<void> {
  await mkdir(root, { recursive: true });
  for (const [path, content] of Object.entries(evalCase.files ?? {})) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  if (evalCase.workspaceId) {
    await mkdir(join(root, ".dohc"), { recursive: true });
    await writeFile(
      join(root, ".dohc", "manifest.json"),
      JSON.stringify({ workspaceId: evalCase.workspaceId, version: 1 }, null, 2) + "\n",
    );
    if (home) {
      await mkdir(home, { recursive: true });
      await writeFile(
        join(home, "dohc-workspaces.json"),
        JSON.stringify(
          {
            workspaces: [{ workspaceId: evalCase.workspaceId, rootPath: root, kind: "local" }],
          },
          null,
          2,
        ) + "\n",
      );
    }
  }
}

/** The workspace's files as a case names them. Leaves out hidden .dohc metadata. */
export async function workspaceFiles(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absolute = join(entry.parentPath, entry.name);
    const rel = relative(root, absolute).split(sep).join("/");
    if (rel === ".dohc" || rel.startsWith(".dohc/")) continue;
    files[rel] = await readFile(absolute, "utf8");
  }
  return files;
}

/** Raw-byte SHA-256 hashes of every workspace file outside .dohc, safe for binary files. */
export async function workspaceFileHashes(root: string): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absolute = join(entry.parentPath, entry.name);
    const rel = relative(root, absolute).split(sep).join("/");
    if (rel === ".dohc" || rel.startsWith(".dohc/")) continue;
    const bytes = await readFile(absolute);
    hashes.set(rel, createHash("sha256").update(bytes).digest("hex"));
  }
  return hashes;
}

/**
 * The environment of one sample. A run started from inside another agent session would inherit
 * that session's model route, sign-in token, and effort, and the sample would not be Claude
 * Code as a person runs it. Dropping these makes Claude Code use its own sign-in and defaults.
 */
export function sampleEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE|T3CODE_)/i.test(name)),
  );
}

/** The command line of one sample, for --dry-run and for the run itself. */
export function claudeArguments(input: {
  prompt: string;
  model: string;
  mcpConfigPath: string;
  skillPrompt?: string;
}): string[] {
  return [
    "-p",
    input.prompt,
    "--model",
    input.model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--restricted",
    "--strict-mcp-config",
    "--mcp-config",
    input.mcpConfigPath,
    "--tools",
    BUILT_IN_TOOLS,
    "--allowedTools",
    `mcp__dohc,${BUILT_IN_TOOLS}`,
    "--no-session-persistence",
    ...(input.skillPrompt ? ["--append-system-prompt", input.skillPrompt] : []),
  ];
}

/** Builds the shared stdio MCP server argv used by both Claude and Codex eval harnesses. */
export function evalServerArgs(input: {
  caseId: string;
  root: string;
  unansweredLog: string;
  home: string;
  writesLog?: string;
  snapshotsFile: string;
  verificationsFile: string;
}): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return [
    "--import",
    tsxLoader,
    join(here, "server.ts"),
    input.caseId,
    input.root,
    input.unansweredLog,
    input.home,
    input.writesLog ?? "",
    input.snapshotsFile,
    input.verificationsFile,
  ];
}

/** Reads an optional JSON record written by evals/server.ts. */
export async function readEvalJsonRecord<T>(
  filePath: string,
): Promise<Record<string, T> | undefined> {
  const raw = await readFile(filePath, "utf8").catch(() => "");
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as Record<string, T>;
  } catch {
    return undefined;
  }
}

export async function runClaudeSample(input: {
  evalCase: EvalCase;
  model: string;
  timeoutMs: number;
  keepSessionRoute: boolean;
  skillPrompt?: string;
}): Promise<SampleOutcome> {
  const sampleDir = await mkdtemp(join(tmpdir(), "dohc-eval-"));
  const root = join(sampleDir, "workspace");
  const home = join(sampleDir, "home");
  const unansweredLog = join(sampleDir, "unanswered.log");
  const snapshotsFile = join(sampleDir, "datasets.json");
  const verificationsFile = join(sampleDir, "verifications.json");
  const mcpConfigPath = join(sampleDir, "mcp.json");
  try {
    await seedWorkspace(root, input.evalCase, home);
    await writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          dohc: {
            command: process.execPath,
            args: evalServerArgs({
              caseId: input.evalCase.id,
              root,
              unansweredLog,
              home,
              snapshotsFile,
              verificationsFile,
            }),
          },
        },
      }),
    );

    const child = spawn(
      "claude",
      claudeArguments({
        prompt: input.evalCase.prompt,
        model: input.model,
        mcpConfigPath,
        ...(input.skillPrompt ? { skillPrompt: input.skillPrompt } : {}),
      }),
      {
        cwd: root,
        env: input.keepSessionRoute ? process.env : sampleEnvironment(process.env),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Windows does not end a process's children with it, and the MCP server is one.
      if (process.platform === "win32" && child.pid !== undefined)
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
      else child.kill("SIGKILL");
    }, input.timeoutMs);
    const spawnError = await new Promise<Error | undefined>((resolve) => {
      child.once("error", resolve);
      child.once("close", () => resolve(undefined));
    });
    clearTimeout(timer);

    const transcript = readTranscript(stdout.split("\n"));
    const unanswered = await readFile(unansweredLog, "utf8").catch(() => "");
    const error = spawnError
      ? `could not start claude: ${spawnError.message}`
      : timedOut
        ? `no answer within ${input.timeoutMs / 1000} s`
        : !transcript.finished
          ? `Claude Code printed no result: ${stderr.trim().slice(0, 300)}`
          : (transcript.failed ??
            (unanswered
              ? `the case lists no answer for: ${[...new Set(unanswered.trim().split("\n"))].join(", ")}`
              : undefined));
    const harness = transcript.harness ? { harness: transcript.harness } : {};
    if (error) return { error, usage: transcript.usage, ...harness };
    const datasetSnapshots = await readEvalJsonRecord<DatasetSnapshot>(snapshotsFile);
    const frontendVerifications =
      await readEvalJsonRecord<FrontendVerificationRecord>(verificationsFile);
    return {
      ...harness,
      run: {
        calls: workspacePaths(transcript.calls, root),
        text: transcript.text,
        files: await workspaceFiles(root),
        ...(datasetSnapshots ? { datasetSnapshots } : {}),
        ...(frontendVerifications ? { frontendVerifications } : {}),
      },
      usage: transcript.usage,
    };
  } finally {
    await rm(sampleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
