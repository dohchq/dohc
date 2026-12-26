import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveSpawnCommand } from "../process/windowsSpawn";
import { agentProfileArguments } from "./agentToolCatalog";
import type { AgentToolDriver } from "./agentToolDriver";
import {
  edges,
  field,
  folderForms,
  inFolder,
  listed,
  oneLine,
  SHOWN,
  toolHome,
  UUID,
  type ToolThread,
} from "./agentToolThreads";
import {
  codexConfigFiles,
  codexProfileName,
  codexRequirementsRefuseReadOnly,
  codexRunConfig,
} from "./codexRunConfig";
import { CODEX_RUN_NAME } from "./codexTool";

// Codex files its conversations by day, not by folder, so a list reads at
// most this many of the newest.
const CODEX_SCANNED = 400;

// A TOML string for a Codex config value. A literal string needs no escapes
// and no double quote, which a cmd.exe command line cannot carry. Its
// multi-line form can hold an apostrophe, as in C:\Users\O'Brien.
function tomlString(value: string): string {
  if (/\p{Cc}|'''/u.test(value)) return JSON.stringify(value).replace(/\u007f/gu, "\\u007f");
  return value.includes("'") ? `'''${value}'''` : `'${value}'`;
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

// Codex's day folders, newest first.
async function codexDays(home: string): Promise<string[]> {
  const days: string[] = [];
  const numbered = async (path: string) =>
    (await readdir(path).catch(() => [] as string[]))
      .filter((name) => /^\d+$/u.test(name))
      .sort((a, b) => Number(b) - Number(a));
  const sessions = join(home, "sessions");
  for (const year of await numbered(sessions))
    for (const month of await numbered(join(sessions, year)))
      for (const day of await numbered(join(sessions, year, month)))
        days.push(join(sessions, year, month, day));
  return days;
}

const codexFileId = (name: string) =>
  /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/u.exec(
    name,
  )?.[1];

async function codexNames(home: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const text = await readFile(join(home, "session_index.jsonl"), "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    try {
      const entry = JSON.parse(line) as unknown;
      const id = field(entry, "id");
      const name = field(entry, "thread_name");
      if (typeof id === "string" && typeof name === "string" && name.trim()) names.set(id, name);
    } catch {}
  }
  return names;
}

// A Codex conversation started in this folder, which keeps no other folder
// it may write in. A run that resumes one gets back the folders it began with.
async function codexThread(
  path: string,
  id: string,
  forms: Set<string>,
  startedInTool: boolean,
  names: Map<string, string>,
): Promise<ToolThread | null> {
  const [{ head }, info] = await Promise.all([edges(path, false), stat(path)]);
  const meta = field(head[0], "payload");
  if (field(head[0], "type") !== "session_meta" || field(meta, "id") !== id) return null;
  const cwd = field(meta, "cwd");
  const roots = field(meta, "runtime_workspace_roots") ?? [];
  if (typeof cwd !== "string" || !(await inFolder(forms, cwd))) return null;
  if (!Array.isArray(roots)) return null;
  for (const root of roots)
    if (typeof root !== "string" || !(await inFolder(forms, root))) return null;
  if (
    startedInTool &&
    (field(meta, "source") !== "cli" || field(meta, "thread_source") === "subagent")
  )
    return null;
  return {
    id,
    title: oneLine(names.get(id) ?? info.mtime.toLocaleString()),
    updatedAt: info.mtime.toISOString(),
  };
}

export const codexDriver: AgentToolDriver = {
  // Codex starts dohc's MCP server in cli-bin, from --config pairs.
  async launch(run) {
    const { env, platform, rootPath, readOnly } = run;
    // An npm-installed Codex starts behind cmd.exe, which can't carry double quotes.
    const behindCmd =
      resolveSpawnCommand(run.profile.executable, [], { env, platform, cwd: rootPath })
        .windowsVerbatimArguments === true;
    const files = run.codexConfigFiles
      ? run.codexConfigFiles()
      : codexConfigFiles(process.env, platform);
    const { command, args: serverArgs, cliBin } = run.server;
    const runArguments = [
      ...[
        `mcp_servers.${CODEX_RUN_NAME}.command=${tomlString(command)}`,
        `mcp_servers.${CODEX_RUN_NAME}.args=[${serverArgs.map(tomlString).join(",")}]`,
        `mcp_servers.${CODEX_RUN_NAME}.cwd=${tomlString(cliBin)}`,
        `mcp_servers.${CODEX_RUN_NAME}.required=true`,
        // Codex passes an MCP server only the variables it names.
        `mcp_servers.${CODEX_RUN_NAME}.env_vars=['DOHC_RUN_SECRET']`,
        // approval_policy=never refuses a tool that would ask, so every dohc tool,
        // including one added later, is approved.
        `mcp_servers.${CODEX_RUN_NAME}.default_tools_approval_mode='approve'`,
      ].flatMap((entry) => ["--config", entry]),
      ...codexRunConfig({
        rootPath,
        runId: run.runId,
        platform,
        files,
        behindCmd,
        readOnly,
        replyOnly: readOnly,
        room: run.room === true,
        copies: run.copies,
        profile: readOnly ? undefined : codexProfileName(run.profile.arguments ?? []),
      }),
    ];
    const args = agentProfileArguments(
      run.profile,
      runArguments,
      readOnly,
      run.shell,
      run.memory,
      run.model,
    );
    // An apostrophe in the folder's path puts double quotes in a Codex run's
    // trust entry (codexRunConfig.ts).
    if (behindCmd && args.some((arg) => arg.includes('"'))) {
      throw new Error(
        "Codex cannot start here because this folder's path has an apostrophe and Codex was installed with npm. Rename the folder, or install Codex with OpenAI's installer.",
      );
    }
    if (!readOnly) return { args, env };
    return {
      args,
      env,
      // Asks Codex, with the run's own configuration and features, which MCP
      // servers it would start. It reads the same CODEX_HOME and makes no model call.
      async confirm() {
        if (codexRequirementsRefuseReadOnly(files, platform)) {
          throw new Error(
            "Your organization's Codex settings do not allow automations to start this agent.",
          );
        }
        const enabled = enabledCodexServers(
          await run.check(
            ["mcp", "list", "--json", ...runArguments],
            env,
            "Codex could not list its MCP servers, so dohc did not start it. Run `codex mcp list` to see why.",
          ),
        );
        if (enabled === null || !enabled.includes(CODEX_RUN_NAME)) {
          throw new Error("Codex did not list dohc's MCP server, so dohc did not start it.");
        }
        const others = enabled.filter((name) => name !== CODEX_RUN_NAME);
        if (others.length > 0) {
          throw new Error(
            `Codex would also start ${others.map((name) => `\`${name}\``).join(", ")}, so dohc did not start it. dohc turns off only the MCP servers named in your Codex config.toml.`,
          );
        }
        return env;
      },
    };
  },

  async listThreads(rootPath, stores, options) {
    const forms = await folderForms(rootPath);
    const wanted = options.titleContains?.toLowerCase();
    const home = toolHome(stores, "CODEX_HOME", ".codex");
    if (home === null) return { threads: [], limit: null };
    const keep = listed(options);
    const found: ToolThread[] = [];
    const names = await codexNames(home);
    let scanned = 0;
    for (const day of await codexDays(home)) {
      const files = (await readdir(day).catch(() => [] as string[])).sort().reverse();
      for (const name of files) {
        const id = codexFileId(name);
        if (!id) continue;
        // A search reads only the conversations its title matches, so it reaches
        // past the limit.
        if (wanted && !names.get(id)?.toLowerCase().includes(wanted)) continue;
        if (found.length >= SHOWN) return { threads: found, limit: null };
        if (!wanted && scanned >= CODEX_SCANNED) return { threads: found, limit: CODEX_SCANNED };
        scanned += 1;
        const thread = await codexThread(join(day, name), id, forms, true, names).catch(() => null);
        if (keep(thread)) found.push(thread);
      }
    }
    return { threads: found, limit: null };
  },

  async findThread(rootPath, id, stores, startedInTool) {
    if (!UUID.test(id)) return null;
    const home = toolHome(stores, "CODEX_HOME", ".codex");
    if (home === null) return null;
    const forms = await folderForms(rootPath);
    const names = await codexNames(home);
    for (const day of await codexDays(home)) {
      const name = (await readdir(day).catch(() => [] as string[])).find(
        (each) => codexFileId(each) === id,
      );
      if (name)
        return codexThread(join(day, name), id, forms, startedInTool, names).catch(() => null);
    }
    return null;
  },
};
