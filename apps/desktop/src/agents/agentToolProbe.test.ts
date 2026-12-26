import { describe, expect, it, vi } from "vitest";
import {
  agentExecutableCandidates,
  parseAgentAuth,
  probeAgentTools,
  type AgentProbeDependencies,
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
    version: vi.fn(async () => "1.2.3"),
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
    expect(deps.version).toHaveBeenCalledExactlyOnceWith(
      "claude",
      "C:\\Tools\\claude.CMD",
      deps.signal,
    );
    expect(deps.run).toHaveBeenCalledExactlyOnceWith(
      "C:\\Tools\\claude.CMD",
      ["auth", "status"],
      deps.signal,
    );
  });

  it("does not probe symlinks or junctions targeting the workspace", async () => {
    const workspaceRoot = "C:\\Workspace";
    const candidate = "C:\\Tools\\claude.EXE";
    const deps = fixture({
      workspaceRoot,
      env: { PATH: "C:\\Tools" },
      isExecutable: (value) => value === candidate,
      realPath: (value) =>
        value === workspaceRoot
          ? "D:\\Project"
          : value === candidate
            ? "d:\\PROJECT\\bin\\claude.EXE"
            : value,
    });
    expect((await probeAgentTools(deps))[0]).toMatchObject({
      executable: null,
      probe: "not-found",
    });
    expect(deps.version).not.toHaveBeenCalled();
    expect(deps.run).not.toHaveBeenCalled();
  });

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
