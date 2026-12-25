import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { agentProfileArguments } from "./agentToolCatalog";
import { AgentModelId } from "./agentModels";
import type { AgentToolDriver, ToolRun } from "./agentToolDriver";
import { runsDohcMcp } from "./ownerDohcServers";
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

function promptText(entry: unknown): string | null {
  if (field(entry, "type") !== "user" || field(entry, "isMeta") === true) return null;
  const content = field(field(entry, "message"), "content");
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => (field(part, "type") === "text" ? field(part, "text") : ""))
            .join(" ")
        : "";
  // Commands and their output arrive as tagged text, not as the person's words.
  return text.trim() === "" || text.trimStart().startsWith("<") ? null : text;
}

// Claude Code names a project's folder from its path, with each other
// character as "-". Two paths can share a name, so the conversation's own
// recorded folder decides.
async function claudeThread(
  path: string,
  forms: Set<string>,
  startedInTool: boolean,
): Promise<ToolThread | null> {
  const id = path.slice(-42, -6);
  const [{ head, tail }, info] = await Promise.all([edges(path, true), stat(path)]);
  // Each record names the folder, so a first message too long for the head
  // leaves later ones that do.
  const first = [...head, ...tail].find((entry) => typeof field(entry, "cwd") === "string");
  if (!first || !(await inFolder(forms, field(first, "cwd") as string))) return null;
  if (startedInTool && field(first, "entrypoint") !== "cli") return null;
  let title: string | null = null;
  for (const entry of [...head, ...tail]) {
    const named = field(entry, "customTitle") ?? field(entry, "aiTitle");
    if (typeof named === "string" && named.trim()) title = named;
  }
  title ??= head.map(promptText).find((text) => text !== null) ?? null;
  return {
    id,
    title: oneLine(title ?? info.mtime.toLocaleString()),
    updatedAt: info.mtime.toISOString(),
  };
}

// Claude Code lowercases nothing, so the folder name keeps the path's case.
async function claudeProjectFolders(home: string, rootPath: string): Promise<string[]> {
  const names = new Set<string>();
  for (const path of [resolve(rootPath), await realpath(rootPath).catch(() => null)]) {
    if (path)
      names.add(
        join(home, "projects", path.replace(/[\\/]+$/u, "").replace(/[^a-zA-Z0-9]/gu, "-")),
      );
  }
  return [...names];
}

async function claudeFiles(
  home: string,
  rootPath: string,
): Promise<{ path: string; mtime: number }[]> {
  const files = await Promise.all(
    (await claudeProjectFolders(home, rootPath)).map(async (folder) => {
      const names = await readdir(folder).catch(() => [] as string[]);
      return Promise.all(
        names
          .filter((name) => name.endsWith(".jsonl") && UUID.test(name.slice(0, -6)))
          .map(async (name) => {
            const path = join(folder, name);
            const info = await stat(path).catch(() => null);
            return info?.isFile() ? [{ path, mtime: info.mtimeMs }] : [];
          }),
      ).then((each) => each.flat());
    }),
  );
  return files.flat().sort((a, b) => b.mtime - a.mtime);
}

// A folder's path as given and with its links resolved, in lower case so
// any spelling of it matches.
function folderPaths(folder: string): string[] {
  const paths = [resolve(folder)];
  try {
    paths.push(realpathSync.native(folder));
  } catch {
    // A folder that's gone matches only as given.
  }
  return paths.map((path) => path.toLowerCase());
}

// A Room's run uses only the run's own dohc server, so it is denied the tools
// of the person's servers, for every folder or for this one, that run
// dohc's MCP server.
function ownerDohcTools(run: ToolRun): string[] {
  const dir = run.env.CLAUDE_CONFIG_DIR;
  const path = join(dir && isAbsolute(dir) ? dir : homedir(), ".claude.json");
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  const here = folderPaths(run.rootPath);
  const projects = Object.entries((field(config, "projects") as object | undefined) ?? {});
  return [
    field(config, "mcpServers"),
    ...projects.flatMap(([folder, project]) =>
      folderPaths(folder).some((path) => here.includes(path)) ? [field(project, "mcpServers")] : [],
    ),
  ].flatMap((servers) =>
    Object.entries((servers as object | undefined) ?? {}).flatMap(([name, entry]) =>
      name !== "dohc" && runsDohcMcp(entry) ? [`mcp__${name.replace(/[^\w-]/gu, "_")}`] : [],
    ),
  );
}

// --restricted ignores user settings. Keep the model, but never copy the
// person's settings or fall back to a different provider without telling them.
export function privateClaudeModel(run: Pick<ToolRun, "env" | "model">) {
  const home = toolHome({ env: run.env }, "CLAUDE_CONFIG_DIR", ".claude");
  const incompatible = () =>
    Error(
      "Private questions cannot keep this Claude Code provider configuration. Choose another agent in Settings.",
    );
  if (!home) throw incompatible();
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return run.model;
    throw incompatible();
  }
  if (
    !settings ||
    typeof settings !== "object" ||
    Array.isArray(settings) ||
    Object.keys(settings).some((key) =>
      /^(apiKeyHelper|forceLogin|aws|gcp|provider)/iu.test(key),
    ) ||
    Object.keys(field(settings, "env") ?? {}).some((key) =>
      /^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_|GOOGLE_|VERTEX_)/iu.test(key),
    )
  )
    throw incompatible();
  const model = run.model ?? run.env.ANTHROPIC_MODEL ?? field(settings, "model");
  if (model === undefined) return;
  const parsed = AgentModelId.safeParse(model);
  if (!parsed.success) throw incompatible();
  return parsed.data;
}

export const claudeCodeDriver: AgentToolDriver = {
  // Claude Code starts dohc's MCP server in the workspace, from a config file beside the run's log.
  async launch(run) {
    const configPath = `${run.logPath}.mcp.json`;
    const { command, args } = run.server;
    writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { dohc: { type: "stdio", command, args } } }),
      { mode: 0o600 },
    );
    return {
      args: agentProfileArguments(
        run.profile,
        [
          "--mcp-config",
          configPath,
          ...(run.room ? ownerDohcTools(run) : []).flatMap((tool) => ["--disallowedTools", tool]),
        ],
        run.readOnly,
        run.shell,
        run.memory,
        run.privateAsk ? privateClaudeModel(run) : run.model,
        run.privateAsk,
        run.copies?.folder,
      ),
      env: run.env,
    };
  },

  async listThreads(rootPath, stores, options) {
    const forms = await folderForms(rootPath);
    const home = toolHome(stores, "CLAUDE_CONFIG_DIR", ".claude");
    if (home === null) return { threads: [], limit: null };
    const keep = listed(options);
    const found: ToolThread[] = [];
    for (const { path } of await claudeFiles(home, rootPath)) {
      if (found.length >= SHOWN) break;
      const thread = await claudeThread(path, forms, true).catch(() => null);
      if (keep(thread)) found.push(thread);
    }
    return { threads: found, limit: null };
  },

  async findThread(rootPath, id, stores, startedInTool) {
    if (!UUID.test(id)) return null;
    const home = toolHome(stores, "CLAUDE_CONFIG_DIR", ".claude");
    if (home === null) return null;
    const forms = await folderForms(rootPath);
    for (const folder of await claudeProjectFolders(home, rootPath)) {
      const thread = await claudeThread(join(folder, `${id}.jsonl`), forms, startedInTool).catch(
        () => null,
      );
      if (thread) return thread;
    }
    return null;
  },
};
