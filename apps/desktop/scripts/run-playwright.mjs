#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Playwright compiles playwright.config.ts and every spec through a transform
// cache that defaults to os.tmpdir()/playwright-transform-cache — one
// directory for the whole machine (playwright/lib/common/index.js). Writing a
// cache entry first rmSync's every entry for the same source path
// (clearOldCacheEntries), and the write itself is not atomic, so a concurrent
// run can read a deleted or half-written compiled config and die at startup.
// The cache directory is fixed when the CLI process loads, before the config
// compiles, so the only place to isolate it is here, before the CLI starts:
// every run gets its own cache directory — the same hermetic move the harness
// makes for the Electron user data dir. Measured cost: ~2s per invocation of
// cold compilation, paid for never losing a run to a shared cache.

const scriptPath = fileURLToPath(import.meta.url);

function requirePlaywrightCli() {
  let resolved;
  try {
    const requireFromHere = createRequire(import.meta.url);
    resolved = join(dirname(requireFromHere.resolve("playwright/package.json")), "cli.js");
  } catch (error) {
    throw new Error(
      "Could not resolve the playwright package. The e2e scripts need it installed. Run pnpm install.",
      { cause: error },
    );
  }
  if (!existsSync(resolved)) {
    throw new Error(
      `Could not launch the Playwright CLI at ${resolved}. The e2e scripts need the playwright package installed; run pnpm install.`,
    );
  }
  return resolved;
}

async function runPlaywright(args) {
  const cli = requirePlaywrightCli();
  const cacheDir = mkdtempSync(join(tmpdir(), "dohc-playwright-cache-"));
  const registered = new Map();
  try {
    const child = spawn(process.execPath, [cli, "test", ...args], {
      stdio: "inherit",
      env: { ...process.env, PWTEST_CACHE_DIR: cacheDir },
    });
    // The Windows console delivers Ctrl+C to the child. Killing it again would cut off report and trace writes.
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const forward = () => {
        if (process.platform !== "win32") child.kill(signal);
      };
      registered.set(signal, forward);
      process.on(signal, forward);
    }
    const [code, signal] = await once(child, "exit");
    if (code !== null) return code;
    const number = osConstants.signals[signal];
    return number ? 128 + number : 1;
  } finally {
    for (const [signal, handler] of registered) process.off(signal, handler);
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  try {
    process.exitCode = await runPlaywright(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
