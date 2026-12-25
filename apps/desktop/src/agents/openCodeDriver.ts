import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { resolveSpawnCommand } from "../process/windowsSpawn";
import { agentProfileArguments, ToolSessionId } from "./agentToolCatalog";
import type { AgentToolDriver, ToolRun } from "./agentToolDriver";
import {
  folded,
  folderForms,
  listed,
  oneLine,
  SHOWN,
  type ToolStores,
  type ToolThread,
} from "./agentToolThreads";
import { OPENCODE_RUN_NAME } from "./openCodeTool";
import { runsDohcMcp } from "./ownerDohcServers";

const execFileAsync = promisify(execFile);
// As long as dohc waits for a tool's own checks before a run.
const GIT_TIMEOUT_MS = 15_000;

// OpenCode asks Git from the closest .git entry's parent, and uses the
// checkout Git reports as the base for its edit rules.
async function openCodeEdits(
  rootPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ checkout: string; folder: string } | null> {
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
      if (parent === folder) return null;
      folder = parent;
    }
    const { command } = resolveSpawnCommand(process.platform === "win32" ? "git.exe" : "git", [], {
      env,
    });
    if (process.platform === "win32" && !isAbsolute(command)) return null;
    const revParse = (...args: string[]) =>
      execFileAsync(command, ["-C", folder, "rev-parse", ...args], {
        env: { ...env, DOHC_RUN_SECRET: undefined },
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
      });
    const top = await revParse("--show-toplevel").then(
      ({ stdout }) => stdout.replace(/[\r\n]+$/u, ""),
      async (error: unknown) => {
        if (!(error instanceof Error && "code" in error && typeof error.code === "number"))
          throw error;
        await revParse("--git-dir", "--git-common-dir");
        return folder;
      },
    );
    if (!isAbsolute(top)) return null;
    const checkout = await realpath(top);
    const path = relative(checkout, root);
    return path === "" || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)
      ? null
      : { checkout, folder: path.split(sep).join("/") };
  } catch {
    return null;
  }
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

/**
 * What an OpenCode run reads from its environment: dohc's MCP server, and an
 * agent whose rules match a Claude Code run's. The run refuses anything that
 * would ask, so each rule allows or denies, and the last that matches wins.
 * The workspace folder's own instructions stay out, and the run refuses a
 * folder with OpenCode settings of its own (refuseOpenCodeSettings).
 * `others` names the person's own servers a reply-only run turns off.
 */
function openCodeRunEnvironment(
  run: ToolRun,
  edits: Awaited<ReturnType<typeof openCodeEdits>>,
  others?: readonly string[],
): NodeJS.ProcessEnv {
  const name = OPENCODE_RUN_NAME;
  const { readOnly, shell } = run;
  const { command, args, cliBin } = run.server;
  // Rules see a file outside the workspace by its folder, and an edit by its
  // path from the checkout's top, or in later versions by its full path.
  const copies = run.copies?.folder;
  const inCopies = (folder: string) => ({ [`${folder.split(sep).join("/")}/*/*`]: "allow" });
  const edit = {
    "*": edits ? "deny" : "allow",
    ...(edits ? { [`${edits.folder}/*`]: "allow" } : {}),
    ...(edits && copies
      ? { ...inCopies(relative(edits.checkout, copies)), ...inCopies(copies) }
      : {}),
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
      ...Object.fromEntries((others ?? []).map((other) => [other, { enabled: false }])),
      // Started in cli-bin, as Codex starts it, away from the workspace's programs.
      [name]: { type: "local", command: [command, ...args], cwd: cliBin, enabled: true },
    },
    // Language servers and formatters can start programs from the workspace.
    ...(readOnly || !shell ? { lsp: false, formatter: false } : {}),
    agent: {
      [name]: {
        mode: "primary",
        disable: false,
        permission: {
          "*": "deny",
          read: { "*": "allow", "mcp:*": "deny" },
          glob: "allow",
          grep: "allow",
          ...(copies && !readOnly
            ? { external_directory: { "*": "deny", ...inCopies(copies) } }
            : {}),
          ...(readOnly ? {} : { todowrite: "allow", edit, bash: shell ? "allow" : "deny" }),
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
    PWD: run.rootPath,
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

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

// Finds the outermost enclosing Git checkout or dohc workspace folder above
// `root` (skipping a dotfiles `.git` at `homedir()`, which is personal).
// Owner runs still refuse OpenCode settings inside any enclosing cloned repo
// or parent workspace, while exempting personal folders above them.
function untrustedAncestorLimit(root: string, home: string): string {
  let limit = root;
  for (let folder = dirname(root); ; folder = dirname(folder)) {
    const isHome = relative(home, folder) === "";
    if (pathExists(join(folder, ".dohc")) || (!isHome && pathExists(join(folder, ".git")))) {
      limit = folder;
    }
    if (dirname(folder) === folder) return limit;
  }
}

// Refuses a run while OpenCode would load project settings from the workspace
// folder itself or an untrusted ancestor (an enclosing Git checkout or parent
// dohc workspace). Automation-chained runs walk all ancestors up to the drive
// root; owner-initiated runs and self-tests stop at the outermost enclosing
// checkout or workspace so personal opencode.json* in parent directories don't
// block the run. OpenCode's installer keeps its own files in the home folder's
// .opencode, which is the person's, unless the workspace sits inside it.
function refuseOpenCodeSettings(rootPath: string, agentName: string, chained: boolean): void {
  const root = resolve(rootPath);
  const home = resolve(homedir());
  const installed = join(home, ".opencode");
  const insideInstalled = !relative(installed, root).startsWith("..");
  const stopAt = chained ? null : untrustedAncestorLimit(root, home);
  for (let folder = root; ; folder = dirname(folder)) {
    for (const name of OPENCODE_WORKSPACE_SETTINGS) {
      const path = join(folder, name);
      // relative() ignores letter case on Windows.
      if (relative(installed, path) === "" && !insideInstalled) continue;
      if (!pathExists(path)) continue;
      throw new Error(
        `dohc did not start ${agentName}. OpenCode would load \`${folder === root ? name : path}\` and the plugins it names. Move it to use OpenCode here.`,
      );
    }
    if ((stopAt !== null && folder === stopAt) || dirname(folder) === folder) return;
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

// The person's own MCP servers in OpenCode's settings for the run, which a
// reply-only run turns off by name, as OpenCode has no other way.
async function openCodeServers(
  run: ToolRun,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const failure =
    "OpenCode could not read its settings, so dohc did not start it. Run `opencode debug config` to see why.";
  const stdout = await run.check(["debug", "config"], env, failure);
  let servers: unknown;
  try {
    servers = (JSON.parse(stdout) as { mcp?: unknown }).mcp ?? {};
  } catch {
    throw new Error(failure);
  }
  if (typeof servers !== "object" || servers === null)
    throw new Error("OpenCode did not list its MCP servers, so dohc did not start it.");
  return servers as Record<string, unknown>;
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

export const openCodeDriver: AgentToolDriver = {
  // OpenCode gets dohc's MCP server and its rules through its environment.
  async launch(run) {
    const chained = run.chained ?? false;
    refuseOpenCodeSettings(run.rootPath, run.agentName, chained);
    const scrubbed = withoutRelativeOpenCodeConfig(run.env);
    const edits = run.readOnly ? null : await openCodeEdits(run.rootPath, scrubbed);
    const env = { ...scrubbed, ...openCodeRunEnvironment(run, edits) };
    // A reply-only run turns off all the person's servers; a Room's, their dohc ones.
    const turnsOff = run.readOnly ? () => true : run.room ? runsDohcMcp : null;
    return {
      args: agentProfileArguments(run.profile, [], run.readOnly, run.shell, run.memory, run.model),
      env,
      ...(turnsOff
        ? {
            async confirm() {
              const others = Object.entries(await openCodeServers(run, env)).flatMap(
                ([name, entry]) => (name !== OPENCODE_RUN_NAME && turnsOff(entry) ? [name] : []),
              );
              const confirmed = { ...env, ...openCodeRunEnvironment(run, edits, others) };
              // An organization's settings load after dohc's and can turn a server back on.
              const on = others.length
                ? Object.entries(await openCodeServers(run, confirmed)).find(
                    ([name, entry]) =>
                      others.includes(name) &&
                      (entry as { enabled?: unknown } | null)?.enabled !== false,
                  )
                : undefined;
              if (on)
                throw new Error(
                  `OpenCode would also start \`${on[0]}\`, so dohc did not start it. Your organization's OpenCode settings keep it on.`,
                );
              return confirmed;
            },
          }
        : {}),
      // Again, as close to the start as dohc can: sync may have added one since.
      // OpenCode reads them a moment later, so a narrow gap remains.
      beforeSpawn: () => refuseOpenCodeSettings(run.rootPath, run.agentName, chained),
    };
  },

  async listThreads(rootPath, stores, options) {
    const threads = openCodeThreads(stores, await folderForms(rootPath), true).filter(
      listed(options),
    );
    return { threads: threads.slice(0, SHOWN), limit: null };
  },

  async findThread(rootPath, id, stores, startedInTool) {
    return id.startsWith("ses_")
      ? (openCodeThreads(stores, await folderForms(rootPath), startedInTool, id)[0] ?? null)
      : null;
  },
};
