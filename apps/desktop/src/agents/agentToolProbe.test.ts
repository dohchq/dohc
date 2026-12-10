import { describe, expect, it, vi } from "vitest";
import { deferred, type Deferred } from "../testing/deferred";
import {
  agentExecutableCandidates,
  parseAgentAuth,
  probeAgentTools,
  type AgentProbeDependencies,
  type ProbeOutput,
} from "./agentToolProbe";

function fixture(overrides: Partial<AgentProbeDependencies> = {}): AgentProbeDependencies {
  return {
    platform: "win32",
    home: "C:\\Users\\ice",
    workspaceRoot: "C:\\Workspace",
    realPath: (path) => path,
    env: { PATH: 'relative;.;"C:\\Tools"', APPDATA: "C:\\Users\\ice\\AppData\\Roaming" },
    isExecutable: () => false,
    stat: () => {
      throw new Error("identity unavailable");
    },
    signal: new AbortController().signal,
    run: vi.fn(async () => ({ exitCode: 0, stdout: "1.2.3", stderr: "" })),
    codexMayRunWithoutLogin: () => false,
    ...overrides,
  };
}

describe("read-only agent detection", () => {
  it("resolves Windows PATHEXT in order and never searches relative PATH or workspace", async () => {
    const deps = fixture({ isExecutable: (path) => path === "C:\\Tools\\claude.CMD" });
    expect(agentExecutableCandidates("claude", deps).slice(0, 4)).toEqual([
      "C:\\Tools\\claude.COM",
      "C:\\Tools\\claude.EXE",
      "C:\\Tools\\claude.BAT",
      "C:\\Tools\\claude.CMD",
    ]);
    const tools = await probeAgentTools(deps);
    expect(tools[0]).toMatchObject({
      executable: "C:\\Tools\\claude.CMD",
      version: "1.2.3",
      probe: "detected",
      auth: "unknown",
    });
    expect(deps.run).toHaveBeenNthCalledWith(
      1,
      "C:\\Tools\\claude.CMD",
      ["--version"],
      deps.signal,
    );
    expect(deps.run).toHaveBeenNthCalledWith(
      2,
      "C:\\Tools\\claude.CMD",
      ["auth", "status"],
      deps.signal,
    );
    expect(deps.run).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      platform: "win32" as const,
      workspaceRoot: "C:\\Workspace",
      unsafe: "c:\\WORKSPACE\\bin",
      safe: "C:\\Workspace-other\\bin",
      separator: ";",
      file: "claude.EXE",
    },
    {
      platform: "linux" as const,
      workspaceRoot: "/work/project",
      unsafe: "/work/project/bin",
      safe: "/work/project-other/bin",
      separator: ":",
      file: "claude",
    },
  ])(
    "skips absolute PATH entries inside the workspace on $platform",
    async ({ platform, workspaceRoot, unsafe, safe, separator, file }) => {
      const slash = platform === "win32" ? "\\" : "/";
      const deps = fixture({
        platform,
        workspaceRoot,
        env: { PATH: `${unsafe}${separator}${safe}` },
        isExecutable: (path) =>
          path === `${unsafe}${slash}${file}` || path === `${safe}${slash}${file}`,
      });
      expect((await probeAgentTools(deps))[0].executable).toBe(`${safe}${slash}${file}`);
      expect(deps.run).toHaveBeenCalledTimes(2);
      expect(deps.run).toHaveBeenCalledWith(`${safe}${slash}${file}`, ["--version"], deps.signal);
    },
  );
  it.each([
    {
      platform: "win32" as const,
      workspaceRoot: "C:\\Workspace",
      canonicalRoot: "D:\\Project",
      candidate: "C:\\Tools\\claude.EXE",
      target: "d:\\PROJECT\\bin\\claude.EXE",
      path: "C:\\Tools",
    },
    {
      platform: "linux" as const,
      workspaceRoot: "/work/project",
      canonicalRoot: "/data/project",
      candidate: "/usr/local/bin/claude",
      target: "/data/project/bin/claude",
      path: "/usr/local/bin",
    },
  ])(
    "does not probe symlinks or junctions targeting the workspace on $platform",
    async ({ platform, workspaceRoot, canonicalRoot, candidate, target, path }) => {
      const deps = fixture({
        platform,
        workspaceRoot,
        env: { PATH: path },
        isExecutable: (value) => value === candidate,
        realPath: (value) =>
          value === workspaceRoot ? canonicalRoot : value === candidate ? target : value,
      });
      expect((await probeAgentTools(deps))[0]).toMatchObject({
        executable: null,
        probe: "not-found",
      });
      expect(deps.run).not.toHaveBeenCalled();
    },
  );
  it("does not probe a workspace-local symlink even when its target is outside the workspace", async () => {
    const deps = fixture({
      env: { PATH: "C:\\Workspace\\bin" },
      isExecutable: (value) => value === "C:\\Workspace\\bin\\claude.EXE",
      realPath: (value) => (value === "C:\\Workspace" ? value : "C:\\Tools\\claude.EXE"),
    });
    expect((await probeAgentTools(deps))[0].executable).toBeNull();
    expect(deps.run).not.toHaveBeenCalled();
  });
  it.each(["workspace", "executable"])(
    "does not probe when the %s canonical path cannot be resolved",
    async (missing) => {
      const deps = fixture({
        isExecutable: (path) => path === "C:\\Tools\\claude.EXE",
        realPath: (path) =>
          (missing === "workspace" ? path === "C:\\Workspace" : path === "C:\\Tools\\claude.EXE")
            ? null
            : path,
      });
      expect((await probeAgentTools(deps))[0].executable).toBeNull();
      expect(deps.run).not.toHaveBeenCalled();
    },
  );

  it("keeps failed auth unknown and never returns identity or diagnostic output", () => {
    expect(
      parseAgentAuth("claude", {
        exitCode: 0,
        stdout: '{"loggedIn":true,"email":"private@example.com"}',
        stderr: "",
      }),
    ).toBe("signed-in");
    expect(
      parseAgentAuth("claude", { exitCode: 1, stdout: '{"loggedIn":false}', stderr: "" }),
    ).toBe("signed-out");
    expect(
      parseAgentAuth("claude", { exitCode: 1, stdout: "bad json", stderr: "network failure" }),
    ).toBe("unknown");
    expect(
      parseAgentAuth("codex", { exitCode: 0, stdout: "", stderr: "Logged in using ChatGPT" }),
    ).toBe("signed-in");
    expect(
      parseAgentAuth("codex", {
        exitCode: 0,
        stdout: "",
        stderr: "API key configured - sk-proj-***ABCD",
      }),
    ).toBe("signed-in");
    expect(parseAgentAuth("codex", { exitCode: 1, stdout: "", stderr: "Not logged in" })).toBe(
      "signed-out",
    );
    expect(parseAgentAuth("opencode", { exitCode: 0, stdout: "2 credentials", stderr: "" })).toBe(
      "credentials-found",
    );
    expect(parseAgentAuth("opencode", { exitCode: 0, stdout: "0 credentials", stderr: "" })).toBe(
      "unknown",
    );
    expect(
      parseAgentAuth("cursor", {
        exitCode: 0,
        stdout: '{"isAuthenticated":true,"userInfo":{"email":"private@example.com"}}',
        stderr: "",
      }),
    ).toBe("signed-in");
    expect(
      parseAgentAuth("cursor", { exitCode: 0, stdout: '{"isAuthenticated":false}', stderr: "" }),
    ).toBe("signed-out");
    expect(
      parseAgentAuth("cursor", { exitCode: 1, stdout: "", stderr: "Unsupported format" }),
    ).toBe("unknown");
  });
});

const CLAUDE = "C:\\Tools\\claude.EXE";
const failedOutput: ProbeOutput = { exitCode: 1, stdout: "", stderr: "" };
const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function observe<T>(promise: Promise<T>) {
  const seen: { outcome?: { value: T } | { error: unknown } } = {};
  const done = promise.then(
    (value) => {
      seen.outcome = { value };
    },
    (error: unknown) => {
      seen.outcome = { error };
    },
  );
  return { seen, done };
}

function controlledProbes(executables: readonly string[]) {
  const controller = new AbortController();
  const calls: Array<{ executable: string; output: Deferred<ProbeOutput> }> = [];
  const run = vi.fn((executable: string, _args: readonly string[], _signal: AbortSignal) => {
    const output = deferred<ProbeOutput>();
    calls.push({ executable, output });
    return output.promise;
  });
  const deps = fixture({
    signal: controller.signal,
    run,
    isExecutable: (path) => executables.includes(path),
  });
  const drainAll = async (detection: Promise<void>) => {
    controller.abort();
    for (const call of calls) call.output.resolve(failedOutput);
    await detection;
  };
  return { controller, calls, run, deps, drainAll };
}

describe("cancelled agent detection", () => {
  const reason = new Error("Agent detection was cancelled.");

  it("does not probe when detection is already cancelled", async () => {
    const probes = controlledProbes([CLAUDE]);
    probes.controller.abort(reason);
    await expect(probeAgentTools(probes.deps)).rejects.toBe(reason);
    expect(probes.run).not.toHaveBeenCalled();
  });

  it("rejects without partial results after a cancelled authentication probe drains", async () => {
    const probes = controlledProbes([CLAUDE]);
    const detection = observe(probeAgentTools(probes.deps));
    try {
      probes.calls[0]!.output.resolve({ exitCode: 0, stdout: "2.1.300", stderr: "" });
      await turn();
      expect(probes.run).toHaveBeenLastCalledWith(
        CLAUDE,
        ["auth", "status"],
        probes.controller.signal,
      );
      probes.controller.abort(reason);
      await turn();
      expect(detection.seen.outcome).toBeUndefined();
      probes.calls[1]!.output.resolve({ exitCode: 0, stdout: '{"loggedIn":true}', stderr: "" });
      await detection.done;
    } finally {
      await probes.drainAll(detection.done);
    }
    expect(detection.seen.outcome).toEqual({ error: reason });
    expect(probes.run).toHaveBeenCalledTimes(2);
  });
});
