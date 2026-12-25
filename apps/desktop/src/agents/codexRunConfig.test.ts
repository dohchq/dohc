import { mkdir, writeFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import {
  type CodexConfigFiles,
  codexConfigFiles,
  codexProfileName,
  codexRequirementsRefuseReadOnly,
  codexRunConfig,
} from "./codexRunConfig";
import { createTestScratch } from "../workspaces/testTemp";

const SYSTEM = "C:\\ProgramData\\OpenAI\\Codex\\config.toml";
const USER = "C:\\Users\\Sam\\.codex\\config.toml";
const REQUIREMENTS = "C:\\ProgramData\\OpenAI\\Codex\\requirements.toml";
const NONE: CodexConfigFiles = { requirements: [], config: [], managedPreferences: [] };

function missing(path: string): never {
  throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
}

const WORKSPACE = "C:\\Users\\Sam\\dohc\\personal";
const OUTSIDE = ["C:\\other", "C:\\two words", "C:\\o'brien", "C:\\a\u007fb", "C:\\last"];

// A disk with these folders and every folder above them. A link at a path
// names another path, which the disk follows name by name. A `..` after a link
// applies to the link's target, as on Linux and macOS. Windows applies it as
// text, and no Windows case here has one. A hidden link is one that readlink
// doesn't report, such as a Windows junction to a volume path. An alias is
// another spelling of a folder, such as its letter case or short name. A share
// reaches the files of the local path it maps to, as their file ids show.
function disk(
  platform: NodeJS.Platform,
  folders: readonly string[],
  {
    aliases = {},
    shares = {},
    links = {},
    hidden = {},
  }: {
    aliases?: Record<string, string>;
    shares?: Record<string, string>;
    links?: Record<string, string>;
    hidden?: Record<string, string>;
  } = {},
) {
  const path = platform === "win32" ? win32 : posix;
  const known = new Set<string>();
  for (const folder of folders)
    for (let at = folder; !known.has(at); at = path.dirname(at)) known.add(at);
  const share = (value: string) => Object.keys(shares).find((prefix) => value.startsWith(prefix));
  const follow = (value: string, hops = { left: 40 }): string => {
    const { root } = path.parse(value);
    let at = root;
    for (const name of value.slice(root.length).split(platform === "win32" ? /[\\/]/u : /\//u)) {
      if (name === "" || name === ".") continue;
      at = name === ".." ? path.dirname(at) : path.join(at, name);
      const target = links[at] ?? hidden[at];
      if (target === undefined) continue;
      if (--hops.left < 0) throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
      at = follow(
        path.isAbsolute(target) ? target : `${path.dirname(at)}${path.sep}${target}`,
        hops,
      );
    }
    return at;
  };
  const realPath = (value: string): string => {
    const real = follow(aliases[value] ?? value);
    return known.has(real) || share(value) ? real : missing(value);
  };
  const fileId = (value: string): string => {
    const prefix = share(value);
    const local = prefix
      ? path.resolve(`${shares[prefix]!}${value.slice(prefix.length)}`)
      : realPath(value);
    return known.has(local) ? local : missing(value);
  };
  const readLink = (value: string): string | null => links[value] ?? null;
  const listFolder = (value: string): string[] =>
    [...known, ...Object.keys(links), ...Object.keys(hidden)]
      .filter((each) => each !== value && path.dirname(each) === value)
      .map((each) => path.basename(each));
  return {
    realPath,
    readLink,
    fileId,
    listFolder,
    env: {},
    home: platform === "win32" ? "C:\\Users\\Sam" : "/home/sam",
  };
}

// The run's entries on Windows, with the person's config files as given.
function windowsRun(
  files: Record<string, string> = {},
  paths: CodexConfigFiles | null = {
    requirements: [REQUIREMENTS],
    config: [SYSTEM, USER],
    managedPreferences: [],
  },
  folders = disk("win32", [WORKSPACE, ...OUTSIDE]),
): string[] {
  return codexRunConfig({
    rootPath: WORKSPACE,
    runId: "run_1",
    platform: "win32",
    files: paths,
    readConfig: (path) => files[path] ?? missing(path),
    ...folders,
  });
}

function entry(entries: string[], prefix: string): string | undefined {
  return entries.filter((_, index) => index % 2 === 1).find((value) => value.startsWith(prefix));
}

function filesystem(entries: string[]): Record<string, unknown> {
  const config = parse(entry(entries, "permissions.")!) as {
    permissions: Record<string, { filesystem: Record<string, string | Record<string, string>> }>;
  };
  return Object.values(config.permissions)[0]!.filesystem;
}

describe("a dohc Codex run", () => {
  it("keeps .dohc read-only under a profile named for the run, and doesn't trust the workspace", () => {
    const entries = windowsRun();
    const profile = entry(entries, "default_permissions=")!.slice("default_permissions=".length);
    expect(profile).toMatch(/^'dohc_run_[0-9a-f]{16}'$/u);
    expect(entries).toEqual([
      "--config",
      `permissions.${profile.slice(1, -1)}={extends=':workspace',filesystem={':workspace_roots'={'.dohc'='read'}}}`,
      "--config",
      `default_permissions=${profile}`,
      "--config",
      "projects={'c:\\users\\sam\\dohc\\personal'={trust_level='untrusted'},'\\\\?\\c:\\users\\sam\\dohc\\personal'={trust_level='untrusted'}}",
      "--config",
      "windows.sandbox='unelevated'",
    ]);
    const other = codexRunConfig({
      rootPath: "C:\\w",
      runId: "run_2",
      platform: "win32",
      files: NONE,
    });
    expect(entry(other, "default_permissions=")).not.toBe(`default_permissions=${profile}`);
  });

  it("lets a run write in its workspace's private copies, but not in the .dohc of one that is there", () => {
    const folder = "/home/sam/dohc-copies/Shop-1a2b3c4d";
    const run = (copies: string[], user = "") =>
      filesystem(
        codexRunConfig({
          rootPath: "/w",
          runId: "run_1",
          platform: "linux",
          files: { requirements: [], config: [USER], managedPreferences: [] },
          copies: { folder, copies },
          ...disk("linux", ["/w", folder]),
          readConfig: (path) => (path === USER ? user : missing(path)),
        }),
      );
    const rules = { ".": "write", "work/.dohc": "read", "try 2/.dohc": "read" };
    expect(run(["work", "try 2"])).toEqual({
      ":workspace_roots": { ".dohc": "read" },
      [folder]: rules,
    });
    // A folder the person already lets Codex write in keeps the closer rule.
    expect(
      run(["work", "try 2"], `[sandbox_workspace_write]\nwritable_roots = ['${folder}']\n`)[folder],
    ).toEqual(rules);
  });

  it("leaves the person's own dohc servers out of a Room's run and keeps their others", () => {
    const room = (user: string) =>
      codexRunConfig({
        rootPath: "/w",
        runId: "run_1",
        platform: "linux",
        files: { requirements: [], config: [USER], managedPreferences: [] },
        room: true,
        realPath: (path) => path,
        readConfig: (path) => (path === USER ? user : missing(path)),
      });
    const entries = room(
      "[mcp_servers.github]\ncommand = 'gh'\n[mcp_servers.mine]\ncommand = 'node'\nargs = ['/opt/dohc/cli-bin/dohc-mcp.mjs']\n[mcp_servers.secret]\ncommand = 'x'\nenv_vars = ['DOHC_AGENT_SECRET']\n[mcp_servers.dohc]\ncommand = 'dohc-mcp'\n",
    );
    expect(entries.filter((entry) => entry.includes(".enabled="))).toEqual([
      "mcp_servers.mine.enabled=false",
      "mcp_servers.secret.enabled=false",
      "mcp_servers.dohc.enabled=false",
    ]);
    // A server named dohc is off whatever it runs.
    expect(
      room("[mcp_servers.dohc]\ncommand = 'node'\nargs = ['other.js']\n").filter((entry) =>
        entry.includes(".enabled="),
      ),
    ).toEqual(["mcp_servers.dohc.enabled=false"]);
    expect(() => room("[mcp_servers.'my.dohc']\ncommand = 'dohc-mcp'\n")).toThrow(
      "dohc can't leave `my.dohc` out of a Room's run.",
    );
    // The run's own server has its own name, which no entry of the person's may take.
    expect(() => room("[mcp_servers.dohc-run]\ncommand = 'x'\n")).toThrow(
      "Your Codex config.toml names a server `dohc-run`",
    );
    // A config dohc can't read is one it can't check.
    expect(() => room("[mcp_servers.dohc\n")).toThrow("dohc can't read your Codex config.toml");
    expect(() =>
      codexRunConfig({
        rootPath: "/w",
        runId: "run_1",
        platform: "linux",
        files: null,
        room: true,
      }),
    ).toThrow("Set CODEX_HOME to a full folder path");
  });

  it("leaves the person's dohc servers out of a Room's run when their flags pick a profile", () => {
    const PROFILE = "/home/sam/.codex/work.config.toml";
    const room = (profile: string) =>
      codexRunConfig({
        rootPath: "/w",
        runId: "run_1",
        platform: "linux",
        files: {
          requirements: [],
          config: ["/home/sam/.codex/config.toml"],
          managedPreferences: [],
          codexHome: "/home/sam/.codex",
        },
        room: true,
        profile: codexProfileName(["--model", "m", "-p", "work"]),
        realPath: (path) => path,
        readConfig: (path) => (path === PROFILE ? profile : missing(path)),
      });
    expect(
      room("[mcp_servers.mine]\ncommand = 'dohc-mcp'\n").filter((entry) =>
        entry.includes(".enabled="),
      ),
    ).toEqual(["mcp_servers.mine.enabled=false"]);
    expect(() => room("[mcp_servers.mine\n")).toThrow(
      "dohc can't read your Codex config.toml or work.config.toml",
    );
    for (const flags of [["--profile", "work"], ["--profile=work"], ["-pwork"], ["-p=work"]])
      expect(codexProfileName(flags)).toBe("work");
    expect(codexProfileName(["--model", "m"])).toBeUndefined();
  });

  it("only reads the workspace when read-only, starts none of the person's own tools, and still doesn't trust the workspace", () => {
    const entries = codexRunConfig({
      rootPath: "C:\\Users\\Sam\\dohc\\personal",
      runId: "run_1",
      platform: "win32",
      files: { requirements: [], config: [SYSTEM, USER], managedPreferences: [] },
      readOnly: true,
      replyOnly: true,
      realPath: (path) => path,
      readConfig: (path) =>
        ({
          [SYSTEM]: "[mcp_servers.org-docs]\ncommand = 'docs'\n",
          [USER]:
            "notify = ['notifier']\napprovals_reviewer = 'auto_review'\n[mcp_servers.github]\ncommand = 'gh'\n[mcp_servers.org-docs]\nenabled = true\n[mcp_servers.dohc]\ncommand = 'old'\n",
        })[path] ?? missing(path),
    });
    const profile = entry(entries, "default_permissions=")!.slice("default_permissions=".length);
    expect(profile).toMatch(/^'dohc_run_[0-9a-f]{16}'$/u);
    expect(entries).toEqual([
      "--config",
      `permissions.${profile.slice(1, -1)}={filesystem={':workspace_roots'={'.'='read','.dohc'='deny'}}}`,
      "--config",
      `default_permissions=${profile}`,
      "--config",
      "mcp_servers.org-docs.enabled=false",
      "--config",
      "mcp_servers.github.enabled=false",
      "--config",
      "mcp_servers.dohc.enabled=false",
      "--config",
      "web_search='disabled'",
      "--config",
      "notify=[]",
      "--config",
      "agents.enabled=false",
      "--config",
      "approvals_reviewer='user'",
      "--config",
      "projects={'c:\\users\\sam\\dohc\\personal'={trust_level='untrusted'},'\\\\?\\c:\\users\\sam\\dohc\\personal'={trust_level='untrusted'}}",
      "--config",
      "windows.sandbox='unelevated'",
      "--config",
      "windows.allow_mxc=false",
      ...[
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
        "shell_tool",
        "unified_exec",
        "view_image",
      ].flatMap((feature) => ["--disable", feature]),
    ]);
  });

  it("refuses a read-only run where the system requirements or a Unix managed config would override it, or can't be read", () => {
    const refuses = (text: string | null, platform: NodeJS.Platform = "win32") =>
      codexRequirementsRefuseReadOnly(
        { requirements: [REQUIREMENTS], config: [SYSTEM, USER], managedPreferences: [] },
        platform,
        (path) => (path === REQUIREMENTS && text !== null ? text : missing(path)),
      );
    for (const platform of ["win32", "linux"] as const) {
      expect(refuses(null, platform)).toBe(false);
      expect(refuses("model = 'gpt-5'\n", platform)).toBe(false);
      expect(refuses("[features]\nshell_tool = false\ncode_mode_host = true\n", platform)).toBe(
        false,
      );
      // Codex swaps a profile the list leaves out for the required one.
      expect(
        refuses(
          "default_permissions = ':read-only'\n[allowed_permission_profiles]\n':read-only' = true\n",
          platform,
        ),
      ).toBe(true);
      // A required feature wins over --disable, under any name Codex reads.
      expect(refuses("[features]\nshell_tool = true\n", platform)).toBe(true);
      expect(refuses("[feature_requirements]\nview_image = true\n", platform)).toBe(true);
      expect(refuses("[features]\ncollab = true\n", platform)).toBe(true);
      // Codex fetches more requirements from a config server.
      expect(refuses("[config_server]\nurl = 'https://config.example'\n", platform)).toBe(true);
      // Codex swaps never for the first approval policy the list allows.
      expect(refuses("allowed_approval_policies = ['on-request', 'never']\n", platform)).toBe(
        false,
      );
      expect(refuses("allowed_approval_policies = ['on-request']\n", platform)).toBe(true);
      // Codex swaps the run's reviewer for one the requirements choose.
      expect(refuses("allowed_approvals_reviewers = ['user', 'auto_review']\n", platform)).toBe(
        false,
      );
      expect(refuses("allowed_approvals_reviewers = ['auto_review']\n", platform)).toBe(true);
      expect(refuses("[auto_review]\nrequired_on_models = []\n", platform)).toBe(false);
      expect(refuses("[auto_review]\nrequired_on_models = ['gpt-5']\n", platform)).toBe(true);
      expect(refuses("[windows\n", platform)).toBe(true);
    }
    expect(
      refuses("[windows]\nallowed_sandbox_implementations = ['elevated', 'unelevated']\n"),
    ).toBe(false);
    expect(refuses("[windows]\nallow_mxc = false\nrequire_mxc = false\n")).toBe(false);
    expect(refuses("[windows]\nallowed_sandbox_implementations = ['elevated']\n")).toBe(true);
    expect(refuses("[windows]\nallowed_sandbox_implementations = []\n")).toBe(true);
    expect(refuses("[windows]\nrequire_mxc = true\n")).toBe(true);
    expect(refuses("[windows]\nrequire_mxc = true\n", "linux")).toBe(false);
    expect(
      codexRequirementsRefuseReadOnly(
        { requirements: [REQUIREMENTS], config: [], managedPreferences: [] },
        "win32",
        () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        },
      ),
    ).toBe(true);
    expect(codexRequirementsRefuseReadOnly(null, "linux")).toBe(true);
    // A Unix managed config wins over every setting the run passes.
    const MANAGED = "/etc/codex/managed_config.toml";
    const managed = (text: string | null) =>
      codexRequirementsRefuseReadOnly(
        { requirements: [REQUIREMENTS], config: [SYSTEM, USER, MANAGED], managedPreferences: [] },
        "linux",
        (path) => (path === MANAGED && text !== null ? text : missing(path)),
      );
    expect(managed(null)).toBe(false);
    expect(managed("")).toBe(false);
    expect(managed("default_permissions = ':read-only'\n")).toBe(true);
    expect(managed("[features\n")).toBe(true);
  });

  it("drops writable folders that reach the workspace or .dohc by any name", () => {
    const dohc = `${WORKSPACE}\\.dohc`;
    const roots = [
      "C:\\Users\\Sam",
      WORKSPACE,
      `${WORKSPACE}\\notes`,
      dohc,
      `${dohc}\\engine`,
      `${WORKSPACE}\\notes\\..\\.DOHC\\engine`,
      `${WORKSPACE}/.dohc/./engine`,
      `\\\\?\\${dohc}\\engine`,
      `\\\\.\\${dohc}`,
      "//./C:/Users/Sam/dohc/personal/.dohc",
      "C:\\Users\\SAMSMI~1\\dohc\\personal\\.dohc\\engine",
      "C:\\junction",
      "\\\\localhost\\C$\\Users\\Sam\\dohc\\personal\\.dohc",
      "C:\\other",
    ];
    const folders = disk("win32", [`${WORKSPACE}\\notes`, `${dohc}\\engine`, "C:\\other"], {
      aliases: {
        [`${WORKSPACE}\\.DOHC\\engine`]: `${dohc}\\engine`,
        [`\\\\?\\${dohc}\\engine`]: `${dohc}\\engine`,
        [`\\\\.\\${dohc}`]: dohc,
        "C:\\Users\\SAMSMI~1\\dohc\\personal\\.dohc\\engine": `${dohc}\\engine`,
      },
      links: { "C:\\junction": `${dohc}\\engine` },
      shares: { "\\\\localhost\\C$\\": "C:\\" },
    });
    expect(
      filesystem(
        windowsRun(
          { [USER]: `[sandbox_workspace_write]\nwritable_roots = ${JSON.stringify(roots)}\n` },
          undefined,
          folders,
        ),
      ),
    ).toEqual({
      ":workspace_roots": { ".dohc": "read" },
      "C:\\other": "write",
    });
  });

  it("drops writable folders the run could swap for a link, and gives linked ones by their real paths", () => {
    const run = (roots: string[]) =>
      filesystem(
        codexRunConfig({
          rootPath: "/home/sam/ws",
          runId: "run_1",
          platform: "linux",
          files: {
            requirements: [],
            config: ["/home/sam/.codex/config.toml"],
            managedPreferences: [],
          },
          readConfig: () =>
            `[sandbox_workspace_write]\nwritable_roots = ${JSON.stringify(roots)}\n`,
          ...disk(
            "linux",
            [
              "/home/sam",
              "/data/ws/.dohc",
              "/data/notes",
              "/cache/build",
              "/srv/tmp/me/out",
              "/srv/elsewhere",
              "/srv/other/.dohc",
              "/tmp/out",
              "/var/tmp/out",
              "/opt/a/b",
              "/opt/c",
              "/data/ws/x/y",
            ],
            {
              links: {
                "/home/sam/ws": "/data/ws",
                "/home/sam/notes": "/data/notes",
                "/home/sam/dohc": "/data/ws/.dohc",
                "/data/ws/out": "/cache/build",
                "/opt/a/link": "/srv/elsewhere",
                // A link into the workspace, where an earlier run swapped the folder it names for a link into another workspace.
                "/home/sam/proj": "/data/ws/build",
                "/data/ws/build": "/srv/other/.dohc",
                "/opt/c/self": ".",
                // A link whose `..` comes after a link, where a run turned ws/cache into a
                // link deeper in the workspace and ws/lib into a link into another workspace.
                "/home/sam/up": "ws/cache/../../lib",
                "/data/ws/cache": "/data/ws/x/y",
                "/data/ws/lib": "/srv/other/.dohc",
              },
            },
          ),
          env: { TMPDIR: "/srv/tmp/me" },
        }),
      );
    const roots = [
      "/home/sam/notes",
      "/home/sam/dohc",
      "/data",
      "/home/sam/ws/out",
      "/srv/tmp/me/out",
      "/tmp/out",
      "/var/tmp/out",
      "/opt/a",
      "/opt/a/b",
      "/opt/a/link",
      "/home/sam/proj",
      "/home/sam/up",
    ];
    expect(run(roots)).toEqual({
      ":workspace_roots": { ".dohc": "read" },
      "/data/notes": "write",
      "/opt/a": "write",
    });
    expect(run([...roots, "/cache/build"])).toEqual({
      ":workspace_roots": { ".dohc": "read" },
      "/data/notes": "write",
      "/cache/build": "write",
      "/opt/a": "write",
    });
    expect(run(["/opt/c/self"])).toEqual({ ":workspace_roots": { ".dohc": "read" } });
    expect(run(["/opt/c/self", "/opt/c"])).toEqual({
      ":workspace_roots": { ".dohc": "read" },
      "/opt/c": "write",
    });
  });

  it("reads only the person's own config files, never the workspace's", async () => {
    const root = await createTestScratch("dohc-codex-run-config-");
    const workspace = join(root, "ws");
    const home = join(root, "home");
    await mkdir(join(workspace, ".codex"), { recursive: true });
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(workspace, ".codex", "config.toml"),
      "[sandbox_workspace_write]\nnetwork_access = true\nexclude_slash_tmp = true\n[windows]\nsandbox = 'elevated'\n",
    );
    const { platform } = process;
    const run = () =>
      codexRunConfig({
        rootPath: workspace,
        runId: "run_1",
        platform,
        files: codexConfigFiles({ ProgramData: join(root, "programdata") }, platform, home),
      });
    expect(run()).toEqual(
      codexRunConfig({ rootPath: workspace, runId: "run_1", platform, files: NONE }),
    );
    // Codex resolves a relative CODEX_HOME against the workspace.
    expect(codexConfigFiles({ CODEX_HOME: ".codex" }, platform, home)).toBeNull();
    await writeFile(
      join(home, ".codex", "config.toml"),
      "[sandbox_workspace_write]\nnetwork_access = true\n",
    );
    expect(entry(run(), "permissions.")).toContain("network={enabled=true}");
  });
});
