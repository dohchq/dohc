// @vitest-environment node
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectAgentTools, toolVersion } from "./agentToolDetection";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), resolveSpawnCommand: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
// Detection has no tree-kill dependency: a Windows probe never kills by PID.
vi.mock("../process/windowsSpawn", () => ({ resolveSpawnCommand: mocks.resolveSpawnCommand }));

class FakeStream extends EventEmitter {
  readonly setEncoding = vi.fn((_encoding: BufferEncoding): FakeStream => this);
  readonly destroy = vi.fn();
}

class FakeStdin extends EventEmitter {
  readonly write = vi.fn((_chunk: Buffer): boolean => true);
  readonly destroy = vi.fn();
}

class FakeChild extends EventEmitter {
  readonly pid = 4321;
  exitCode: number | null = null;
  readonly stdin = new FakeStdin();
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();

  close(code: number): void {
    this.exitCode = code;
    this.emit("close", code, null);
  }
}

const resources = mkdtempSync(join(tmpdir(), "dohc-agent-probe-resources-"));
const NODE = join(resources, "app-compiler", "node.exe");
const OWNER_ROOT = join(resources, "agent-probe");
const OWNER = join(OWNER_ROOT, "agentProbeOwner.exe");
const RELAY = join(OWNER_ROOT, "agentProbeRelay.mjs");
for (const path of [NODE, OWNER, RELAY]) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mocks.resolveSpawnCommand.mockImplementation((command: string, args: string[]) => ({
    command,
    args,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

afterAll(() => {
  rmSync(resources, { recursive: true, force: true });
});

describe("agent detection", () => {
  it("keeps the version it found, so the check before a run doesn't run --version again", async () => {
    const windows = process.platform === "win32";
    const tools = join(resources, "detected-tools");
    const workspace = join(resources, "detected-workspace");
    mkdirSync(tools, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const executable = join(tools, windows ? "claude.EXE" : "claude");
    writeFileSync(executable, "build");
    chmodSync(executable, 0o755);
    vi.stubEnv("PATH", tools);
    vi.stubEnv("PATHEXT", ".EXE");
    for (const name of ["APPDATA", "LOCALAPPDATA", "NVM_SYMLINK", "NVM_BIN", "VOLTA_HOME"])
      vi.stubEnv(name, "");
    mocks.spawn.mockImplementation(() => {
      const probeChild = new FakeChild();
      queueMicrotask(() => {
        probeChild.stdout.emit("data", "2.1.317 (Claude Code)");
        probeChild.close(0);
      });
      return probeChild;
    });

    const detected = await detectAgentTools(workspace, new AbortController().signal, resources);
    expect(detected.find((tool) => tool.tool === "claude")).toMatchObject({
      executable,
      version: "2.1.317",
      probe: "detected",
    });
    const spawned = mocks.spawn.mock.calls.length;
    expect(await toolVersion("claude", executable, resources)).toBe("2.1.317");
    expect(mocks.spawn).toHaveBeenCalledTimes(spawned);
  });
});
