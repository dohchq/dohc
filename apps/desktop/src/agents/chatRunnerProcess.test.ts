import { execFileSync, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileOwner } from "../../scripts/stage-agent-probe.mjs";
import { createSuiteTestScratchSync, createTestScratch } from "../workspaces/testTemp";
import type { WindowsProbeOwner } from "./agentProbeProcess";
import {
  createChatRunnerProcess,
  readRunnerNodeAvailable,
  codexCheckWithTimeout,
  RUNNER_KILL_GRACE_MS,
  spawnOwnedRunner,
  type ChatRunnerProcessOptions,
  type RunDohcTools,
  type RunnerProcess,
  type RunnerSpawnOptions,
} from "./chatRunnerProcess";
import type { AgentLaunchProfile } from "./agentToolCatalog";
import { READ_ONLY_DISABLED_FEATURES, REPLY_ONLY_DISABLED_FEATURES } from "./codexRunConfig";
import { resolveSpawnCommand } from "../process/windowsSpawn";

const [bundledPlatform, bundledArch, nodeName] =
  process.platform === "win32"
    ? (["win32", "x64", "node.exe"] as const)
    : (["darwin", "arm64", "node"] as const);

// On Windows a real run starts under the owner dohc ships, so these runs use
// one built from its source, as the app's build does.
let windowsOwner: Promise<WindowsProbeOwner> | undefined;
function windowsRunOwner(): Promise<WindowsProbeOwner> {
  windowsOwner ??= (async () => {
    const root = createSuiteTestScratchSync("dohc-chat-runner-owner-");
    const executable = join(root, "agentProbeOwner.exe");
    await compileOwner(
      [fileURLToPath(new URL("./agentProbeOwner.cs", import.meta.url))],
      executable,
    );
    return {
      root,
      executable,
      relay: fileURLToPath(new URL("./agentProbeRelay.mjs", import.meta.url)),
      node: process.execPath,
    };
  })();
  return windowsOwner;
}

async function runnerFixture(
  platform: NodeJS.Platform,
  packaged = false,
  arch = "x64",
  overrides: Partial<ChatRunnerProcessOptions> = {},
) {
  const root = await createTestScratch("dohc-chat-runner-");
  const calls: { command: string; args: string[]; options: RunnerSpawnOptions }[] = [];
  const checks: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const runner = createChatRunnerProcess(
    {
      stateDir: () => join(root, "state"),
      appRoot: () => root,
      isPackaged: () => packaged,
      resourcesPath: () =>
        platform === "win32"
          ? join(root, "resources")
          : join(root, "resources")
              .replace(/^[a-z]:/iu, "")
              .replaceAll("\\", "/"),
      arch,
      platform,
      codexConfigFiles: () => ({ requirements: [], config: [], managedPreferences: [] }),
      runCodexCheck: async (command, args, options) => {
        checks.push({ command, args, cwd: options.cwd, env: options.env });
        return JSON.stringify([{ name: "dohc", enabled: true }]);
      },
      ...overrides,
      spawnRunner: (command, args, options) => {
        calls.push({ command, args, options });
        return {
          pid: 4_100,
          hasExited: () => false,
          onExit: () => undefined,
          onError: () => undefined,
        };
      },
    },
    () => undefined,
  );
  const spawn = (
    command: string,
    assertMayStart: () => void = () => undefined,
    profile?: AgentLaunchProfile,
    dohcTools: RunDohcTools = "reply",
    shell = false,
    rootPath = root,
  ) =>
    runner.spawnConfiguredRunner({
      shell,
      rootPath,
      runId: "run-1",
      agentName: "Nova",
      logPath: join(root, "logs", "run.log"),
      command,
      profile,
      dohcTools,
      prompt: "",
      runSecret: "a".repeat(64),
      assertMayStart,
    });
  return { calls, checks, root, spawn };
}

describe("chat runner process", () => {
  it("refuses a directory in place of the packaged runtime", async () => {
    const { root, calls, spawn } = await runnerFixture(bundledPlatform, true, bundledArch);
    mkdirSync(join(root, "resources", "app-compiler", nodeName), { recursive: true });
    await expect(spawn(`"${process.execPath}"`)).rejects.toThrow("Reinstall dohc");
    expect(calls).toHaveLength(0);
  });

  it.runIf(process.platform !== "win32")(
    "refuses a non-executable packaged POSIX runtime",
    async () => {
      const { root, calls, spawn } = await runnerFixture("darwin", true, "arm64");
      mkdirSync(join(root, "resources", "app-compiler"), { recursive: true });
      writeFileSync(join(root, "resources", "app-compiler", "node"), "runtime", { mode: 0o600 });
      await expect(spawn("agent")).rejects.toThrow("Reinstall dohc");
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    "",
    "true",
    "{}",
    '{"source":"other","available":false}',
    '{"source":"path","available":"false"}',
  ])("ignores malformed runtime records: %s", async (content) => {
    const root = await createTestScratch("dohc-chat-runner-");
    const log = join(root, "run.log");
    writeFileSync(`${log}.node`, content);
    expect(await readRunnerNodeAvailable(log)).toBeUndefined();
  });
  it.each(["claude", "codex", "custom"] as const)(
    "refuses missing packaged Node before %s configuration, recording, or spawn",
    async (tool) => {
      const { root, calls, spawn } = await runnerFixture(bundledPlatform, true, bundledArch);
      vi.stubEnv("PATH", process.execPath);
      const profile =
        tool === "custom"
          ? undefined
          : ({ tool, executable: process.execPath, args: [] } as unknown as AgentLaunchProfile);
      await expect(spawn(`"${process.execPath}"`, () => undefined, profile)).rejects.toThrow(
        "dohc is missing a file it needs to run agents. Reinstall dohc, then try again.",
      );
      expect(calls).toHaveLength(0);
      expect(existsSync(join(root, "logs", "run.log.mcp.json"))).toBe(false);
      expect(existsSync(join(root, "logs", "run.log.node"))).toBe(false);
    },
  );

  it("records the packaged reply runtime even without Node on PATH", async () => {
    const { root, spawn } = await runnerFixture(bundledPlatform, true, bundledArch);
    mkdirSync(join(root, "resources", "app-compiler"), { recursive: true });
    writeFileSync(join(root, "resources", "app-compiler", nodeName), "runtime", { mode: 0o755 });
    vi.stubEnv("PATH", "");
    await spawn(`"${process.execPath}"`);
    expect(await readRunnerNodeAvailable(join(root, "logs", "run.log"))).toEqual({
      source: "bundled",
      available: true,
    });
  });

  it("keeps packaged Linux arm64 on the PATH probe", async () => {
    const { root, spawn } = await runnerFixture("linux", true, "arm64");
    vi.stubEnv("PATH", "");
    await spawn("agent");
    expect(await readRunnerNodeAvailable(join(root, "logs", "run.log"))).toEqual({
      source: "path",
      available: false,
    });
  });

  it("uses the packaged runtime on Linux x64 and refuses to start without it", async () => {
    const { root, calls, spawn } = await runnerFixture("linux", true, "x64");
    vi.stubEnv("PATH", process.execPath);
    await expect(spawn("agent")).rejects.toThrow(
      "dohc is missing a file it needs to run agents. Reinstall dohc, then try again.",
    );
    expect(calls).toHaveLength(0);
    mkdirSync(join(root, "resources", "app-compiler"), { recursive: true });
    writeFileSync(join(root, "resources", "app-compiler", "node"), "runtime", { mode: 0o755 });
    vi.stubEnv("PATH", "");
    await spawn("agent");
    expect(calls).toHaveLength(1);
    expect(await readRunnerNodeAvailable(join(root, "logs", "run.log"))).toEqual({
      source: "bundled",
      available: true,
    });
  });

  it.each([true, false])("reads legacy runtime records: %s", async (available) => {
    const root = await createTestScratch("dohc-chat-runner-");
    const log = join(root, "run.log");
    writeFileSync(`${log}.node`, `${available}\n`);
    expect(await readRunnerNodeAvailable(log)).toEqual({ source: "path", available });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["claude", "all"],
    ["claude", "reply"],
    ["codex", "all"],
    ["codex", "reply"],
  ] as const)(
    "starts a %s run's dohc server with %s tools, each approved, and lets only an all-tools run write",
    async (tool, dohcTools) => {
      const { calls, checks, root, spawn } = await runnerFixture("linux");
      await spawn("", () => undefined, { tool, executable: process.execPath }, dohcTools);
      const serverArgs = [
        "--workspace",
        root,
        "--home",
        join(root, "state"),
        ...(dohcTools === "reply" ? ["--tool", "dohc_reply_to_chat"] : []),
      ];
      const readOnly = dohcTools === "reply";
      const args = calls[0]!.args;
      expect(args.some((arg) => arg.includes("enabled_tools"))).toBe(false);
      if (tool === "claude") {
        expect(args.slice(args.indexOf("--mcp-config") + 2)).toEqual(
          readOnly
            ? [
                "--strict-mcp-config",
                "--restricted",
                "--disable-slash-commands",
                "--tools",
                "Read,Grep,Glob",
                "--allowedTools",
                "mcp__dohc",
              ]
            : [
                "--allowedTools",
                "Edit(/**)",
                "mcp__dohc",
                "--disallowedTools",
                "Edit(/.dohc/**)",
                "Edit(/.codex/**)",
              ],
        );
        expect(
          JSON.parse(readFileSync(join(root, "logs", "run.log.mcp.json"), "utf8")).mcpServers.dohc
            .args,
        ).toEqual(serverArgs);
        expect(checks).toEqual([]);
      } else {
        expect(args).toContain(
          `mcp_servers.dohc.args=[${serverArgs.map((arg) => `'${arg}'`).join(",")}]`,
        );
        expect(args).toContain("mcp_servers.dohc.default_tools_approval_mode='approve'");
        expect(args.some((arg) => arg.startsWith("mcp_servers.dohc.tools."))).toBe(false);
        const permissions = args.filter(
          (arg) => arg.startsWith("permissions.") || arg.startsWith("default_permissions="),
        );
        if (readOnly)
          expect(permissions).toEqual([
            expect.stringMatching(
              /^permissions\.dohc_run_\w+=\{filesystem=\{':workspace_roots'=\{'\.'='read','\.dohc'='deny'\}\}\}$/u,
            ),
            expect.stringMatching(/^default_permissions='dohc_run_\w+'$/u),
          ]);
        else
          expect(permissions).toEqual([
            expect.stringMatching(/^permissions\.dohc_run_\w+=\{extends=':workspace',/u),
            expect.stringMatching(/^default_permissions='dohc_run_\w+'$/u),
          ]);
        expect(
          args.flatMap((arg, index) => (args[index - 1] === "--disable" ? [arg] : [])),
        ).toEqual(
          readOnly ? [...READ_ONLY_DISABLED_FEATURES, ...REPLY_ONLY_DISABLED_FEATURES] : [],
        );
        expect(args.includes("web_search='disabled'")).toBe(readOnly);
        expect(args.slice(-5)).toEqual([
          readOnly ? "--ignore-rules" : expect.anything(),
          "--skip-git-repo-check",
          "--ephemeral",
          "--json",
          "-",
        ]);
        // A reply-only run asks Codex first which servers these same arguments
        // start. `codex mcp list` takes no --ignore-rules.
        expect(checks.map((check) => [check.command, check.args, check.cwd])).toEqual(
          readOnly
            ? [[process.execPath, ["mcp", "list", "--json", ...args.slice(3, -5)], root]]
            : [],
        );
        if (readOnly) expect(checks[0]!.env).toBe(calls[0]!.options.env);
      }
    },
  );

  it.each(["all", "reply"] as const)(
    "ignores the person's saved Codex command rules only in a run with %s dohc tools when it is reply-only",
    async (dohcTools) => {
      const { calls, checks, spawn } = await runnerFixture("linux");
      await spawn("", () => undefined, { tool: "codex", executable: process.execPath }, dohcTools);
      expect(calls[0]!.args.includes("--ignore-rules")).toBe(dohcTools === "reply");
      expect(checks.flatMap((check) => check.args).includes("--ignore-rules")).toBe(false);
    },
  );

  it.each(["all", "reply"] as const)(
    "turns off the person's after-turn Codex command in a run with %s dohc tools when it is reply-only",
    async (dohcTools) => {
      const { calls, checks, spawn } = await runnerFixture("linux");
      await spawn("", () => undefined, { tool: "codex", executable: process.execPath }, dohcTools);
      const args = calls[0]!.args;
      const notify = args.flatMap((arg, index) =>
        args[index - 1] === "--config" && arg.startsWith("notify=") ? [arg] : [],
      );
      expect(notify).toEqual(dohcTools === "reply" ? ["notify=[]"] : []);
      if (dohcTools === "reply") expect(checks[0]!.args).toContain("notify=[]");
    },
  );

  it.each(["all", "reply"] as const)(
    "turns off the Codex shell and view_image in a run with %s dohc tools only when it is reply-only",
    async (dohcTools) => {
      const { calls, checks, spawn } = await runnerFixture("linux");
      await spawn("", () => undefined, { tool: "codex", executable: process.execPath }, dohcTools);
      for (const args of [calls[0]!.args, ...checks.map((check) => check.args)]) {
        const disabled = args.filter((_, index) => args[index - 1] === "--disable");
        expect(
          ["shell_tool", "unified_exec", "view_image"].filter((feature) =>
            disabled.includes(feature),
          ),
        ).toEqual(dohcTools === "reply" ? ["shell_tool", "unified_exec", "view_image"] : []);
      }
      expect(checks).toHaveLength(dohcTools === "reply" ? 1 : 0);
    },
  );

  it.each([
    [
      "another server is on",
      JSON.stringify([
        { name: "dohc", enabled: true },
        { name: "owner", enabled: true },
        { name: "off", enabled: false },
      ]),
      "Codex would also start `owner`, so dohc did not start it. dohc turns off only the MCP servers named in your Codex config.toml.",
    ],
    [
      "dohc's server is missing",
      JSON.stringify([{ name: "owner", enabled: false }]),
      "Codex did not list dohc's MCP server, so dohc did not start it.",
    ],
    [
      "the list isn't JSON",
      "Usage: codex",
      "Codex did not list dohc's MCP server, so dohc did not start it.",
    ],
  ])(
    "starts no reply-only Codex run when %s, and says why in the run's log",
    async (_case, stdout, reason) => {
      const { calls, root, spawn } = await runnerFixture("linux", false, "x64", {
        runCodexCheck: async () => stdout,
      });
      await expect(
        spawn("", () => undefined, { tool: "codex", executable: process.execPath }, "reply"),
      ).rejects.toThrow(reason);
      expect(calls).toEqual([]);
      expect(readFileSync(join(root, "logs", "run.log"), "utf8")).toBe(`${reason}\n`);
    },
  );

  it("starts no reply-only Codex run when Codex can't list its servers", async () => {
    const { calls, spawn } = await runnerFixture("linux", false, "x64", {
      runCodexCheck: async () => {
        throw new Error("Unknown feature flag: plugins");
      },
    });
    await expect(
      spawn("", () => undefined, { tool: "codex", executable: process.execPath }, "reply"),
    ).rejects.toThrow(
      "Codex could not list its MCP servers, so dohc did not start it. Run `codex mcp list` to see why.",
    );
    expect(calls).toEqual([]);
  });

  it("asks once more whether the run may start after the server check", async () => {
    let checked = false;
    const { calls, spawn } = await runnerFixture("linux", false, "x64", {
      runCodexCheck: async () => {
        checked = true;
        return JSON.stringify([{ name: "dohc", enabled: true }]);
      },
    });
    const mayStart = vi.fn(() => {
      if (checked) throw new Error("Restricted");
    });
    await expect(
      spawn("", mayStart, { tool: "codex", executable: process.execPath }, "reply"),
    ).rejects.toThrow("Restricted");
    expect(mayStart).toHaveBeenCalledOnce();
    expect(calls).toEqual([]);
  });

  it("turns off each MCP server the person's Codex config names in a reply-only run, and none in an all-tools run", async () => {
    const home = await createTestScratch("dohc-codex-home-");
    writeFileSync(
      join(home, "config.toml"),
      "[mcp_servers.owner_a]\ncommand = 'a'\n[mcp_servers.owner-b]\ncommand = 'b'\n[mcp_servers.dohc]\ncommand = 'x'\n[mcp_servers.\"has.dot\"]\ncommand = 'c'\n",
    );
    const { calls, spawn } = await runnerFixture("linux", false, "x64", {
      codexConfigFiles: () => ({
        requirements: [],
        config: [join(home, "config.toml")],
        managedPreferences: [],
      }),
    });
    await spawn("", () => undefined, { tool: "codex", executable: process.execPath }, "reply");
    await spawn("", () => undefined, { tool: "codex", executable: process.execPath }, "all");
    const [replyOnly, allTools] = calls.map((call) =>
      call.args.filter((arg) => /^mcp_servers\.[^.]+\.enabled=/u.test(arg)),
    );
    // A name with a dot can't be turned off by key; the server check refuses it.
    expect(replyOnly).toEqual([
      "mcp_servers.owner_a.enabled=false",
      "mcp_servers.owner-b.enabled=false",
    ]);
    expect(allTools).toEqual([]);
  });

  it.runIf(process.platform === "win32")(
    "ends the whole npm-installed Codex process tree when its server check takes too long",
    async () => {
      const root = await createTestScratch("dohc-codex-check-");
      const pidFile = join(root, "codex.pid");
      // Stands in for npm's codex.cmd: cmd.exe starts a Node.js that never answers.
      const codex = join(root, "codex.cmd");
      writeFileSync(
        codex,
        `@"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)" "%~dp0codex.pid"\r\n`,
      );
      const check = resolveSpawnCommand(codex, ["mcp", "list", "--json"], {
        env: process.env,
        platform: "win32",
        cwd: root,
      });
      let pid: number | undefined;
      try {
        await expect(
          codexCheckWithTimeout(5_000)(check.command, check.args, {
            cwd: root,
            env: process.env,
            windowsVerbatimArguments: check.windowsVerbatimArguments,
          }),
        ).rejects.toThrow("Codex took too long to list its MCP servers.");
        pid = Number(readFileSync(pidFile, "utf8"));
        await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(), {
          timeout: 10_000,
          interval: 100,
        });
      } finally {
        try {
          if (pid) process.kill(pid);
        } catch {}
      }
    },
  );

  it("starts the runner when the Node.js sidecar write fails", async () => {
    const { calls, root, spawn } = await runnerFixture("linux");
    mkdirSync(join(root, "logs", "run.log.node"), { recursive: true });
    await expect(spawn("agent")).resolves.toBeDefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("agent");
  });

  it("treats a non-ENOENT Node.js sidecar read error as an unknown lookup", async () => {
    const root = await createTestScratch("dohc-chat-runner-");
    const logPath = join(root, "run.log");
    mkdirSync(`${logPath}.node`);
    await expect(readFile(`${logPath}.node`, "utf8")).rejects.toMatchObject({ code: "EISDIR" });
    await expect(readRunnerNodeAvailable(logPath)).resolves.toBeUndefined();
  });

  it.each([false, true])(
    "records Node.js on the filtered POSIX runner PATH: %s",
    async (executable) => {
      const { root, spawn } = await runnerFixture("linux");
      const bin = join(root, "node_modules", ".bin");
      mkdirSync(bin, { recursive: true });
      const node = join(bin, "node");
      writeFileSync(node, "not executed");
      chmodSync(node, executable ? 0o700 : 0o600);
      vi.stubEnv("PATH", "");
      await spawn("agent");
      expect(await readRunnerNodeAvailable(join(root, "logs", "run.log"))).toEqual({
        source: "path",
        available: process.platform === "win32" || executable,
      });
    },
  );

  it("records Node.js as missing when it is only in the workspace or a relative PATH entry", async () => {
    const { root, spawn } = await runnerFixture("linux");
    writeFileSync(join(root, "node"), "not executed", { mode: 0o700 });
    vi.stubEnv("PATH", ["", ".", "relative"].join(delimiter));
    await spawn("agent");
    expect(await readRunnerNodeAvailable(join(root, "logs", "run.log"))).toEqual({
      source: "path",
      available: false,
    });
  });

  it.runIf(process.platform === "win32").each([".EXE", ".CMD", ".OTHER"])(
    "uses the runner's PATHEXT for Node.js lookup: %s",
    async (extension) => {
      const { root, spawn } = await runnerFixture("win32");
      const bin = join(root, "node_modules", ".bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, `node${extension}`), "not executed");
      vi.stubEnv("PATH", "");
      vi.stubEnv("PATHEXT", ".CMD;.EXE");
      await spawn(`"${process.execPath}"`);
      expect(await readRunnerNodeAvailable(join(root, "logs", "run.log"))).toEqual({
        source: "path",
        available: extension !== ".OTHER",
      });
    },
  );

  it.runIf(process.platform === "win32")(
    "does not count Node.js in the Windows current directory",
    async () => {
      const { root, spawn } = await runnerFixture("win32");
      writeFileSync(join(root, "node.exe"), "not executed");
      vi.stubEnv("PATH", ["", ".", "relative"].join(delimiter));
      await spawn(`"${process.execPath}"`);
      expect(await readRunnerNodeAvailable(join(root, "logs", "run.log"))).toEqual({
        source: "path",
        available: false,
      });
    },
  );

  it.each(["claude", "codex"] as const)(
    "passes the person's own %s flags once, before dohc's reply server, only in the owner's run",
    async (tool) => {
      const { calls, spawn } = await runnerFixture("linux");
      const profile = { tool, executable: `/opt/bin/${tool}`, arguments: ["--model", "own-model"] };
      await spawn("", () => undefined, profile, "all");
      await spawn("", () => undefined, profile, "reply");
      expect(calls).toHaveLength(2);
      const [owner, replyOnly] = calls;
      expect(owner!.command).toBe(`/opt/bin/${tool}`);
      expect(owner!.args.slice(0, 3)).toEqual([
        tool === "claude" ? "-p" : "exec",
        "--model",
        "own-model",
      ]);
      expect(owner!.args.filter((arg) => arg === "own-model")).toHaveLength(1);
      const replyServer = owner!.args.indexOf(
        tool === "claude" ? "--mcp-config" : "mcp_servers.dohc.required=true",
      );
      expect(replyServer).toBeGreaterThan(owner!.args.indexOf("own-model"));
      expect(replyOnly!.args).not.toContain("own-model");
    },
  );

  it("refuses own flags that saving refuses, in the owner's run and a reply-only run", async () => {
    const { calls, spawn } = await runnerFixture("linux");
    for (const [tool, flags, rule] of [
      [
        "codex",
        ["resume", "--last"],
        "The first word after the program must be a flag, such as --model.",
      ],
      ["codex", ["--model", "o3", "--"], "Its flags cannot include a bare --."],
      [
        "claude",
        ["--model", "opus", "--settings"],
        "Its last flag needs a file or folder after it.",
      ],
    ] as const) {
      for (const dohcTools of ["all", "reply"] as const) {
        await expect(
          spawn(
            "",
            () => undefined,
            { tool, executable: `/opt/bin/${tool}`, arguments: [...flags] },
            dohcTools,
          ),
        ).rejects.toThrow(
          `dohc did not start Nova. ${rule} Change the command in Settings › Agents.`,
        );
      }
    }
    expect(calls).toEqual([]);
  });

  it("keeps the workspace folder out of the runner's program search", async () => {
    const spaced = join(process.cwd(), "Program Files");
    vi.stubEnv("PATH", ["", ".", "relative", '"."', process.cwd(), `"${spaced}"`].join(delimiter));
    const { calls, spawn } = await runnerFixture("win32");
    await spawn(`"${process.execPath}"`);
    const env = calls[0]!.options.env;
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(env.PATH!.split(delimiter).slice(1)).toEqual([process.cwd(), spaced]);
  });

  it.each(["claude", "codex"] as const)(
    "keeps app execution aliases on a Windows PATH only for a %s run that can start them",
    async (tool) => {
      const aliases = join(process.cwd(), "Microsoft", "WindowsApps");
      const storePowerShell = join(aliases, "Microsoft.PowerShell_8wekyb3d8bbwe");
      vi.stubEnv("PATH", [aliases, process.cwd(), storePowerShell].join(delimiter));
      const { calls, spawn } = await runnerFixture("win32");
      await spawn("", undefined, { tool, executable: process.execPath });
      expect(calls[0]!.options.env.PATH!.split(delimiter).slice(1)).toEqual(
        tool === "codex" ? [process.cwd()] : [aliases, process.cwd(), storePowerShell],
      );
    },
  );

  it("drops a quoted PATH entry elsewhere, where the quote is part of its name", async () => {
    vi.stubEnv("PATH", [`"${join(process.cwd(), "agents")}"`, process.cwd()].join(delimiter));
    const { calls, spawn } = await runnerFixture("linux");
    await spawn("dohc-missing-runner");
    expect(calls[0]!.options.env.PATH!.split(delimiter).slice(1)).toEqual([process.cwd()]);
  });

  it("refuses a runner Windows can't find on PATH instead of searching the workspace", async () => {
    const { calls, root, spawn } = await runnerFixture("win32");
    const reason =
      "dohc could not find dohc-missing-runner on PATH. Use its full path in the runner command.";
    await expect(spawn("dohc-missing-runner --print")).rejects.toThrow(reason);
    expect(calls).toEqual([]);
    expect(readFileSync(join(root, "logs", "run.log"), "utf8")).toBe(`${reason}\n`);
  });

  it.each(["all", "reply"] as const)(
    "refuses a Windows Codex run with %s dohc tools only when it is reply-only and the requirements rule out its sandbox",
    async (dohcTools) => {
      const requirements = join(
        await createTestScratch("dohc-codex-requirements-"),
        "requirements.toml",
      );
      writeFileSync(requirements, "[windows]\nrequire_mxc = true\n");
      const { calls, checks, spawn } = await runnerFixture("win32", false, "x64", {
        codexConfigFiles: () => ({
          requirements: [requirements],
          config: [],
          managedPreferences: [],
        }),
      });
      const started = spawn(
        "",
        undefined,
        { tool: "codex", executable: process.execPath },
        dohcTools,
      );
      if (dohcTools === "all") {
        await started;
        expect(calls).toHaveLength(1);
      } else {
        await expect(started).rejects.toThrow(
          "Your organization's Codex settings do not allow automations to start this agent.",
        );
        expect(calls).toEqual([]);
        expect(checks).toEqual([]);
      }
    },
  );

  it("says a relative runner path that doesn't exist doesn't exist", async () => {
    const { spawn } = await runnerFixture("win32");
    await expect(spawn(String.raw`.\tools\agent.cmd`)).rejects.toThrow(
      String.raw`.\tools\agent.cmd does not exist. Use its full path in the runner command.`,
    );
  });

  it.runIf(process.platform === "win32")(
    "says ComSpec isn't a full path when a shim needs cmd.exe",
    async () => {
      vi.stubEnv("ComSpec", "cmd.exe");
      const { root, spawn } = await runnerFixture("win32");
      const shim = join(root, "agent.cmd");
      writeFileSync(shim, "@echo off\r\n");
      await expect(spawn(`"${shim}"`)).rejects.toThrow(
        "Windows' command interpreter, ComSpec, is not set to a full path. Set ComSpec to the full path of cmd.exe, then restart dohc.",
      );
    },
  );

  it("starts no runner when the last check before spawn refuses, and says why in the run's log", async () => {
    const { calls, root, spawn } = await runnerFixture("linux");
    await expect(
      spawn("dohc-runner", () => {
        throw new Error("Restricted");
      }),
    ).rejects.toThrow("Restricted");
    expect(calls).toEqual([]);
    expect(readFileSync(join(root, "logs", "run.log"), "utf8")).toBe("Restricted\n");
  });

  it("passes a bare runner name to the system elsewhere", async () => {
    const { calls, spawn } = await runnerFixture("linux");
    await spawn("dohc-missing-runner");
    expect(calls[0]!.command).toBe("dohc-missing-runner");
  });

  it.runIf(process.platform === "win32")(
    "does not run a node.cmd planted at the workspace root through an npm shim",
    async () => {
      vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
      const workspace = await createTestScratch("dohc-chat-runner-workspace-");
      const shims = await createTestScratch("dohc-chat-runner-shims-");
      writeFileSync(join(workspace, "node.cmd"), '@echo planted> "%~dp0planted.txt"\r\n');
      // npm's cmd-shim, with no node.exe beside it, so it runs a bare `node`.
      const shim = join(shims, "agent.cmd");
      writeFileSync(
        shim,
        [
          "@ECHO off",
          "GOTO start",
          ":find_dp0",
          "SET dp0=%~dp0",
          "EXIT /b",
          ":start",
          "SETLOCAL",
          "CALL :find_dp0",
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ") ELSE (",
          '  SET "_prog=node"',
          "  SET PATHEXT=%PATHEXT:;.JS;=;%",
          ")",
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --version > "%dp0%\\node-version.txt"',
          "",
        ].join("\r\n"),
      );
      const owner = await windowsRunOwner();
      const runner = createChatRunnerProcess(
        {
          stateDir: () => join(shims, "state"),
          appRoot: () => shims,
          isPackaged: () => false,
          agentOwner: () => owner,
        },
        () => undefined,
      );
      const child = await runner.spawnConfiguredRunner({
        rootPath: workspace,
        runId: "run-1",
        agentName: "Nova",
        logPath: join(shims, "run.log"),
        command: `"${shim}"`,
        dohcTools: "reply",
        prompt: "",
        runSecret: "a".repeat(64),
        assertMayStart: () => undefined,
      });
      const exitCode = await new Promise<number | null>((resolveExit) => child.onExit(resolveExit));
      expect(exitCode).toBe(0);
      expect(existsSync(join(workspace, "planted.txt"))).toBe(false);
      expect(readFileSync(join(shims, "node-version.txt"), "utf8")).toMatch(/^v\d+\./u);
    },
  );

  it.runIf(process.platform === "win32")(
    "says why an npm-installed Codex can't start in a folder with an apostrophe",
    async () => {
      const root = join(await createTestScratch("dohc-chat-runner-"), "O'Brien");
      mkdirSync(root);
      // Stands in for npm's codex.cmd and records the arguments cmd.exe passes on.
      const codex = join(root, "codex.cmd");
      writeFileSync(
        codex,
        `@"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.argv))" "%~dp0args.json" %*\r\n`,
      );
      const owner = await windowsRunOwner();
      const runner = createChatRunnerProcess(
        {
          stateDir: () => join(root, "state"),
          appRoot: () => root,
          isPackaged: () => false,
          codexConfigFiles: () => ({ requirements: [], config: [], managedPreferences: [] }),
          runCodexCheck: async () => JSON.stringify([{ name: "dohc", enabled: true }]),
          agentOwner: () => owner,
        },
        () => undefined,
      );
      const start = (rootPath: string) =>
        runner.spawnConfiguredRunner({
          rootPath,
          runId: "run-1",
          agentName: "Nova",
          logPath: join(root, "run.log"),
          command: "",
          profile: { tool: "codex", executable: codex },
          dohcTools: "reply",
          prompt: "",
          runSecret: "a".repeat(64),
          assertMayStart: () => undefined,
        });
      await expect(start(root)).rejects.toThrow(
        "Codex cannot start here because this folder's path has an apostrophe and Codex was installed with npm. Rename the folder, or install Codex with OpenAI's installer.",
      );
      expect(existsSync(join(root, "args.json"))).toBe(false);
      // Without one in the workspace's path, the same Codex starts, and dohc's
      // own paths may still hold one.
      const workspace = await createTestScratch("dohc-chat-runner-");
      const child = await start(workspace);
      expect(await new Promise<number | null>((resolveExit) => child.onExit(resolveExit))).toBe(0);
      expect(JSON.parse(readFileSync(join(root, "args.json"), "utf8"))).toContain(
        `mcp_servers.dohc.cwd='''${join(root, "node_modules", ".bin")}'''`,
      );
    },
  );

  it.runIf(process.platform === "win32")(
    "starts an npm-installed Codex without a writable folder whose path has an apostrophe",
    async () => {
      const scratch = realpathSync.native(await createTestScratch("dohc-chat-runner-"));
      const [workspace, apostrophe, plain] = ["ws", "o'brien", "plain"].map((name) =>
        join(scratch, name),
      );
      for (const folder of [workspace!, apostrophe!, plain!]) mkdirSync(folder);
      const config = join(scratch, "config.toml");
      writeFileSync(
        config,
        `[sandbox_workspace_write]\nwritable_roots = ${JSON.stringify([apostrophe, plain])}\n`,
      );
      for (const [name, content] of [
        ["codex.cmd", "@echo off\r\n"],
        ["codex.exe", ""],
      ] as const)
        writeFileSync(join(scratch, name), content);
      // A run gets no writable folder inside a temp folder, and the scratch folder is in one.
      for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, undefined);
      const started: string[] = [];
      const runner = createChatRunnerProcess(
        {
          stateDir: () => join(scratch, "state"),
          appRoot: () => scratch,
          isPackaged: () => false,
          platform: "win32",
          codexConfigFiles: () => ({ requirements: [], config: [config], managedPreferences: [] }),
          spawnRunner: (_command, args) => {
            started.push(args.join(" "));
            return {
              pid: 4_100,
              hasExited: () => false,
              onExit: () => undefined,
              onError: () => undefined,
            };
          },
        },
        () => undefined,
      );
      for (const executable of ["codex.cmd", "codex.exe"]) {
        await runner.spawnConfiguredRunner({
          rootPath: workspace!,
          runId: "run-1",
          agentName: "Nova",
          logPath: join(scratch, "run.log"),
          command: "",
          profile: { tool: "codex", executable: join(scratch, executable) },
          dohcTools: "all",
          prompt: "",
          runSecret: "a".repeat(64),
          assertMayStart: () => undefined,
        });
      }
      const [shim, direct] = started;
      expect(shim).toContain(`'${plain}'='write'`);
      expect(shim).not.toContain("o'brien");
      expect(direct).toContain(`'${plain}'='write'`);
      expect(direct).toContain(`${JSON.stringify(apostrophe)}='write'`);
    },
  );
});

describe("OpenCode runs", () => {
  const opencode = { tool: "opencode", executable: process.execPath } as const;
  const config = (env: NodeJS.ProcessEnv) => JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  // Each letter-case spelling of a name, as bit masks over its letters.
  const cases = (name: string) =>
    Array.from({ length: 2 ** (name.length - 1) }, (_, mask) =>
      [...name]
        .map((letter, index) =>
          index > 0 && mask & (1 << (index - 1)) ? letter.toUpperCase() : letter,
        )
        .join(""),
    );
  const edit = {
    "*": "allow",
    ...Object.fromEntries(
      [".dohc", ".codex"].flatMap(cases).flatMap((name) => [
        [`${name}/*`, "deny"],
        [`*/${name}/*`, "deny"],
      ]),
    ),
    ".opencode/*": "deny",
    "*/.opencode/*": "deny",
    "opencode.json": "deny",
    "*/opencode.json": "deny",
    "opencode.jsonc": "deny",
    "*/opencode.jsonc": "deny",
  };

  it.each([
    [".opencode", "dir"],
    ["opencode.json", "file"],
    ["opencode.jsonc", "file"],
  ])(
    "starts no OpenCode run in a workspace with its own %s, which OpenCode would load with its plugins",
    async (name, kind) => {
      for (const dohcTools of ["all", "reply"] as const) {
        const { calls, checks, root, spawn } = await runnerFixture("linux");
        if (kind === "dir") mkdirSync(join(root, name, "plugin"), { recursive: true });
        else writeFileSync(join(root, name), "{}");
        const reason = `OpenCode would load \`${name}\` and the plugins it names. Move it to use OpenCode here.`;
        await expect(spawn("", () => undefined, opencode, dohcTools)).rejects.toThrow(reason);
        expect(calls).toEqual([]);
        expect(checks).toEqual([]);
      }
    },
  );

  it("looks for OpenCode's settings in every folder above the workspace, skipping only the folder OpenCode installs into", async () => {
    const { calls, root, spawn } = await runnerFixture("linux");
    const team = join(root, "team");
    const notes = join(team, "notes");
    mkdirSync(notes, { recursive: true });
    // Git can't vouch for a checkout's top, so OpenCode may look past it.
    mkdirSync(join(team, ".git"));
    mkdirSync(join(root, ".opencode"));
    const refused = (path: string) => `OpenCode would load \`${path}\` and the plugins it names.`;
    // A shared parent workspace could supply them.
    await expect(spawn("", () => undefined, opencode, "all", false, notes)).rejects.toThrow(
      refused(join(root, ".opencode")),
    );
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    try {
      // The home folder's .opencode holds OpenCode's own files.
      await spawn("", () => undefined, opencode, "all", false, notes);
      expect(calls).toHaveLength(1);
      // Unless the workspace is inside it.
      const inside = join(root, ".opencode", "notes");
      mkdirSync(inside);
      await expect(spawn("", () => undefined, opencode, "all", false, inside)).rejects.toThrow(
        refused(join(root, ".opencode")),
      );
      // The home folder's opencode.json is read as a project's.
      writeFileSync(join(root, "opencode.json"), "{}");
      await expect(spawn("", () => undefined, opencode, "all", false, notes)).rejects.toThrow(
        refused(join(root, "opencode.json")),
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(calls).toHaveLength(1);
  });

  it("checks for OpenCode's settings again just before the run starts", async () => {
    const { calls, root, spawn } = await runnerFixture("linux", false, "x64", {
      // Sync adds one while dohc reads OpenCode's servers.
      runCodexCheck: async () => {
        writeFileSync(join(root, "opencode.json"), "{}");
        return JSON.stringify({ mcp: { "dohc-run": {} } });
      },
    });
    await expect(spawn("", () => undefined, opencode, "reply")).rejects.toThrow(
      "OpenCode would load `opencode.json`",
    );
    expect(calls).toEqual([]);
  });

  it.each([false, true])(
    "starts OpenCode as dohc's agent, which edits, replies, and runs commands only when allowed (%s)",
    async (shell) => {
      const { calls, checks, root, spawn } = await runnerFixture("linux");
      await spawn("", () => undefined, opencode, "all", shell);
      const { args, options } = calls[0]!;
      expect(args).toEqual(["run", "--format", "json", "--agent", "dohc-run"]);
      expect(options.env).toMatchObject({
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_EXPERIMENTAL_CODE_MODE: "0",
        PWD: root,
      });
      expect(options.env.OPENCODE_PURE).toBeUndefined();
      expect(options.env.OPENCODE_DB).toBeUndefined();
      const run = config(options.env);
      expect(run.mcp).toEqual({
        "dohc-run": {
          type: "local",
          command: [
            expect.stringMatching(/dohc-mcp$/u),
            "--workspace",
            root,
            "--home",
            join(root, "state"),
          ],
          cwd: expect.any(String),
          enabled: true,
        },
      });
      expect(run.lsp).toBe(shell ? undefined : false);
      expect(run.formatter).toBe(shell ? undefined : false);
      expect(run.agent).toEqual({
        "dohc-run": {
          mode: "primary",
          disable: false,
          permission: {
            "*": "deny",
            read: { "*": "allow", "mcp:*": "deny" },
            glob: "allow",
            grep: "allow",
            todowrite: "allow",
            edit,
            bash: shell ? "allow" : "deny",
            "dohc-run_*": "allow",
          },
        },
      });
      expect(checks).toEqual([]);
    },
  );

  it("turns off the person's other OpenCode servers in a reply-only run, which reads and replies only and keeps no session", async () => {
    const checks: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
    const { calls, root, spawn } = await runnerFixture("linux", false, "x64", {
      runCodexCheck: async (command, args, options) => {
        checks.push({ command, args, cwd: options.cwd, env: options.env });
        // OpenCode merges the run's settings over the person's.
        const run = config(options.env).mcp;
        return JSON.stringify({
          mcp: { github: { ...run.github }, dohc: { ...run.dohc }, "dohc-run": {} },
          agent: {},
        });
      },
    });
    await spawn("", () => undefined, { ...opencode, arguments: ["--model", "x/y"] }, "reply");
    // The second check confirms the servers are off in the settings the run reads.
    expect(checks.map((check) => [check.command, check.args, check.cwd])).toEqual([
      [process.execPath, ["debug", "config"], root],
      [process.execPath, ["debug", "config"], root],
    ]);
    expect(config(checks[1]!.env).mcp.github).toEqual({ enabled: false });
    // The check reads the settings the run reads, without the person's plugins.
    expect(checks[0]!.env).toMatchObject({
      OPENCODE_PURE: "1",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    });
    const { args, options } = calls[0]!;
    expect(args).toEqual(["run", "--format", "json", "--agent", "dohc-run"]);
    expect(options.env).toMatchObject({ OPENCODE_PURE: "1", OPENCODE_DB: ":memory:" });
    const run = config(options.env);
    expect(run.mcp.github).toEqual({ enabled: false });
    expect(run.mcp.dohc).toEqual({ enabled: false });
    expect(run.mcp["dohc-run"].command.slice(-2)).toEqual(["--tool", "dohc_reply_to_chat"]);
    expect(run.lsp).toBe(false);
    expect(run.agent["dohc-run"].permission).toEqual({
      "*": "deny",
      read: { "*": "allow", "mcp:*": "deny" },
      glob: "allow",
      grep: "allow",
      "dohc-run_*": "allow",
    });
  });

  it.each([
    [
      "OpenCode can't read its settings",
      "not json",
      "OpenCode could not read its settings, so dohc did not start it. Run `opencode debug config` to see why.",
    ],
    [
      "its settings list no servers as an object",
      JSON.stringify({ mcp: "x" }),
      "OpenCode did not list its MCP servers, so dohc did not start it.",
    ],
    [
      "settings loaded after dohc's keep another server on",
      JSON.stringify({ mcp: { github: { enabled: true }, "dohc-run": {} } }),
      "OpenCode would also start `github`, so dohc did not start it. Your organization's OpenCode settings keep it on.",
    ],
  ])(
    "starts no reply-only OpenCode run when %s, and says why in the run's log",
    async (_case, stdout, reason) => {
      const { calls, root, spawn } = await runnerFixture("linux", false, "x64", {
        runCodexCheck: async () => stdout,
      });
      await expect(spawn("", () => undefined, opencode, "reply")).rejects.toThrow(reason);
      expect(calls).toEqual([]);
      expect(readFileSync(join(root, "logs", "run.log"), "utf8")).toBe(`${reason}\n`);
    },
  );

  it("keeps an OpenCode config path the workspace would supply out of the run", async () => {
    vi.stubEnv("OPENCODE_CONFIG", "opencode.json");
    vi.stubEnv("OPENCODE_CONFIG_DIR", "/home/me/.config/opencode");
    vi.stubEnv("XDG_CONFIG_HOME", "config");
    vi.stubEnv("Xdg_Data_Home", "data");
    try {
      const { calls, spawn } = await runnerFixture("linux");
      await spawn("", () => undefined, opencode, "all");
      const env = calls[0]!.options.env;
      expect(env.OPENCODE_CONFIG).toBeUndefined();
      expect(
        Object.keys(env).filter((key) => /^XDG_(CONFIG|DATA)_HOME$/iu.test(key) && env[key]),
      ).toEqual([]);
      expect(calls[0]!.options.env.OPENCODE_CONFIG_DIR).toBe("/home/me/.config/opencode");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, windowsHide: true, stdio: "pipe" });
  const editAt = (env: NodeJS.ProcessEnv): Record<string, string> =>
    config(env).agent["dohc-run"].permission.edit;

  it("lets an OpenCode run edit only inside a workspace that sits within a larger Git checkout", async () => {
    const { root, calls, spawn } = await runnerFixture(process.platform);
    git(root, "init");
    const rootPath = join(root, "team", "notes");
    mkdirSync(rootPath, { recursive: true });
    await spawn("", () => undefined, opencode, "all", false, rootPath);
    expect(editAt(calls[0]!.options.env)).toEqual({
      ...edit,
      "*": "deny",
      "team/notes/*": "allow",
    });
    await spawn("", () => undefined, opencode, "all");
    expect(editAt(calls[1]!.options.env)).toEqual(edit);
  });

  it.each([false, true])(
    "lets OpenCode edit below an empty .git directory (enclosing checkout: %s)",
    async (inCheckout) => {
      const { root, calls, spawn } = await runnerFixture(process.platform);
      if (inCheckout) git(root, "init");
      mkdirSync(join(root, "team", ".git"), { recursive: true });
      const rootPath = join(root, "team", "notes");
      mkdirSync(rootPath);
      await spawn("", () => undefined, opencode, "all", false, rootPath);
      expect(editAt(calls[0]!.options.env)).toEqual(
        inCheckout ? { ...edit, "*": "deny", "team/notes/*": "allow" } : edit,
      );
    },
  );

  it("uses the linked Git worktree's folder for OpenCode edits", async () => {
    const { root, calls, spawn } = await runnerFixture(process.platform);
    const checkout = join(root, "checkout");
    mkdirSync(checkout);
    git(checkout, "init");
    git(
      checkout,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "Initial commit",
    );
    const worktree = join(root, "worktree");
    git(checkout, "worktree", "add", "--detach", worktree);
    const rootPath = join(worktree, "notes");
    mkdirSync(rootPath);
    await spawn("", () => undefined, opencode, "all", false, rootPath);
    expect(editAt(calls[0]!.options.env)).toEqual({ ...edit, "*": "deny", "notes/*": "allow" });
  });

  it("scopes OpenCode edits when a bare Git repository is stored in .git", async () => {
    const { root, calls, spawn } = await runnerFixture(process.platform);
    git(root, "init", "--bare", ".git");
    const rootPath = join(root, "notes");
    mkdirSync(rootPath);
    await spawn("", () => undefined, opencode, "all", false, rootPath);
    expect(editAt(calls[0]!.options.env)).toEqual({ ...edit, "*": "deny", "notes/*": "allow" });
  });

  it("uses the same OpenCode edit rules through a checkout's symlink", async () => {
    const { root, calls, spawn } = await runnerFixture(process.platform);
    const checkout = join(root, "checkout");
    const notes = join(checkout, "notes");
    mkdirSync(notes, { recursive: true });
    git(checkout, "init");
    const alias = join(root, "alias");
    symlinkSync(checkout, alias, "junction");
    const path = join(alias, "notes");
    const rootPath =
      process.platform === "win32"
        ? path.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase()).replaceAll("\\", "/")
        : path;
    await spawn("", () => undefined, opencode, "all", false, rootPath);
    expect(editAt(calls[0]!.options.env)).toEqual({ ...edit, "*": "deny", "notes/*": "allow" });
  });

  it("keeps OpenCode edits available when Git is missing", async () => {
    const { root, calls, spawn } = await runnerFixture(process.platform);
    git(root, "init");
    const rootPath = join(root, "notes");
    mkdirSync(rootPath);
    const pathKey = Object.keys(process.env).find((key) => /^path$/iu.test(key)) ?? "PATH";
    vi.stubEnv(pathKey, join(root, "no-git"));
    try {
      await spawn("", () => undefined, opencode, "all", false, rootPath);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(editAt(calls[0]!.options.env)).toEqual(edit);
  });

  it("keeps an OpenCode run out of .dohc and .codex in any letter case, as a Mac disk reads them", async () => {
    const { root, calls, spawn } = await runnerFixture(process.platform);
    git(root, "init");
    const rootPath = join(root, "notes");
    mkdirSync(rootPath);
    await spawn("", () => undefined, opencode, "all", false, rootPath);
    const rules = editAt(calls[0]!.options.env);
    // OpenCode 1.19.6's Wildcard.match off Windows, where the last rule that matches wins.
    const decides = (path: string) =>
      Object.entries(rules).findLast(([pattern]) =>
        new RegExp(
          `^${pattern
            .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
            .replaceAll("*", ".*")
            .replaceAll("?", ".")}$`,
          "su",
        ).test(path),
      )?.[1];
    for (const path of ["notes/.DOHC/engine/store", "notes/.Dohc/x", "notes/.CoDeX/config.toml"]) {
      expect(decides(path), path).toBe("deny");
    }
    for (const path of ["notes/ok.txt", "notes/.dohcx/a", "notes/sub/.DOHCs"]) {
      expect(decides(path), path).toBe("allow");
    }
  });
});

describe("Windows run owner", () => {
  const owner = {
    root: "C:\\dohc\\resources\\agent-probe",
    executable: "C:\\dohc\\resources\\agent-probe\\agentProbeOwner.exe",
    relay: "C:\\dohc\\resources\\agent-probe\\agentProbeRelay.mjs",
    node: "C:\\dohc\\resources\\app-compiler\\node.exe",
  };

  function fakeOwnerProcess() {
    const stdin = { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    stdin.on.mockReturnValue(stdin);
    const child = Object.assign(new EventEmitter(), {
      pid: 77,
      exitCode: null,
      signalCode: null,
      stdin,
      kill: vi.fn(),
    });
    const spawnProcess = vi.fn(() => child);
    return {
      child,
      stdin,
      spawnProcess: spawnProcess as unknown as typeof spawn,
      calls: spawnProcess.mock.calls as unknown[][],
    };
  }

  it("starts a run under the owner with its command, environment and prompt on stdin, and keeps stdin open", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    const { stdin, spawnProcess, calls } = fakeOwnerProcess();
    const prompt = 'Plan day 2, "quoted"';
    const options: RunnerSpawnOptions = {
      cwd: "C:\\work",
      env: { PATH: "C:\\bin", OPENAI_API_KEY: "secret" },
      detached: false,
      stdio: ["pipe", 5, 5],
      windowsHide: true,
      windowsVerbatimArguments: true,
      input: prompt,
    };
    spawnOwnedRunner(
      owner,
      "C:\\Windows\\System32\\cmd.exe",
      ["/d", "/s", "/c", "codex.cmd"],
      options,
      spawnProcess,
    );

    expect(calls).toHaveLength(1);
    const [executable, args, spawnOptions] = calls[0] as [
      string,
      string[],
      { cwd: string; env: NodeJS.ProcessEnv; stdio: unknown },
    ];
    expect(executable).toBe(owner.executable);
    expect(args.slice(0, 2)).toEqual([owner.node, owner.relay]);
    expect(args.join(" ")).not.toContain("Plan day 2");
    expect(spawnOptions.cwd).toBe(owner.root);
    expect(spawnOptions.stdio).toEqual(["pipe", 5, 5]);
    expect(spawnOptions.env.SystemRoot).toBe("C:\\Windows");
    expect(
      Object.keys(spawnOptions.env).every((name) =>
        ["SystemRoot", "WINDIR", "TEMP", "TMP"].includes(name),
      ),
    ).toBe(true);

    expect(stdin.write).toHaveBeenCalledTimes(1);
    const admission = stdin.write.mock.calls[0]![0] as Buffer;
    expect(String(admission.byteLength)).toBe(args[2]);
    expect(JSON.parse(admission.toString("utf8"))).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "codex.cmd"],
      windowsVerbatimArguments: true,
      cwd: "C:\\work",
      env: { PATH: "C:\\bin", OPENAI_API_KEY: "secret" },
      input: prompt,
    });
    expect(stdin.end).not.toHaveBeenCalled();
    expect(stdin.destroy).not.toHaveBeenCalled();
  });

  it("stops a run by ending the owner's input, and ends the owner only when forced", () => {
    const { child, stdin, spawnProcess } = fakeOwnerProcess();
    const run = spawnOwnedRunner(
      owner,
      "C:\\agent.exe",
      [],
      {
        cwd: "C:\\work",
        env: {},
        detached: false,
        stdio: ["pipe", 5, 5],
        windowsHide: true,
        input: "prompt",
      },
      spawnProcess,
    );
    run.stop?.("SIGTERM");
    expect(stdin.destroy).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
    run.stop?.("SIGKILL");
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("refuses a run whose input is too large for the owner", () => {
    const { spawnProcess, calls } = fakeOwnerProcess();
    expect(() =>
      spawnOwnedRunner(
        owner,
        "C:\\agent.exe",
        [],
        {
          cwd: "C:\\work",
          env: {},
          detached: false,
          stdio: ["pipe", 5, 5],
          windowsHide: true,
          input: "x".repeat(16 * 1024 * 1024),
        },
        spawnProcess,
      ),
    ).toThrow("This chat is too long to send to an agent. Start a new chat with the agent.");
    expect(calls).toHaveLength(0);
  });

  it("signals a Windows run through its owner, never its process group", () => {
    vi.useFakeTimers();
    try {
      const stop = vi.fn();
      const killProcessGroup = vi.fn();
      const runner = createChatRunnerProcess(
        {
          stateDir: () => "C:\\state",
          appRoot: () => "C:\\dohc",
          isPackaged: () => false,
          platform: "win32",
          killProcessGroup,
        },
        () => undefined,
      );
      const run: RunnerProcess = {
        pid: 4_100,
        hasExited: () => false,
        onExit: () => undefined,
        onError: () => undefined,
        stop,
      };
      runner.terminateWithEscalation(run, null);
      expect(stop.mock.calls).toEqual([["SIGTERM"]]);
      vi.advanceTimersByTime(RUNNER_KILL_GRACE_MS);
      expect(stop.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      expect(killProcessGroup).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says to reinstall when the owner is missing, and starts nothing", async () => {
    const root = await createTestScratch("dohc-chat-runner-owner-");
    const missing = new Error("Agent detection is missing agentProbeOwner.exe.");
    for (const agentOwner of [
      undefined,
      () => {
        throw missing;
      },
    ]) {
      const reportError = vi.fn();
      const runner = createChatRunnerProcess(
        {
          stateDir: () => join(root, "state"),
          appRoot: () => root,
          isPackaged: () => false,
          platform: "win32",
          ...(agentOwner ? { agentOwner } : {}),
        },
        reportError,
      );
      const logPath = join(root, "logs", `run-${agentOwner ? "broken" : "none"}.log`);
      await expect(
        runner.spawnConfiguredRunner({
          rootPath: root,
          runId: "run-1",
          agentName: "Nova",
          logPath,
          command: `"${process.execPath}"`,
          dohcTools: "reply",
          prompt: "",
          runSecret: "a".repeat(64),
          assertMayStart: () => undefined,
        }),
      ).rejects.toThrow(
        "dohc is missing a file it needs to run agents. Reinstall dohc, then try again.",
      );
      expect(readFileSync(logPath, "utf8")).toContain("Reinstall dohc");
      expect(reportError.mock.calls).toEqual(agentOwner ? [[missing]] : []);
    }
  });
});
