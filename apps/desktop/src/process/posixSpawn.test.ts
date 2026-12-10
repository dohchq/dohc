import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  killProcessTreePosix,
  parseProcessTable,
  processTreePids,
  stopProcessTreePosix,
} from "./posixSpawn";

const TEST_STARTED_AT = "Fri Aug 21 10:00:00 2026";

function psRow(pid: number, ppid: number, startedAt = TEST_STARTED_AT): string {
  return `${pid} ${ppid} ${startedAt}`;
}

function tableEntry(pid: number, ppid: number) {
  return { pid, ppid, startedAt: TEST_STARTED_AT };
}

// The real `ps` path cannot run on a Windows host, so the parser and the sweep
// are proven here against captured output and injected fakes.
describe("parseProcessTable", () => {
  it("reads `ps -A -o pid=,ppid=,lstart=` output", () => {
    const output = [`    ${psRow(1, 0)}`, `  ${psRow(842, 1)}`, ` ${psRow(1099, 842)}`, ""].join(
      "\n",
    );

    expect(parseProcessTable(output)).toEqual([
      tableEntry(1, 0),
      tableEntry(842, 1),
      tableEntry(1099, 842),
    ]);
  });
});

describe("processTreePids", () => {
  it("collects the transitive closure, children before their parents", () => {
    const table = [
      tableEntry(1, 0),
      tableEntry(100, 1),
      tableEntry(200, 100),
      tableEntry(300, 200),
      tableEntry(400, 100),
      tableEntry(999, 1),
    ];

    const pids = processTreePids(table, 100);

    expect(pids).toEqual([300, 400, 200, 100]);
    expect(pids).not.toContain(999);
    expect(pids).not.toContain(1);
  });

  it("terminates on a parent cycle", () => {
    const table = [tableEntry(100, 300), tableEntry(200, 100), tableEntry(300, 200)];

    expect(processTreePids(table, 100)).toEqual([300, 200, 100]);
  });
});

describe("killProcessTreePosix", () => {
  it("signals the root and every descendant", async () => {
    const signalled: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    await killProcessTreePosix(100, "SIGTERM", {
      readProcessTable: async () => [psRow(100, 1), psRow(200, 100), psRow(300, 200)].join("\n"),
      sendSignal: (pid, signal) => signalled.push({ pid, signal }),
    });

    expect(signalled).toEqual([
      { pid: 300, signal: "SIGTERM" },
      { pid: 200, signal: "SIGTERM" },
      { pid: 100, signal: "SIGTERM" },
    ]);
  });

  it("times out a hanging process-table read before signalling the root", async () => {
    vi.useFakeTimers();
    try {
      const signalled: number[] = [];
      let resolved = false;

      const pending = killProcessTreePosix(100, "SIGKILL", {
        readProcessTable: () => new Promise(() => {}),
        sendSignal: (pid) => signalled.push(pid),
      }).then(() => {
        resolved = true;
      });

      await vi.advanceTimersByTimeAsync(1_999);
      expect(resolved).toBe(false);
      expect(signalled).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      expect(resolved).toBe(true);
      await pending;
      expect(signalled).toEqual([100]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Platform-agnostic: processDescendants takes its process-table reader as
// an argument, so this same arithmetic (parseProcessTable + processTreePids,
// minus the root) is exercised once here for both the POSIX `ps` shape and
// the Windows Get-CimInstance shape (windowsSpawn.ts's own
// readProcessTableWithPowershell) — a fake reader proves the tree-walk
// either way, with no need for a second, platform-named describe block.

describe("stopProcessTreePosix", () => {
  it("falls back after grace when the first table omits a live root", async () => {
    vi.useFakeTimers();
    try {
      const signalled: Array<{ pid: number; signal: NodeJS.Signals }> = [];
      const onTreeKillFailure = vi.fn();
      let readCount = 0;

      const pending = stopProcessTreePosix(100, Promise.resolve(), 700, onTreeKillFailure, {
        readProcessTable: async () => {
          readCount += 1;
          return readCount === 1 ? psRow(999, 1) : psRow(100, 1);
        },
        sendSignal: (pid, signal) => signalled.push({ pid, signal }),
        isAlive: () => true,
      });

      await vi.advanceTimersByTimeAsync(100);
      await pending;

      expect(signalled).toEqual([{ pid: 100, signal: "SIGTERM" }]);
      expect(onTreeKillFailure).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one shutdown budget across reads, grace, force, and fallback", async () => {
    vi.useFakeTimers();
    try {
      const settleMs = 700;
      const toleranceMs = 1;
      const startedAt = Date.now();
      let readCount = 0;
      let resolvedAt: number | undefined;
      let fallbackAt: number | undefined;
      const onTreeKillFailure = vi.fn(() => {
        fallbackAt = Date.now();
      });

      const pending = stopProcessTreePosix(100, Promise.resolve(), settleMs, onTreeKillFailure, {
        readProcessTable: () => {
          readCount += 1;
          if (readCount === 1) {
            return new Promise<string>((resolve) => {
              setTimeout(() => resolve(psRow(100, 1)), 95);
            });
          }
          return new Promise(() => {});
        },
        sendSignal: () => undefined,
        isAlive: () => true,
      }).then(() => {
        resolvedAt = Date.now();
      });

      await vi.advanceTimersByTimeAsync(399);
      expect(onTreeKillFailure).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);

      // The slow first read and grace use only the budget above both reserves.
      // The force read then consumes its full reserve and leaves the final one.
      expect(readCount).toBe(2);
      expect(fallbackAt).toBeDefined();
      expect((fallbackAt as number) - startedAt).toBeLessThanOrEqual(settleMs + toleranceMs);
      expect((resolvedAt as number) - startedAt).toBeLessThanOrEqual(settleMs + toleranceMs);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a root pid reused by a different process", async () => {
    const signalled: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const onTreeKillFailure = vi.fn();
    let readCount = 0;

    await stopProcessTreePosix(100, Promise.resolve(), 700, onTreeKillFailure, {
      readProcessTable: async () => {
        readCount += 1;
        return readCount === 1
          ? psRow(100, 1, "Fri Aug 21 09:59:00 2026")
          : psRow(100, 1, "Fri Aug 21 10:00:05 2026");
      },
      sendSignal: (pid, signal) => signalled.push({ pid, signal }),
      isAlive: () => false,
    });

    expect(signalled).toEqual([{ pid: 100, signal: "SIGTERM" }]);
    expect(onTreeKillFailure).not.toHaveBeenCalled();
  });

  it("skips a captured pid reused by a different process", async () => {
    const signalled: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let readCount = 0;

    await stopProcessTreePosix(100, Promise.resolve(), 700, undefined, {
      readProcessTable: async () => {
        readCount += 1;
        return readCount === 1
          ? [psRow(100, 1), psRow(200, 100, "Fri Aug 21 09:59:00 2026")].join("\n")
          : [psRow(100, 1), psRow(200, 1, "Fri Aug 21 10:00:05 2026")].join("\n");
      },
      sendSignal: (pid, signal) => signalled.push({ pid, signal }),
      isAlive: () => false,
    });

    expect(signalled).toEqual([
      { pid: 200, signal: "SIGTERM" },
      { pid: 100, signal: "SIGTERM" },
      { pid: 100, signal: "SIGKILL" },
    ]);
  });
});

// The fakes above prove the sweep's arithmetic. Only a real tree proves the
// `ps` reader, the parser, and process.kill agree about it — the same reason
// windowsSpawn.test.ts keeps a win32-gated spawn-and-verify test.
const describePosix = process.platform === "win32" ? describe.skip : describe;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForDeath(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  return !isAlive(pid);
}

describePosix("real process tree teardown (posix)", () => {
  it("kills a grandchild that the root's own signal never reaches", async () => {
    // The root becomes `sleep` through exec, so it forwards nothing. Its
    // child does the same, leaving the grandchild reachable only by walking
    // the process table.
    const child = spawn(
      "sh",
      ["-c", 'sh -c "sleep 30 & echo \\$! ; exec sleep 30" & exec sleep 30'],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const rootPid = child.pid;
    expect(rootPid).toBeGreaterThan(0);

    const grandchildPid = await new Promise<number>((resolvePid, reject) => {
      let out = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        out += String(chunk);
        const line = out.split("\n")[0];
        if (out.includes("\n") && line) resolvePid(Number(line.trim()));
      });
      child.once("error", reject);
      setTimeout(() => reject(new Error("The tree never reported its grandchild pid.")), 20_000);
    });

    try {
      expect(grandchildPid).toBeGreaterThan(0);
      expect(isAlive(grandchildPid)).toBe(true);

      await killProcessTreePosix(rootPid as number, "SIGKILL");

      expect(await waitForDeath(grandchildPid)).toBe(true);
      expect(await waitForDeath(rootPid as number)).toBe(true);
    } finally {
      for (const pid of [grandchildPid, rootPid as number]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead, which is the point of the test.
        }
      }
    }
  });
});
