import { realpath as realpathCallback } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ToolSessionId, type ProfileTool } from "./agentToolCatalog";

// Claude Code's, Codex's and OpenCode's conversations in one workspace folder,
// read from each tool's own store on this computer. No tool documents its
// store, so this can break when a tool changes it (ADR 0015).

export type AgentTool = ProfileTool;
export type ToolThread = { id: string; title: string; updatedAt: string };
// `limit` is how many Codex conversations the list read before it stopped, or
// null when it read every one it needed.
export type ToolThreadList = { threads: ToolThread[]; limit: number | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHOWN = 50;
// Codex files its conversations by day, not by folder, so a list reads at
// most this many of the newest.
const CODEX_SCANNED = 400;
const EDGE_BYTES = 64 * 1024;
const MAX_TITLE = 200;

export interface ToolStores {
  env: NodeJS.ProcessEnv;
  home?: string;
}

// The tool's own folder, as its runs find it. Null when the variable is
// relative, because the tool resolves it against the workspace.
function toolHome(tool: "claude" | "codex", stores: ToolStores): string | null {
  const name = tool === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const set = stores.env[name];
  if (set) return isAbsolute(set) ? set : null;
  return join(stores.home ?? homedir(), `.${tool}`);
}

const folded = (path: string) => {
  const plain = resolve(path).replace(/[\\/]+$/u, "");
  return process.platform === "win32" ? plain.toLowerCase() : plain;
};

const realpathNative = promisify(realpathCallback.native);

// A folder as typed, and as the file system names it, which on macOS can
// differ in case from what was typed.
async function folderForms(path: string): Promise<Set<string>> {
  const forms = new Set([folded(path)]);
  await realpathNative(path).then(
    (real) => forms.add(folded(real)),
    () => undefined,
  );
  return forms;
}

async function inFolder(forms: Set<string>, path: string): Promise<boolean> {
  for (const form of await folderForms(path)) if (forms.has(form)) return true;
  return false;
}

const oneLine = (text: string) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
};

// The first and, with `withTail`, the last part of a file, as whole JSON lines.
async function edges(
  path: string,
  withTail: boolean,
): Promise<{ head: unknown[]; tail: unknown[]; size: number }> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const read = async (at: number) => {
      const buffer = Buffer.alloc(Math.min(EDGE_BYTES, size - at));
      await file.read(buffer, 0, buffer.length, at);
      return buffer.toString("utf8");
    };
    const lines = (text: string, dropFirst: boolean, dropLast: boolean) => {
      const parts = text.split("\n");
      return parts.slice(dropFirst ? 1 : 0, dropLast ? -1 : undefined).flatMap((line) => {
        try {
          return [JSON.parse(line) as unknown];
        } catch {
          return [];
        }
      });
    };
    const head = lines(await read(0), false, size > EDGE_BYTES);
    const tail =
      withTail && size > EDGE_BYTES ? lines(await read(size - EDGE_BYTES), true, false) : [];
    return { head, tail, size };
  } finally {
    await file.close();
  }
}

const field = (entry: unknown, key: string): unknown =>
  typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)[key] : undefined;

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

// OpenCode's database, as its runs find it. Null when it keeps none, or
// when a relative path would be read from the workspace.
function openCodeDatabase(stores: ToolStores): string | null {
  const { OPENCODE_DB: set, XDG_DATA_HOME: dataHome } = stores.env;
  if (set === ":memory:" || (dataHome && !isAbsolute(dataHome))) return null;
  const data = join(dataHome || join(stores.home ?? homedir(), ".local", "share"), "opencode");
  return set ? (isAbsolute(set) ? set : join(data, set)) : join(data, "opencode.db");
}

const OPENCODE_DEFAULT_TITLE = /^New session - \d{4}-/u;

// OpenCode's conversations in this folder, newest first, or the one with `id`.
// A conversation started in OpenCode's own window keeps no rules of its own,
// unlike one `opencode run` or another host such as T3 Code started, and is
// on this computer rather than in a workspace OpenCode syncs.
function openCodeThreads(
  stores: ToolStores,
  forms: Set<string>,
  startedInTool: boolean,
  id?: string,
): ToolThread[] {
  const path = openCodeDatabase(stores);
  if (path === null) return [];
  let rows: Record<string, unknown>[];
  try {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
    try {
      rows = db
        .prepare(
          `SELECT id, title, directory, time_updated, permission, workspace_id FROM session
           WHERE parent_id IS NULL AND time_archived IS NULL ${id ? "AND id = ?" : ""}
           ORDER BY time_updated DESC`,
        )
        .all(...(id ? [id] : []));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
  return rows.flatMap((row) => {
    if (
      !ToolSessionId.safeParse(row.id).success ||
      typeof row.directory !== "string" ||
      !row.directory ||
      typeof row.time_updated !== "number" ||
      !forms.has(folded(row.directory)) ||
      (startedInTool && (row.permission !== null || row.workspace_id !== null))
    )
      return [];
    const updated = new Date(row.time_updated);
    const title =
      typeof row.title === "string" && row.title.trim() && !OPENCODE_DEFAULT_TITLE.test(row.title)
        ? row.title
        : updated.toLocaleString();
    return [{ id: row.id as string, title: oneLine(title), updatedAt: updated.toISOString() }];
  });
}

/**
 * The conversations a person started in the tool's own window in this
 * folder, newest first. Those another host runs, such as T3 Code, and those
 * dohc's own runs made, are left out, and so are the ids in `held`.
 */
export async function listToolThreads(
  tool: AgentTool,
  rootPath: string,
  stores: ToolStores,
  options: { titleContains?: string; held: ReadonlySet<string> },
): Promise<ToolThreadList> {
  const forms = await folderForms(rootPath);
  const wanted = options.titleContains?.toLowerCase();
  if (tool === "opencode") {
    const threads = openCodeThreads(stores, forms, true).filter(
      (thread) =>
        !options.held.has(thread.id) && (!wanted || thread.title.toLowerCase().includes(wanted)),
    );
    return { threads: threads.slice(0, SHOWN), limit: null };
  }
  const home = toolHome(tool, stores);
  if (home === null) return { threads: [], limit: null };
  const found: ToolThread[] = [];
  const keep = (thread: ToolThread | null) => {
    if (
      thread &&
      !options.held.has(thread.id) &&
      (!wanted || thread.title.toLowerCase().includes(wanted))
    )
      found.push(thread);
  };
  if (tool === "claude") {
    for (const { path } of await claudeFiles(home, rootPath)) {
      if (found.length >= SHOWN) break;
      keep(await claudeThread(path, forms, true).catch(() => null));
    }
    return { threads: found, limit: null };
  }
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
      keep(await codexThread(join(day, name), id, forms, true, names).catch(() => null));
    }
  }
  return { threads: found, limit: null };
}

/**
 * One conversation in this folder by its id, or null when the tool has none.
 * With `startedInTool`, only one `listToolThreads` would list.
 */
export async function findToolThread(
  tool: AgentTool,
  rootPath: string,
  id: string,
  stores: ToolStores,
  startedInTool: boolean,
): Promise<ToolThread | null> {
  if (tool === "opencode")
    return id.startsWith("ses_")
      ? (openCodeThreads(stores, await folderForms(rootPath), startedInTool, id)[0] ?? null)
      : null;
  if (!UUID.test(id)) return null;
  const home = toolHome(tool, stores);
  if (home === null) return null;
  const forms = await folderForms(rootPath);
  if (tool === "claude") {
    for (const folder of await claudeProjectFolders(home, rootPath)) {
      const thread = await claudeThread(join(folder, `${id}.jsonl`), forms, startedInTool).catch(
        () => null,
      );
      if (thread) return thread;
    }
    return null;
  }
  const names = await codexNames(home);
  for (const day of await codexDays(home)) {
    const name = (await readdir(day).catch(() => [] as string[])).find(
      (each) => codexFileId(each) === id,
    );
    if (name)
      return codexThread(join(day, name), id, forms, startedInTool, names).catch(() => null);
  }
  return null;
}
