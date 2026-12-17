import { type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { playwrightRunEnv, runPlaywright } from "../../scripts/run-playwright.mjs";

// The wrapper that gives every Playwright run its own transform cache
// directory, so concurrent runs cannot delete or tear each other's compiled
// config in the machine-wide os.tmpdir()/playwright-transform-cache.

type FakeChild = EventEmitter & { kill: ReturnType<typeof vi.fn> };

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.kill = vi.fn();
  return child;
}

// Drives runPlaywright with a fake spawn. `exit` is [code, signal]; `fail`
// emits a spawn error instead. Returns everything the assertions read.
async function drive({
  exit = [0, null] as [number | null, string | null],
  fail = undefined as Error | undefined,
  platform = "linux" as NodeJS.Platform,
}: {
  exit?: [number | null, string | null];
  fail?: Error;
  platform?: NodeJS.Platform;
} = {}) {
  const child = fakeChild();
  let spawnedEnv: Record<string, string | undefined> = {};
  let spawnedArgs: string[] = [];
  let forward!: (signal: string) => void;
  // The fake returns an EventEmitter with kill(), the slice of ChildProcess
  // the wrapper touches; the cast bridges to spawn's full return type.
  const spawnImpl = ((
    _cmd: string,
    args: string[],
    options: { env: Record<string, string | undefined> },
  ) => {
    spawnedArgs = args;
    spawnedEnv = options.env;
    return child;
  }) as unknown as typeof spawn;
  const run = runPlaywright(["--grep", "@x"], {
    env: { KEEP: "kept" },
    platform,
    spawnImpl,
    onTermination: (handler: (signal: string) => void) => {
      forward = handler;
    },
  });
  queueMicrotask(() => {
    if (fail) child.emit("error", fail);
    else child.emit("exit", ...exit);
  });
  const settled = await run.then(
    (code) => ({ code, error: null as Error | null }),
    (error: Error) => ({ code: null as number | null, error }),
  );
  return {
    child,
    forward,
    spawnedArgs,
    spawnedEnv,
    cacheDir: spawnedEnv.PWTEST_CACHE_DIR,
    ...settled,
  };
}

describe("playwrightRunEnv", () => {
  it("overrides an inherited PWTEST_CACHE_DIR — isolation is unconditional", () => {
    const env = playwrightRunEnv({ PWTEST_CACHE_DIR: "/machine/shared-cache" }, "/runs/cache-2");
    expect(env.PWTEST_CACHE_DIR).toBe("/runs/cache-2");
  });
});

describe("runPlaywright", () => {
  it("removes the run's directory after a zero and a nonzero exit", async () => {
    const clean = await drive({ exit: [0, null] });
    expect(clean.code).toBe(0);
    expect(existsSync(clean.cacheDir ?? "")).toBe(false);

    const failed = await drive({ exit: [7, null] });
    expect(failed.code).toBe(7);
    expect(existsSync(failed.cacheDir ?? "")).toBe(false);
  });
});
