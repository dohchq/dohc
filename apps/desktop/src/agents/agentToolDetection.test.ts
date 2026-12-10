// @vitest-environment node
import { EventEmitter, getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProbe, toolVersion } from "./agentToolDetection";
import type { ProbeOutput } from "./agentToolProbe";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), resolveSpawnCommand: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
}));
vi.mock("./agentToolProbe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agentToolProbe")>()),
}));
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

// Like Node's ChildProcess, this closes only after the process exits and both
// output pipes reach EOF. On Windows the process is the probe owner; anything
// in its job holds the pipes until the owner ends the job.
class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  readonly stdin: FakeStdin | null;
  readonly stdout: FakeStream | null;
  readonly stderr: FakeStream | null;
  private exited = false;
  private pipesOpen: boolean;
  private closesNeeded: number;

  constructor(
    readonly pid: number | undefined,
    { pipes = true } = {},
  ) {
    super();
    this.stdin = pipes ? new FakeStdin() : null;
    this.stdout = pipes ? new FakeStream() : null;
    this.stderr = pipes ? new FakeStream() : null;
    this.pipesOpen = pipes;
    this.closesNeeded = pipes ? 3 : 1;
  }

  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.closeOne();
  }

  closePipes(): void {
    if (!this.pipesOpen) return;
    this.pipesOpen = false;
    this.closeOne();
    this.closeOne();
  }

  drain(code: number | null = null): void {
    this.exit(code);
    this.closePipes();
  }

  private closeOne(): void {
    this.closesNeeded -= 1;
    if (this.closesNeeded === 0) this.emit("close", this.exitCode, null);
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
const EXECUTABLE = "C:\\Tools\\claude.EXE";
const reason = new Error("Agent detection was cancelled.");
const realPlatform = process.platform;
const realArch = process.arch;
let child = new FakeChild(4321);

function setPlatform(platform: NodeJS.Platform, arch: NodeJS.Architecture = "x64"): void {
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "arch", { value: arch });
}

const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function start(signal: AbortSignal, resourcesRoot = resources) {
  const seen: { outcome?: { value: ProbeOutput } | { error: unknown } } = {};
  const done = runProbe(EXECUTABLE, ["--version"], signal, resourcesRoot).then(
    (value) => {
      seen.outcome = { value };
    },
    (error: unknown) => {
      seen.outcome = { error };
    },
  );
  return { seen, done };
}

function admitted(): unknown {
  return JSON.parse(child.stdin!.write.mock.calls[0]![0].toString("utf8"));
}

function expectReleased(signal: AbortSignal): void {
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  for (const emitter of [child, child.stdin, child.stdout, child.stderr])
    expect(emitter?.eventNames() ?? []).toEqual([]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setPlatform("win32");
  child = new FakeChild(4321);
  mocks.resolveSpawnCommand.mockImplementation((command: string, args: string[]) => ({
    command,
    args,
  }));
  mocks.spawn.mockImplementation(() => child);
  vi.spyOn(process, "kill").mockImplementation(() => true);
});

afterEach(() => {
  setPlatform(realPlatform, realArch);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

afterAll(() => {
  rmSync(resources, { recursive: true, force: true });
});

describe("Claude Code version check", () => {
  it("doesn't keep a version from a Claude Code swapped in while it was checked", async () => {
    const executable = join(resources, "claude-swapped.exe");
    const putBack = () => {
      writeFileSync(executable, "old build");
      fs.utimesSync(executable, 1_700_000_000, 1_700_000_000);
    };
    putBack();
    let reported = "2.1.317";
    mocks.spawn.mockImplementation(() => {
      const probeChild = new FakeChild(4321);
      const output = reported;
      if (output === "2.1.317") writeFileSync(executable, "a newer build");
      queueMicrotask(() => {
        probeChild.stdout!.emit("data", `${output} (Claude Code)`);
        probeChild.drain(0);
      });
      return probeChild;
    });

    expect(await toolVersion("claude", executable, resources)).toBe("2.1.317");
    putBack();
    reported = "2.1.294";
    expect(await toolVersion("claude", executable, resources)).toBe("2.1.294");
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });
});

describe("Windows agent probe owner", () => {
  it("starts the installed owner without credentials and admits the exact command over stdin", async () => {
    process.env.DOHC_SYNTHETIC_SECRET = "credential";
    const controller = new AbortController();
    const probe = start(controller.signal);
    try {
      child.stdout!.emit("data", "claude 2.1.300");
      child.stderr!.emit("data", "note");
      child.drain(0);
      await probe.done;
    } finally {
      delete process.env.DOHC_SYNTHETIC_SECRET;
      child.drain();
      await probe.done;
    }
    expect(probe.seen.outcome).toEqual({
      value: { exitCode: 0, stdout: "claude 2.1.300", stderr: "note" },
    });
    expect(mocks.resolveSpawnCommand).toHaveBeenCalledWith(EXECUTABLE, ["--version"], {
      cwd: homedir(),
    });
    const admission = child.stdin!.write.mock.calls[0]![0];
    expect(mocks.spawn).toHaveBeenCalledWith(OWNER, [NODE, RELAY, String(admission.byteLength)], {
      cwd: OWNER_ROOT,
      env: expect.any(Object),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const ownerEnvironment = mocks.spawn.mock.calls[0]![2].env as Record<string, string>;
    expect(
      Object.keys(ownerEnvironment).filter(
        (name) => !["SystemRoot", "WINDIR", "TEMP", "TMP"].includes(name),
      ),
    ).toEqual([]);
    expect(admitted()).toEqual({
      command: EXECUTABLE,
      args: ["--version"],
      windowsVerbatimArguments: false,
      cwd: homedir(),
      env: { ...process.env, DOHC_SYNTHETIC_SECRET: "credential" },
    });
    expect(child.stdin!.write).toHaveBeenCalledOnce();
    expect(child.stdin!.destroy).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
    expectReleased(controller.signal);
  });

  it.each([
    {
      name: "a missing installed asset",
      root: () => join(resources, "missing"),
      arch: "x64" as const,
      message: /missing/,
    },
    {
      name: "a relative resources path",
      root: () => "resources",
      arch: "x64" as const,
      message: /absolute/,
    },
    { name: "Windows on arm64", root: () => resources, arch: "arm64" as const, message: /x64/ },
  ])("fails closed without spawning for $name", async ({ root, arch, message }) => {
    setPlatform("win32", arch);
    const controller = new AbortController();
    await expect(runProbe(EXECUTABLE, ["--version"], controller.signal, root())).rejects.toThrow(
      message,
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
    expectReleased(controller.signal);
  });

  it("stops a cancelled probe by closing the owner's stdin and settles only after every pipe closes", async () => {
    const controller = new AbortController();
    const probe = start(controller.signal);
    try {
      controller.abort(reason);
      expect(child.stdin!.destroy).toHaveBeenCalledOnce();
      child.exit(null);
      vi.advanceTimersByTime(60_000);
      await turn();
      expect(probe.seen.outcome).toBeUndefined();
      child.closePipes();
      await probe.done;
    } finally {
      child.drain();
      await probe.done;
    }
    expect(probe.seen.outcome).toEqual({ error: reason });
    expect(child.stdin!.destroy).toHaveBeenCalledOnce();
    expect(child.stdout!.destroy).not.toHaveBeenCalled();
    expect(child.stderr!.destroy).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
    expectReleased(controller.signal);
  });

  it("times out five seconds after spawn and keeps the partial output", async () => {
    const controller = new AbortController();
    const probe = start(controller.signal);
    try {
      child.stdout!.emit("data", "partial");
      vi.advanceTimersByTime(4_999);
      expect(child.stdin!.destroy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(child.stdin!.destroy).toHaveBeenCalledOnce();
      await turn();
      expect(probe.seen.outcome).toBeUndefined();
      child.drain(1);
      await probe.done;
    } finally {
      child.drain();
      await probe.done;
    }
    expect(probe.seen.outcome).toEqual({
      value: { exitCode: null, stdout: "partial", stderr: "" },
    });
    expectReleased(controller.signal);
  });

  it("stops collecting and stops the owner once when output exceeds the limit", async () => {
    const controller = new AbortController();
    const chunk = "x".repeat(64 * 1024);
    const probe = start(controller.signal);
    try {
      child.stdout!.emit("data", chunk);
      expect(child.stdin!.destroy).not.toHaveBeenCalled();
      child.stderr!.emit("data", "y");
      expect(child.stdin!.destroy).toHaveBeenCalledOnce();
      child.stdout!.emit("data", "late");
      child.stderr!.emit("data", "late");
      child.drain();
      await probe.done;
    } finally {
      child.drain();
      await probe.done;
    }
    expect(probe.seen.outcome).toEqual({ value: { exitCode: null, stdout: chunk, stderr: "y" } });
    expect(child.stdin!.destroy).toHaveBeenCalledOnce();
    expectReleased(controller.signal);
  });
});

describe("POSIX agent probe", () => {
  it("kills the process group once on cancellation and waits for it to close", async () => {
    setPlatform("linux");
    const controller = new AbortController();
    const probe = start(controller.signal, join(resources, "missing"));
    try {
      expect(mocks.spawn).toHaveBeenCalledWith(
        EXECUTABLE,
        ["--version"],
        expect.objectContaining({
          cwd: homedir(),
          windowsHide: true,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      controller.abort(reason);
      vi.advanceTimersByTime(5_000);
      expect(process.kill).toHaveBeenCalledOnce();
      expect(process.kill).toHaveBeenCalledWith(-4321, "SIGKILL");
      await turn();
      expect(probe.seen.outcome).toBeUndefined();
      child.drain();
      await probe.done;
    } finally {
      child.drain();
      await probe.done;
    }
    expect(probe.seen.outcome).toEqual({ error: reason });
    expect(child.stdin!.write).not.toHaveBeenCalled();
    expect(child.stdin!.destroy).not.toHaveBeenCalled();
    expectReleased(controller.signal);
  });
});
